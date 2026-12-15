import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useComposerOptions } from '@renderer/components/messages/composer-options'
import { agentDefaultRuntimeOptions } from '@shared/lib/container/runtime-options'
import type { Attachment, ReferenceAttachment } from '@renderer/components/messages/attachment-preview'
import { useInheritedOptions } from '@renderer/context/drafts-context'
import { apiFetch } from '@renderer/lib/api'
import { appendComputerUseNote } from '@shared/lib/utils/computer-use-note'
import { uploadFileChunked, type UploadProgress } from '@renderer/lib/upload'
import { useAgentPreferences } from './use-agent-preferences'
import { strongerTier } from '@shared/lib/llm-provider/auto-model'
import { findPotentialSecrets } from '@renderer/lib/secret-detection'
import { useAutoModelTier } from './use-auto-model-tier'
import { useMessageComposer } from './use-message-composer'
import { useCreateSession } from './use-sessions'

type CreatedSession = Awaited<ReturnType<ReturnType<typeof useCreateSession>['mutateAsync']>>

interface NewSessionComposerOptions {
  /** Empty until a surface with an agent picker has selected one. */
  agentSlug: string
  /**
   * Where this composer keeps what is unsent: text, files and model picks. A
   * draft moved here (a stale session's Start Fresh) is what it starts with.
   */
  draftKey: string
  references?: readonly ReferenceAttachment[]
  followDefaults?: boolean
  /** Offer Auto: the model is picked from the message as it is written, and once more for the text that is sent. */
  autoModel?: boolean
  /** The agent may still change for the text as it is: Auto waits for it. A send does not. */
  agentPending?: boolean
  /** Dispatch waits for each selected agent's preferences before locking its defaults. */
  waitForAgentDefaults?: boolean
  /** Surface-specific guards, such as runtime readiness. */
  submitDisabled?: boolean
  /**
   * Start the session with computer use on (the launcher's toggle): it may use
   * any app without asking, and the agent is told so, and which attachment is
   * the screenshot of the screen.
   */
  computerUse?: { screenshotName?: string }
  /** Analytics-only: names the launcher when it is not an agent's composer. */
  surface?: 'quick_dispatch'
  agentRuntimeErrorsShownInline?: boolean
  onSessionCreated: (result: { agentSlug: string; session: CreatedSession; content: string }) => void | Promise<void>
  onError?: (error: unknown) => void
}

function attachmentName(attachment: Attachment): string {
  if (attachment.type === 'file') return attachment.file.name
  return attachment.type === 'folder' || attachment.type === 'mount' ? attachment.folderName : attachment.name
}

/**
 * Start a conversation from Agent Home, Team Brain or the dispatch launcher.
 * Owns agent uploads, model defaults and submission; the caller owns its UI,
 * runtime policy and navigation (the launcher has no router).
 */
