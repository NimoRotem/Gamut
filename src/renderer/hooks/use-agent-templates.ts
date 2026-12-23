import { useEffect, useRef } from 'react'
import { v4 as uuid } from 'uuid'
import { apiFetch } from '@renderer/lib/api'
import { uploadFileChunked, type UploadProgress } from '@renderer/lib/upload'
import { downloadBlob } from '@renderer/lib/download'
import { HttpError, readHttpError } from '@renderer/lib/http-error'
import { useQuery, useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useAnalyticsTracking } from '@renderer/context/analytics-context'
import { useSkillsets } from '@renderer/hooks/use-skillsets'
import { seedOwnerRole } from '@renderer/hooks/use-agents'
import type { ApiAgentTemplateInstallResult, ApiDiscoverableAgent, ApiItemStatus } from '@shared/lib/types/api'
import { AGENT_PACKAGE_EXTENSION } from '@shared/lib/utils/package-extensions'
import {
  hostExportStatusSchema,
  type HostExportStatus,
} from '@shared/lib/services/export-status-schema'

export const HOST_EXPORT_STATUS_QUERY_KEY = ['host-export-status'] as const
const HOST_EXPORT_STATUS_POLL_MS = 2000

/** Normalize discoverable agent path `agents/<dir>/` → `<dir>` (website template_slug). */
export function slugFromAgentPath(path: string): string {
  return path.replace(/^agents\//, '').replace(/\/$/, '')
}

// Alias preserves the prior export name for downstream consumers while we
// route everything through the canonical `ApiItemStatus`.
type ApiAgentTemplateStatus = ApiItemStatus

// Module-level flag ensures the background refresh fires only once across all
// component instances that call useDiscoverableAgents().
let refreshPromise: Promise<void> | null = null
const DISCOVERABLE_REFRESH_KEY = ['discoverable-agents-refresh'] as const
type DiscoverableRefreshState = 'idle' | 'pending' | 'done'

/** Empty first catalog + refresh still in flight. Consumers treat this as loading. */
export function isWaitingOnDiscoverableRefresh(
  agents: ApiDiscoverableAgent[] | undefined,
  refreshState: DiscoverableRefreshState | undefined,
): boolean {
  return Array.isArray(agents) && agents.length === 0 && refreshState !== 'done'
}

/**
 * Fetch discoverable agents from skillsets.
 * The queryFn returns cached data first (fast). On the first call app-wide,
 * a single background refresh is kicked off; when it resolves with new data
 * the query cache is updated so every consumer re-renders.
 * `enabled: false` reads nothing, for a caller that needs the catalog only sometimes.
 */
export function useDiscoverableAgents(options?: { enabled?: boolean }) {
  const queryClient = useQueryClient()
  const { data: skillsets, isLoading: skillsetsLoading } = useSkillsets()
  const hasSkillsets = !!(skillsets && skillsets.length > 0)

  const query = useQuery<ApiDiscoverableAgent[]>({
    queryKey: ['discoverable-agents'],
    enabled: hasSkillsets && options?.enabled !== false,
    queryFn: async () => {
      const res = await apiFetch('/api/agents/discoverable-agents')
      if (!res.ok) throw new Error('Failed to fetch discoverable agents')
      const data = await res.json()
      const agents = data.agents as ApiDiscoverableAgent[]

      // Kick off a single background refresh the first time any component fetches
      if (!refreshPromise) {
        queryClient.setQueryData(DISCOVERABLE_REFRESH_KEY, 'pending')
        refreshPromise = apiFetch('/api/agents/discoverable-agents?refresh=true')
          // Read the catalog again rather than writing this response: a skillset change made while the refresh ran is newer.
          // The skillsets too: their template counts come from the indexes this refreshed, and decide whether Explore is offered.
          .then(async (refreshRes) => {
            if (!refreshRes.ok) return
            await Promise.all([
              queryClient.invalidateQueries({ queryKey: ['discoverable-agents'] }),
              queryClient.invalidateQueries({ queryKey: ['skillsets'] }),
            ])
          })
          .catch(() => { /* ignore background refresh failures */ })
          .finally(() => {
            queryClient.setQueryData(DISCOVERABLE_REFRESH_KEY, 'done')
          })
      } else {
        void refreshPromise.finally(() => {
          queryClient.setQueryData(DISCOVERABLE_REFRESH_KEY, 'done')
        })
      }

      return agents
    },
  })

  const { data: refreshState } = useQuery<DiscoverableRefreshState>({
    queryKey: DISCOVERABLE_REFRESH_KEY,
    queryFn: () => 'idle',
    enabled: false,
    staleTime: Infinity,
  })
  const waitingOnRefresh = isWaitingOnDiscoverableRefresh(query.data, refreshState)

  return {
    ...query,
    // Skillsets gate this query, so their fetch is part of the catalog's load.
    isLoading: skillsetsLoading || query.isLoading || waitingOnRefresh,
  }
}

/**
 * Whether any configured skillset offers an agent template, or null while the
 * skillsets load. Each skillset reports its template count, so this answers
 * without reading the catalog itself.
 */
export function useHasDiscoverableAgents(): boolean | null {
  const { data: skillsets } = useSkillsets()
  return skillsets === undefined ? null : skillsets.some((skillset) => skillset.agentCount > 0)
}

export function useHostExportStatus(enabled = true) {
  return useQuery<HostExportStatus>({
    queryKey: HOST_EXPORT_STATUS_QUERY_KEY,
    queryFn: async () => {
      const res = await apiFetch('/api/agents/export-status')
      if (!res.ok) throw new Error('Failed to fetch export status')
      return hostExportStatusSchema.parse(await res.json())
    },
    enabled,
    refetchInterval: (query) => (query.state.data?.inProgress ? HOST_EXPORT_STATUS_POLL_MS : false),
  })
}

function markHostExportBusy(queryClient: QueryClient) {
  queryClient.setQueryData(HOST_EXPORT_STATUS_QUERY_KEY, { inProgress: true })
}

function settleHostExportStatus(queryClient: QueryClient) {
  void queryClient.invalidateQueries({ queryKey: HOST_EXPORT_STATUS_QUERY_KEY })
}

/** Length of a zip's end-of-central-directory record, the last bytes of an export (it has no comment). */
const ZIP_END_RECORD_BYTES = 22

/**
 * Throws unless the file ends with a zip's end record. A host stopped part
 * way (a Cloudflare Worker over its CPU limit) can end the response as if it
 * were complete; the archive is then cut off before its end record.
 */
export async function assertWholeZip(blob: Blob): Promise<void> {
  const end = new Uint8Array(await blob.slice(-ZIP_END_RECORD_BYTES).arrayBuffer())
  const whole = end.byteLength === ZIP_END_RECORD_BYTES && end[0] === 0x50 && end[1] === 0x4b && end[2] === 0x05 && end[3] === 0x06
  if (!whole) throw new Error('The export ended before its zip was complete')
}

/** The server can only cut a running download off, which the browser calls "network error". */
async function saveExport(res: Response, filename: string, onProgress?: (bytesReceived: number) => void): Promise<void> {
  try {
    await downloadBlob(res, filename, onProgress, assertWholeZip)
  } catch (cause) {
    throw new Error('Export failed: the download stopped before it finished. Please try again.', { cause })
  }
}

export function useExportAgentTemplate() {
  const queryClient = useQueryClient()
  const { track } = useAnalyticsTracking()

  return useMutation<void, Error, { agentSlug: string; agentName: string }>({
    mutationFn: async ({ agentSlug, agentName }) => {
      track('template_exported')
      const res = await apiFetch(`/api/agents/${encodeURIComponent(agentSlug)}/export-template`, {
        method: 'POST',
      })
      if (!res.ok) {
        const data = await res.json()
        throw new Error(data.error || 'Failed to export template')
      }

      await saveExport(res, `${agentName || agentSlug}-template${AGENT_PACKAGE_EXTENSION}`)
    },
    onMutate: () => {
      markHostExportBusy(queryClient)
    },
    onSettled: () => {
      settleHostExportStatus(queryClient)
    },
  })
}

export function useExportAgentFull() {
  const queryClient = useQueryClient()
  const { track } = useAnalyticsTracking()

  return useMutation<
    void,
    Error,
    { agentSlug: string; agentName: string; onProgress?: (bytesReceived: number) => void }
  >({
    mutationFn: async ({ agentSlug, agentName, onProgress }) => {
      track('agent_full_exported')
      const res = await apiFetch(`/api/agents/${encodeURIComponent(agentSlug)}/export-full`, {
        method: 'POST',
      })
      if (!res.ok) {
        const data = await res.json()
        throw new Error(data.error || 'Failed to export agent')
      }

      await saveExport(res, `${agentName || agentSlug}-full${AGENT_PACKAGE_EXTENSION}`, onProgress)
    },
    onMutate: () => {
      markHostExportBusy(queryClient)
    },
    onSettled: () => {
      settleHostExportStatus(queryClient)
    },
  })
}

export type ImportProgress = UploadProgress

const IMPORT_POLL_MS = 2_000
/** About an hour of polls. The host keeps a result for an hour after the import ends. */
const IMPORT_MAX_POLLS = 1_800
const IMPORT_MAX_POLL_FAILURES = 5

interface ImportPending {
  status: 'importing'
  importId: string
}

function isImportPending(value: unknown): value is ImportPending {
  return typeof value === 'object' && value !== null && (value as Partial<ImportPending>).status === 'importing'
}

/**
 * True for the import's own error. False when no answer of the import arrived:
 * the connection failed, or something in front of the host answered (502 and up).
 */
function isImportError(error: unknown): boolean {
  return error instanceof HttpError && error.status <= 500
}

/** One poll: the imported agent, or null while the import runs. */
async function readImport(importId: string): Promise<ApiAgentTemplateInstallResult | null> {
  const res = await apiFetch(`/api/agents/import-template/${encodeURIComponent(importId)}`)
  if (res.status === 202) return null
  if (!res.ok) throw await readHttpError(res, 'Failed to import the agent.')
  return await res.json() as ApiAgentTemplateInstallResult
}

/** Polls an import the host answered with 202 until it reports its result. */
export async function waitForImport(importId: string): Promise<ApiAgentTemplateInstallResult> {
  let failures = 0
  for (let poll = 0; poll < IMPORT_MAX_POLLS; poll++) {
    await new Promise((resolve) => setTimeout(resolve, IMPORT_POLL_MS))
    try {
      const agent = await readImport(importId)
      if (agent) return agent
      failures = 0
    } catch (error) {
      // The import goes on while the workspace blips, so a few failed polls are not its result.
      failures++
      if (isImportError(error) || failures >= IMPORT_MAX_POLL_FAILURES) throw error
    }
  }
  throw new Error('The import is still not finished. Check your agents before you import the file again.')
}

export function useImportAgentTemplate() {
  const queryClient = useQueryClient()
  const { track } = useAnalyticsTracking()
  // The import whose answer has not arrived. Asked for again, it goes out under its id, so the host does not run it twice.
  const unanswered = useRef<{ request: string; importId: string } | null>(null)

  return useMutation<
    ApiAgentTemplateInstallResult,
    Error,
    { file: File; mode?: 'template' | 'full'; name?: string; onProgress?: (p: ImportProgress) => void }
  >({
    meta: { skipGlobalErrorToast: true },
    mutationFn: async ({ file, mode, name, onProgress }) => {
      // Not the File itself: a package opened with the app is read from disk again for each try.
      const request = JSON.stringify([file.name, file.size, mode, name])
      if (unanswered.current?.request !== request) unanswered.current = { request, importId: uuid() }
      const { importId } = unanswered.current
      try {
        const answer = await uploadFileChunked<ApiAgentTemplateInstallResult | ImportPending>({
          url: '/api/agents/import-template',
          file,
          // `name` replaces the one the package carries. `importId` lets a long import answer 202.
          fields: { mode: mode || 'template', importId, ...(name ? { name } : {}) },
          onProgress,
        })
        const agent = isImportPending(answer) ? await waitForImport(importId) : answer
        unanswered.current = null
        return agent
      } catch (error) {
        if (isImportError(error)) unanswered.current = null
        throw error
      }
    },
    onSuccess: (result) => {
      track('agent_created', {
        source: 'file_import',
        has_template_prompt: Boolean(result.templatePrompt),
      })
      seedOwnerRole(queryClient, result.slug)
      queryClient.invalidateQueries({ queryKey: ['agents'] })
      queryClient.invalidateQueries({ queryKey: ['my-agent-roles'] })
    },
  })
}

export function useInstallAgentFromSkillset() {
  const queryClient = useQueryClient()
  const { track } = useAnalyticsTracking()

  return useMutation<
    ApiAgentTemplateInstallResult,
    Error,
    {
      skillsetId: string
      agentPath: string
      agentName: string
      agentVersion: string
    }
  >({
    meta: { skipGlobalErrorToast: true },
    mutationFn: async ({ skillsetId, agentPath, agentName, agentVersion }) => {
      const res = await apiFetch('/api/agents/install-from-skillset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ skillsetId, agentPath, agentName, agentVersion }),
      })
      if (!res.ok) {
        const data = await res.json()
        throw new Error(data.error || 'Failed to install agent from skillset')
      }
      return res.json()
    },
    onSuccess: (result) => {
      track('agent_created', {
        source: 'skillset',
        has_template_prompt: Boolean(result.templatePrompt),
      })
      seedOwnerRole(queryClient, result.slug)
      queryClient.invalidateQueries({ queryKey: ['agents'] })
      queryClient.invalidateQueries({ queryKey: ['discoverable-agents'] })
      queryClient.invalidateQueries({ queryKey: ['my-agent-roles'] })
    },
  })
}

