import { apiFetch } from '@renderer/lib/api'
import { downloadBlob } from '@renderer/lib/download'
import { exportReportSchema, type CompletedExportReport, type ExportReport } from '@shared/lib/services/export-report-schema'

/** The report is stored just before the download ends; a broken one can be noticed here first. */
const REPORT_ATTEMPTS = 3
const REPORT_RETRY_MS = 400

async function readReport(agentSlug: string, exportId: string): Promise<ExportReport | null> {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await apiFetch(`/api/agents/${encodeURIComponent(agentSlug)}/export-report/${exportId}`)
      if (res.ok) return exportReportSchema.parse(await res.json())
    } catch {
      // No answer, or not one this version reads: the same as no report.
    }
    if (attempt === REPORT_ATTEMPTS) return null
    await new Promise((resolve) => setTimeout(resolve, REPORT_RETRY_MS))
  }
}

async function errorMessageOf(res: Response): Promise<string> {
  const body = (await res.json().catch(() => null)) as { error?: unknown } | null
  return typeof body?.error === 'string' && body.error ? body.error : `The server answered ${res.status}.`
}

/**
 * Export an agent and save the file. Resolves with what the export left out or
 * renamed, or null when the server has no report. A failure rejects with the
 * reason the server recorded: the browser itself only says "network error".
 */
export async function downloadAgentExport(options: {
  agentSlug: string
  type: 'template' | 'full'
  fallbackFilename: string
  onProgress?: (bytesReceived: number) => void
}): Promise<CompletedExportReport | null> {
  const { agentSlug, type } = options
  const exportId = crypto.randomUUID()
  let res: Response
  try {
    res = await apiFetch(`/api/agents/${encodeURIComponent(agentSlug)}/export-${type}?exportId=${exportId}`, { method: 'POST' })
  } catch (error) {
    // fetch's own failure; anything else (a sleeping workspace) already says what it is.
    if (!(error instanceof TypeError)) throw error
    throw new Error('Export failed: could not reach the server. Check your connection and try again.', { cause: error })
  }
  if (!res.ok) throw new Error(`Export failed: ${await errorMessageOf(res)}`)

  try {
    await downloadBlob(res, options.fallbackFilename, options.onProgress)
  } catch (error) {
    const report = await readReport(agentSlug, exportId)
    throw new Error(
      report?.status === 'failed'
        ? `Export failed: ${report.error}`
        : 'Export failed: the download was interrupted before it finished. Try again.',
      { cause: error },
    )
  }
  const report = await readReport(agentSlug, exportId)
  return report?.status === 'complete' ? report : null
}