export function useNewSessionComposer({
  agentSlug,
  draftKey,
  references,
  followDefaults,
  autoModel = false,
  agentPending = false,
  waitForAgentDefaults = false,
  submitDisabled = false,
  computerUse,
  surface,
  agentRuntimeErrorsShownInline,
  onSessionCreated,
  onError,
}: NewSessionComposerOptions) {
  const { data: agentPrefs, isFetched } = useAgentPreferences(agentSlug)
  // The options of the session a draft was moved out of, for this visit only.
  const inheritedOptions = useInheritedOptions(draftKey)
  const options = useComposerOptions({
    initial: inheritedOptions,
    agentDefault: agentDefaultRuntimeOptions(agentPrefs),
    agentKey: agentSlug,
    agentSlug,
    agentDefaultsReady: waitForAgentDefaults ? isFetched : undefined,
    followDefaults,
    draftKey,
    allowAuto: autoModel,
  })
  const createSession = useCreateSession({ agentRuntimeErrorsShownInline })
  // Auto judges the final text before the session is created; a second Enter meanwhile is not a second session.
  const [picking, setPicking] = useState(false)
  const pickTier = useRef<ReturnType<typeof useAutoModelTier>['decide'] | null>(null)
  const disabled = submitDisabled || picking || createSession.isPending || !agentSlug
  const composer = useMessageComposer({
    agentSlug,
    uploadFile: useCallback(({ file, onProgress, signal, stallMs }: { file: File; onProgress?: (p: UploadProgress) => void; signal?: AbortSignal; stallMs?: number }) => {
      if (!agentSlug) return Promise.reject(new Error('No agent selected'))
      return uploadFileChunked<{ path: string }>({ url: `/api/agents/${agentSlug}/upload-file`, file, onProgress, signal, stallMs })
    }, [agentSlug]),
    uploadFolder: useCallback(async ({ sourcePath }: { sourcePath: string }) => {
      if (!agentSlug) throw new Error('No agent selected')
      const res = await apiFetch(`/api/agents/${agentSlug}/upload-folder`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourcePath }),
      })
      if (!res.ok) throw new Error('Failed to upload folder')
      return res.json() as Promise<{ path: string }>
    }, [agentSlug]),
    onSubmit: useCallback(async (content: string, sent: { text: string }) => {
      if (!agentSlug) throw new Error('No agent selected')
      try {
        let tier: Awaited<ReturnType<NonNullable<typeof pickTier.current>>>
        if (options.auto?.selected && pickTier.current) {
          setPicking(true)
          try {
            tier = await pickTier.current(sent.text)
            // No answer in time, and the one shown was for other text: it counts only if it is the stronger.
            if (tier === undefined) tier = strongerTier(options.auto.tier ?? options.auto.fallback, options.auto.fallback)
          } finally {
            setPicking(false)
          }
        }
        const runtimeOptions = options.toRuntimeOptions(tier)
        const session = await createSession.mutateAsync({
          agentSlug,
          message: computerUse ? appendComputerUseNote(content, computerUse.screenshotName) : content,
          ...runtimeOptions,
          ...(computerUse ? { computerUse: true } : {}),
          ...(surface ? { surface } : {}),
        })
        // The session has the picks now, so they are no longer unsent.
        options.markSubmitted(runtimeOptions)
        await onSessionCreated({ agentSlug, session, content })
      } catch (error) {
        onError?.(error)
        throw error // useMessageComposer preserves the draft on failure.
      }
    }, [agentSlug, createSession, options, computerUse, surface, onSessionCreated, onError]),
    submitDisabled: disabled,
    keepMessageUntilComplete: true,
    draftKey,
    references,
  })

  const autoTier = useAutoModelTier({
    agentSlug,
    message: composer.message,
    // Not the launcher's own screenshot: it comes with every computer-use task and says nothing about this one.
    attachments: [...composer.attachments, ...(references ?? [])].map(attachmentName).filter((name) => name !== computerUse?.screenshotName),
    llmProviderId: options.llmProviderId,
    // Text that may hold a password waits for the person to say what to do with it.
    enabled: !!options.auto?.selected && options.auto.ready && composer.potentialSecrets.length === 0,
    hold: agentPending,
  })
  pickTier.current = async (text) => {
    // The person may have kept what looks like a secret in the text on screen. Newer words are checked afresh.
    const secrets = text === composer.message ? composer.potentialSecrets : findPotentialSecrets(text)
    return options.auto?.ready && secrets.length === 0 ? autoTier.decide(text) : null
  }
  const setTier = options.auto?.setTier
  useEffect(() => { setTier?.(autoTier.tier) }, [setTier, autoTier.tier])
  const composerOptions = useMemo(
    () => (options.auto ? { ...options, auto: { ...options.auto, deciding: autoTier.deciding } } : options),
    [options, autoTier.deciding],
  )

  return { composer, composerOptions, createSession, isDisabled: disabled || composer.isUploading }
}