// Tracks slugs whose session-scoped background refresh has already fired,
// so we don't hammer the refresh endpoint on every remount. Cleared on
// full page reload.
const templateRefreshSet = new Set<string>()

function statusesEqual(a: ApiAgentTemplateStatus, b: ApiAgentTemplateStatus): boolean {
  if (a === b) return true
  return (
    a.type === b.type
    && a.skillsetId === b.skillsetId
    && a.skillsetName === b.skillsetName
    && a.sourceLabel === b.sourceLabel
    && a.latestVersion === b.latestVersion
    && a.openPrUrl === b.openPrUrl
    && a.publishable === b.publishable
  )
}

export function useAgentTemplateStatus(agentSlug: string | null) {
  const queryClient = useQueryClient()

  const query = useQuery<ApiAgentTemplateStatus>({
    queryKey: ['agent-template-status', agentSlug],
    queryFn: async () => {
      const res = await apiFetch(`/api/agents/${encodeURIComponent(agentSlug!)}/template-status`)
      if (!res.ok) throw new Error('Failed to fetch template status')
      return await res.json() as ApiAgentTemplateStatus
    },
    enabled: !!agentSlug,
  })

  // Fire a single background refresh per slug, per session — this kicks any
  // pending queue items forward and adopts merged content. We do it in an
  // effect (not inside queryFn) so the read path stays pure and React Query's
  // own retries/refetches don't trigger extra network calls.
  const lastSlugRef = useRef<string | null>(null)
  useEffect(() => {
    if (!agentSlug) return
    if (lastSlugRef.current === agentSlug) return
    lastSlugRef.current = agentSlug

    if (templateRefreshSet.has(agentSlug)) return
    templateRefreshSet.add(agentSlug)

    let cancelled = false
    apiFetch(`/api/agents/${encodeURIComponent(agentSlug)}/template-refresh?background=1`, { method: 'POST' })
      .then(async (r) => {
        if (cancelled || !r.ok) return
        const fresh = await r.json() as ApiAgentTemplateStatus
        const current = queryClient.getQueryData<ApiAgentTemplateStatus>(['agent-template-status', agentSlug])
        if (!current || !statusesEqual(fresh, current)) {
          queryClient.setQueryData(['agent-template-status', agentSlug], fresh)
        }
      })
      .catch(() => { /* best-effort; a user-triggered refresh surfaces the error */ })

    return () => { cancelled = true }
  }, [agentSlug, queryClient])

  return query
}

