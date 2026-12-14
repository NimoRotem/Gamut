import { useState, type ReactNode } from 'react'
import { ChevronDown, ExternalLink, Loader2 } from 'lucide-react'
import { Button } from '@renderer/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@renderer/components/ui/collapsible'
import { useDialogs } from '@renderer/context/dialog-context'
import { useSaveVoiceConnection } from '@renderer/hooks/use-voice-connections'
import type { VoiceProviderOption } from '@renderer/lib/voice/contracts/presentation'
import { VOICE_PROVIDER_OPTIONS } from '@renderer/lib/voice/registry/catalog'
import { readAloud } from '@renderer/lib/voice/services/read-aloud'
import type { VoiceConnectionView, VoiceRole } from '@shared/lib/voice/connection-types'
import type { VoiceRouting } from '@shared/lib/voice/routing'
import { cn } from '@shared/lib/utils/cn'
import { ProviderApiKeyInput } from './provider-api-key-input'
import { VoiceConnectionModels } from './voice-connection-models'
import { SettingField, SettingsSection } from './setting-row'

const ROLE_NAMES: Record<VoiceRole, string> = {
  stt: 'Speech-to-text',
  tts: 'Text-to-speech',
  conversation: 'Voice mode',
}
const ROLES = Object.keys(ROLE_NAMES) as VoiceRole[]

/**
 * One connection: a header that says how it stands and which roles it serves,
 * folding away everything it is set up with. A connection in use that cannot
 * serve its role opens by itself, until the person folds it.
 */
function ConnectionSection({ connection, status, roles, attention, children }: {
  connection: VoiceConnectionView
  status?: ReactNode
  roles: VoiceRole[]
  attention: boolean
  children: ReactNode
}) {
  const [picked, setPicked] = useState<boolean | null>(null)
  return (
    <Collapsible
      open={picked ?? attention}
      onOpenChange={setPicked}
      className="rounded-card border border-border/60 bg-background"
      data-testid={`voice-connection-${connection.id}`}
    >
      <CollapsibleTrigger className="flex w-full items-center gap-3 rounded-card px-4 py-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground transition-transform [[data-state=closed]>&]:-rotate-90" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium">{connection.name}</div>
          {status && <div className={cn('mt-0.5 text-[11px]', attention ? 'text-destructive' : 'text-muted-foreground')}>{status}</div>}
        </div>
        {roles.length > 0 && (
          <div className="flex shrink-0 flex-wrap justify-end gap-1">
            {roles.map(role => (
              <span key={role} className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">{ROLE_NAMES[role]}</span>
            ))}
          </div>
        )}
      </CollapsibleTrigger>
      <CollapsibleContent className="space-y-4 border-t border-border/50 px-4 py-4">{children}</CollapsibleContent>
    </Collapsible>
  )
}

/** The header's one line: its models, where its key comes from, or else whether it can serve. */
function connectionStatus({ credential, roles, models }: VoiceConnectionView): string {
  if (models) {
    const installed = models.models.filter(model => model.installed)
    return installed.length ? `Downloaded: ${installed.map(model => model.label).join(', ')}` : 'No models downloaded'
  }
  if (credential) {
    if (credential.source === 'settings') return 'API key saved'
    if (credential.source === 'env') return `API key from ${credential.envVar}`
    return 'No API key'
  }
  for (const availability of Object.values(roles)) {
    if (!availability.ready) return availability.reason
  }
  return 'Connected'
}

function ApiKeyField({ connection, option, routing, disabled }: {
  connection: VoiceConnectionView & { credential: NonNullable<VoiceConnectionView['credential']> }
  option?: VoiceProviderOption
  routing: VoiceRouting
  disabled: boolean
}) {
  const saveConnection = useSaveVoiceConnection()
  const { credential } = connection
  const entry = option?.keyEntry
  return (
    <ProviderApiKeyInput
      providerId={connection.id}
      label="API key"
      envVarName={credential.envVar}
      placeholder={entry?.placeholder}
      status={{ isConfigured: credential.source !== 'none', source: credential.source }}
      showNotConfiguredAlert={false}
      showRemoveConfirm={false}
      disabled={disabled}
      layout="rows"
      save={async (apiKey) => {
        try {
          await saveConnection.mutateAsync({ id: connection.id, save: { apiKey } })
          // A reader holding the old key's credentials has to fetch new ones.
          if (routing.tts === connection.id) readAloud.resetConnection()
          return { valid: true }
        } catch (error) {
          return { valid: false, error: error instanceof Error ? error.message : 'Could not save the key' }
        }
      }}
      helpText={
        credential.source === 'settings' ? 'Saved on this server. Enter a new key to replace it.'
          : credential.source === 'env' ? `Save a key here to override ${credential.envVar}.`
            : entry && (
              <>
                Get one from the{' '}
                <a href={entry.dashboardUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-primary hover:underline">
                  {entry.dashboardLabel}
                  <ExternalLink className="h-3 w-3" />
                </a>
              </>
            )
      }
    />
  )
}

/**
 * Settings → Voice: every connection the host has, each holding all of its
 * own settings (`GET /api/voice/connections`, saved through
 * `PUT /api/voice/connections/:id`). The default voice belongs to the
 * connection that reads aloud, since each connection has its own voices.
 */
export function VoiceConnections({ connections, routing, disabled, ttsSettings }: {
  connections: readonly VoiceConnectionView[] | undefined
  routing: VoiceRouting
  disabled: boolean
  /** Rows only the text-to-speech connection carries (the workspace's default voice). */
  ttsSettings?: ReactNode
}) {
  const { openSettings } = useDialogs()
  const order = VOICE_PROVIDER_OPTIONS.map(option => option.value)
  // The renderer's order; a connection this renderer does not know yet (a newer host) goes last.
  const listed = [...(connections ?? [])].sort((a, b) => (order.indexOf(a.id) + 1 || Infinity) - (order.indexOf(b.id) + 1 || Infinity))
  return (
    <SettingsSection title="Connections">
      {!connections ? (
        <Loader2 className="mx-1 h-4 w-4 animate-spin text-muted-foreground" aria-label="Loading connections" />
      ) : (
        <div className="space-y-2">
          {listed.map(connection => {
            const option = VOICE_PROVIDER_OPTIONS.find(p => p.value === connection.id)
            const roles = ROLES.filter(role => routing[role] === connection.id)
            const attention = roles.some(role => connection.roles[role]?.ready === false)
            const { credential, models } = connection
            return (
              <ConnectionSection key={connection.id} connection={connection} roles={roles} attention={attention} status={connectionStatus(connection)}>
                {option?.note && <p className="text-[11px] text-muted-foreground">{option.note}</p>}
                {credential && <ApiKeyField connection={{ ...connection, credential }} option={option} routing={routing} disabled={disabled} />}
                {models && <VoiceConnectionModels connection={{ ...connection, models }} />}
                {option?.managedIn && (
                  <SettingField
                    name={`${connection.name} account`}
                    right={<Button size="sm" variant="soft" onClick={() => openSettings(option.managedIn!.tab)}>{option.managedIn.label}</Button>}
                  />
                )}
                {routing.tts === connection.id && ttsSettings}
              </ConnectionSection>
            )
          })}
        </div>
      )}
    </SettingsSection>
  )
}
