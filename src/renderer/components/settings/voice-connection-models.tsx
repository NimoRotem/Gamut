import { useState, type HTMLAttributes, type ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Download, ExternalLink, Trash2, X } from 'lucide-react'
import { Button } from '@renderer/components/ui/button'
import { Progress } from '@renderer/components/ui/progress'
import { apiFetch } from '@renderer/lib/api'
import { useSaveVoiceConnection, VOICE_CONNECTIONS_QUERY_KEY } from '@renderer/hooks/use-voice-connections'
import type { VoiceConnectionView, VoiceModelDownloadView, VoiceModelView, VoiceModelsView } from '@shared/lib/voice/connection-types'
import { RadioIndicator } from './provider-card'

function megabytes(bytes: number): string {
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`
}

const PHASE_LABEL: Record<VoiceModelDownloadView['phase'], string> = {
  starting: 'Starting',
  downloading: 'Downloading',
  verifying: 'Checking',
  unpacking: 'Unpacking',
}

function ModelRow({ model, download, selected, onSelect, busy, act }: {
  model: VoiceModelView
  download?: VoiceModelDownloadView
  selected: boolean
  onSelect?: () => void
  busy: boolean
  act: (action: 'download' | 'cancel' | 'delete') => void
}) {
  const running = download?.state === 'running'
  const failed = download?.state === 'failed'
  const percent = download && download.totalBytes ? (download.completedBytes / download.totalBytes) * 100 : 0
  const details = (
    <div className="min-w-0 space-y-0.5">
      <div className="flex items-center gap-2 text-xs font-medium">
        {model.label}
        {model.installed && !onSelect && (
          <span className="text-xs px-2 py-0.5 rounded-full bg-green-500/10 text-green-700 dark:text-green-400">Downloaded</span>
        )}
      </div>
      <p className="text-[11px] text-muted-foreground">{model.description}</p>
      <p className="text-[11px] text-muted-foreground">
        {megabytes(model.downloadBytes)} download · {megabytes(model.installedBytes)} on disk · {model.languageSummary} ·{' '}
        <a
          href={model.license.url}
          target="_blank"
          rel="noopener noreferrer"
          className="text-primary hover:underline inline-flex items-center gap-0.5"
          onClick={(e) => e.stopPropagation()}
        >
          {model.license.name}<ExternalLink className="h-3 w-3" />
        </a>
      </p>
      {model.license.notice && <p className="text-[11px] text-muted-foreground">{model.license.notice}</p>}
    </div>
  )
  // Only a downloaded model can be chosen; the others show their radio empty and dimmed beside Download.
  const choosable = model.installed && !busy
  const choose = () => { if (choosable && !selected) onSelect?.() }
  return (
    <div className="py-3 px-4 space-y-2" data-testid={`voice-model-${model.id}`}>
      <div className="flex items-start justify-between gap-3">
        {onSelect ? (
          // A div rather than a <button>: the details carry a real link (the licence).
          <div
            role="radio"
            aria-checked={selected}
            aria-disabled={!choosable || undefined}
            tabIndex={model.installed ? 0 : -1}
            onClick={choose}
            onKeyDown={(e) => {
              if (e.target !== e.currentTarget) return
              if (e.key === ' ' || e.key === 'Enter') {
                e.preventDefault()
                choose()
              }
            }}
            className={`flex min-w-0 flex-1 items-start gap-3 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 ${
              model.installed ? 'cursor-pointer' : 'cursor-default'
            }`}
          >
            <RadioIndicator selected={selected} disabled={!model.installed} />
            {details}
          </div>
        ) : details}
        <div className="flex shrink-0 items-center gap-2">
          {model.installed ? (
            <Button size="sm" variant="ghost" onClick={() => act('delete')} disabled={busy} aria-label={`Delete ${model.label}`}>
              <Trash2 className="h-4 w-4" />
            </Button>
          ) : running ? (
            <Button size="sm" variant="ghost" onClick={() => act('cancel')} disabled={busy} aria-label={`Cancel downloading ${model.label}`}>
              <X className="h-4 w-4" />
            </Button>
          ) : (
            <Button size="sm" variant="outline" onClick={() => act('download')} disabled={busy}>
              <Download className="h-4 w-4 mr-1" />{failed ? 'Retry' : 'Download'}
            </Button>
          )}
        </div>
      </div>
      {running && download && (
        <div className="space-y-1">
          <Progress percent={percent} role="progressbar" aria-label={`Downloading ${model.label}`} aria-valuenow={Math.floor(percent)} aria-valuemin={0} aria-valuemax={100} />
          <p className="text-[11px] text-muted-foreground">
            {PHASE_LABEL[download.phase]} {download.totalBytes ? `${megabytes(download.completedBytes)} of ${megabytes(download.totalBytes)}` : ''}
          </p>
        </div>
      )}
      {failed && <p className="text-xs text-destructive">{download?.error}</p>}
    </div>
  )
}

const LIST_CLASS = 'rounded-card border border-border/60 divide-y divide-border/50 overflow-hidden'

function ModelGroup({ title, help, children, ...props }: { title: string; help: string; children: ReactNode } & HTMLAttributes<HTMLDivElement>) {
  return (
    <div className="space-y-2" {...props}>
      <div>
        <div className="text-xs font-medium">{title}</div>
        <p className="text-[11px] text-muted-foreground mt-0.5">{help}</p>
      </div>
      {children}
    </div>
  )
}

/**
 * The models of a connection that runs its own (Local, the host's
 * `models` capability): which are on this computer, getting more, and the one
 * dictation uses. Downloads go through `/api/voice/connections/:id/models`;
 * the pick is the connection's save. Progress arrives over the live feed.
 */
export function VoiceConnectionModels({ connection }: { connection: VoiceConnectionView & { models: VoiceModelsView } }) {
  const queryClient = useQueryClient()
  const saveConnection = useSaveVoiceConnection()
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const { models } = connection
  const base = `/api/voice/connections/${connection.id}/models`

  /** One request at a time; what went wrong shows above the lists until the next one. */
  const run = async (work: () => Promise<void>) => {
    setBusy(true)
    setActionError(null)
    try {
      await work()
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'The request failed.')
    } finally {
      setBusy(false)
      await queryClient.invalidateQueries({ queryKey: VOICE_CONNECTIONS_QUERY_KEY })
    }
  }
  const request = (path: string, method: 'POST' | 'DELETE', failure: string) => run(async () => {
    const res = await apiFetch(path, { method })
    if (!res.ok) {
      const body = await res.json().catch(() => null) as { error?: string } | null
      throw new Error(body?.error ?? `${failure} (${res.status}).`)
    }
  })

  const act = (model: VoiceModelView, action: 'download' | 'cancel' | 'delete') => {
    if (action === 'download') return request(`${base}/${model.id}/download`, 'POST', `Could not download ${model.label}`)
    if (action === 'cancel') return request(`${base}/${model.id}/download`, 'DELETE', 'Could not cancel the download')
    return request(`${base}/${model.id}`, 'DELETE', `Could not delete ${model.label}`)
  }
  const select = (model: VoiceModelView) => run(async () => {
    await saveConnection.mutateAsync({ id: connection.id, save: { sttModel: model.id } })
  })

  const group = (role: VoiceModelView['role']) => models.models.filter((model) => model.role === role).map((model) => (
    <ModelRow
      key={model.id}
      model={model}
      download={models.downloads.find((entry) => entry.model === model.id)}
      selected={model.installed && models.sttModel === model.id}
      onSelect={role === 'stt' ? () => { void select(model) } : undefined}
      busy={busy}
      act={(action) => { void act(model, action) }}
    />
  ))

  return (
    <>
      {actionError && <p className="text-xs text-destructive" role="alert" data-testid="voice-model-action-error">{actionError}</p>}
      <ModelGroup title="Speech-to-text model" help="Dictation and voice mode use the model you pick." data-testid="voice-stt-models">
        <div className={LIST_CLASS} role="radiogroup" aria-label="Dictation model">{group('stt')}</div>
      </ModelGroup>
      <ModelGroup title="Text-to-speech models" help="Each downloaded model adds its voices to the voice picker." data-testid="voice-tts-models">
        <div className={LIST_CLASS}>{group('tts')}</div>
      </ModelGroup>
      <p className="text-[11px] text-muted-foreground" data-testid="voice-models-runtime">{models.runtime}</p>
    </>
  )
}