export function useRefreshAgentTemplateStatus() {
  const queryClient = useQueryClient()

  return useMutation<
    ApiAgentTemplateStatus,
    Error,
    { agentSlug: string }
  >({
    meta: { skipGlobalErrorToast: true },
    mutationFn: async ({ agentSlug }) => {
      const res = await apiFetch(`/api/agents/${encodeURIComponent(agentSlug)}/template-refresh`, {
        method: 'POST',
      })
      if (!res.ok) {
        const data = await res.json()
        throw new Error(data.error || 'Failed to refresh template status')
      }
      return res.json()
    },
    onSuccess: (data, vars) => {
      queryClient.setQueryData(['agent-template-status', vars.agentSlug], data)
    },
  })
}

function useTemplateUpdateMutation(errorMessage: string) {
  const queryClient = useQueryClient()

  return useMutation<
    { updated: boolean },
    Error,
    { agentSlug: string }
  >({
    mutationFn: async ({ agentSlug }) => {
      const res = await apiFetch(`/api/agents/${encodeURIComponent(agentSlug)}/template-update`, {
        method: 'POST',
      })
      if (!res.ok) {
        const data = await res.json()
        throw new Error(data.error || errorMessage)
      }
      return res.json()
    },
    onSuccess: (_, vars) => {
      queryClient.invalidateQueries({ queryKey: ['agent-template-status', vars.agentSlug] })
      queryClient.invalidateQueries({ queryKey: ['agents'] })
    },
  })
}

export function useUpdateAgentTemplate() {
  return useTemplateUpdateMutation('Failed to update template')
}

export function useForceSyncAgentTemplate() {
  return useTemplateUpdateMutation('Failed to sync template from remote')
}

export interface AgentTemplatePRInfo {
  agentName: string
  agentPath: string
  skillsetUrl: string
  suggestedTitle: string
  suggestedBody: string
  suggestedVersion: string
}

export function useAgentTemplatePRInfo(agentSlug: string | null) {
  return useQuery<AgentTemplatePRInfo>({
    queryKey: ['agent-template-pr-info', agentSlug],
    queryFn: async () => {
      const res = await apiFetch(`/api/agents/${encodeURIComponent(agentSlug!)}/template-pr-info`)
      if (!res.ok) {
        const data = await res.json()
        throw new Error(data.error || 'Failed to get PR info')
      }
      return res.json()
    },
    enabled: !!agentSlug,
  })
}

export function useCreateAgentTemplatePR() {
  const queryClient = useQueryClient()

  return useMutation<
    { prUrl?: string; successMessage: string },
    Error,
    { agentSlug: string; title: string; body: string; newVersion?: string }
  >({
    meta: { skipGlobalErrorToast: true },
    mutationFn: async ({ agentSlug, title, body, newVersion }) => {
      const res = await apiFetch(`/api/agents/${encodeURIComponent(agentSlug)}/template-create-pr`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title, body, newVersion }),
      })
      if (!res.ok) {
        const data = await res.json()
        throw new Error(data.error || 'Failed to create PR')
      }
      return res.json()
    },
    onSuccess: (_, vars) => {
      queryClient.invalidateQueries({ queryKey: ['agent-template-status', vars.agentSlug] })
    },
  })
}

export interface AgentTemplatePublishInfo {
  agentName: string
  skillsetUrl: string
  skillsetName: string
  suggestedTitle: string
  suggestedBody: string
  suggestedVersion: string
}

export function useAgentTemplatePublishInfo(
  agentSlug: string | null,
  skillsetId: string | null,
) {
  return useQuery<AgentTemplatePublishInfo>({
    queryKey: ['agent-template-publish-info', agentSlug, skillsetId],
    queryFn: async () => {
      const res = await apiFetch(
        `/api/agents/${encodeURIComponent(agentSlug!)}/template-publish-info?skillsetId=${encodeURIComponent(skillsetId!)}`
      )
      if (!res.ok) {
        const data = await res.json()
        throw new Error(data.error || 'Failed to get publish info')
      }
      return res.json()
    },
    enabled: !!agentSlug && !!skillsetId,
  })
}

export function usePublishAgentTemplate() {
  const queryClient = useQueryClient()

  return useMutation<
    { prUrl?: string; successMessage: string },
    Error,
    {
      agentSlug: string
      skillsetId: string
      title: string
      body: string
      newVersion?: string
    }
  >({
    meta: { skipGlobalErrorToast: true },
    mutationFn: async ({ agentSlug, skillsetId, title, body, newVersion }) => {
      const res = await apiFetch(`/api/agents/${encodeURIComponent(agentSlug)}/template-publish`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ skillsetId, title, body, newVersion }),
      })
      if (!res.ok) {
        const data = await res.json()
        throw new Error(data.error || 'Failed to publish template')
      }
      return res.json()
    },
    onSuccess: (_, vars) => {
      queryClient.invalidateQueries({ queryKey: ['agent-template-status', vars.agentSlug] })
      queryClient.invalidateQueries({ queryKey: ['discoverable-agents'] })
    },
  })
}
