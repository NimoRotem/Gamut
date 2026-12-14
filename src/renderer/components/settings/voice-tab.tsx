import { VOICE_PROVIDER_OPTIONS, getConversationNotice } from '@renderer/lib/voice/registry/catalog'
import { useState, useCallback, type ReactNode } from 'react'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { Button } from '@renderer/components/ui/button'
import { Switch } from '@renderer/components/ui/switch'
import { Alert, AlertDescription } from '@renderer/components/ui/alert'
import { useSettings, useUpdateSettings } from '@renderer/hooks/use-settings'
import { useUserSettings, useUpdateUserSettings } from '@renderer/hooks/use-user-settings'
import { useUser } from '@renderer/context/user-context'
import { AlertTriangle, Loader2, Square, Volume2 } from 'lucide-react'
import { useIsTtsConfigured, useVoiceConversationEngine, useTtsVoices, useVoiceInput } from '@renderer/hooks/use-voice-input'
import { readAloud } from '@renderer/lib/voice/services/read-aloud'
import { useReadAloud } from '@renderer/hooks/use-read-aloud'
import { VoiceInputButton, VoiceInputError } from '@renderer/components/ui/voice-input-button'
import { useSaveVoiceConnection, useVoiceConnections } from '@renderer/hooks/use-voice-connections'
import type { VoiceProvider } from '@shared/lib/config/settings'
import type { VoiceConnectionView } from '@shared/lib/voice/connection-types'
import { STT_PROVIDERS, TTS_PROVIDERS, LIVE_PROVIDERS } from '@shared/lib/voice/provider-types'
import { voiceRouting, type VoiceRouting } from '@shared/lib/voice/routing'
// The one place settings mention the shipped iOS app's limits; it goes with the compat layer.
import { supportsMobileChainedCall } from '@shared/lib/voice/mobile-compat'
import { TTS_SPEEDS, resolveHoldSound, resolveTtsSpeed, resolveUserMusic, type TtsVoiceInfo } from '@shared/lib/voice/tts-preferences'
import { userMusicSupported } from '@renderer/hooks/use-user-music'
import { MicrophoneSettings } from './microphone-settings'
import { SettingField, SettingRow, SettingsCard, SettingsSection } from './setting-row'
import { VoiceConnections } from './voice-connections'

function VoiceTest() {
  const [transcript, setTranscript] = useState('')

  const voiceInput = useVoiceInput({
    onTranscriptUpdate: useCallback((text: string) => {
      setTranscript(text)
    }, []),
  })

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <VoiceInputButton voiceInput={voiceInput} message="" size="sm" />
        <span className="text-sm text-muted-foreground">
          {voiceInput.isConnecting
            ? 'Connecting...'
            : voiceInput.isFinalizing
              ? 'Finishing…'
              : voiceInput.isRecording
                ? 'Listening — speak now'
                : 'Click to test voice input'}
        </span>
      </div>

      {(transcript || voiceInput.isRecording) && (
        <div className="rounded-card border bg-muted/50 p-3 text-sm min-h-[60px]">
          {!transcript && voiceInput.isRecording && (
            <span className="text-muted-foreground/60 italic animate-pulse">
              Listening... speak now
            </span>
          )}
          {transcript}
        </div>
      )}

      <VoiceInputError error={voiceInput.error} onDismiss={voiceInput.clearError} />
    </div>
  )
}

const VOICE_PREVIEW_ID = 'settings-voice-preview'
const VOICE_PREVIEW_TEXT = 'Hi! This is how your agent will sound when it reads a reply out loud.'

function VoicePreviewRow() {
  const { status, toggle, error } = useReadAloud(VOICE_PREVIEW_ID, VOICE_PREVIEW_TEXT)
  const busy = status === 'connecting'
  return (
    <SettingRow
      name="Hear a sample"
      right={
        <Button size="sm" variant="soft" onClick={toggle} disabled={busy} data-testid="voice-preview-button">
          {busy ? (
            <Loader2 className="h-4 w-4 mr-2 animate-spin" />
          ) : status === 'speaking' ? (
            <Square className="h-4 w-4 mr-2 fill-current" />
          ) : (
            <Volume2 className="h-4 w-4 mr-2" />
          )}
          {status === 'speaking' ? 'Stop' : 'Preview voice'}
        </Button>
      }
    >
      {error && (
        <Alert variant="destructive" className="mt-2">
          <AlertTriangle className="h-4 w-4" />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
    </SettingRow>
  )
}

/** Picker value meaning "no personal pick: follow the workspace default". */
const WORKSPACE_DEFAULT = 'workspace-default'

function voiceLabel(voices: readonly TtsVoiceInfo[], voice: string): string {
  return voices.find((v) => v.id === voice)?.label ?? voice
}

/**
 * The voice ids are the provider's own, so the list comes from the configured
 * provider (via the member-readable status endpoint), not from a shared
 * constant.
 */
function VoicePicker({ id, voices, value, onChange, disabled, workspaceDefault }: {
  id: string
  voices: readonly TtsVoiceInfo[]
  /** A voice, or null for "follow the workspace default" (only when one is offered). */
  value: string | null
  onChange: (voice: string | null) => void
  disabled: boolean
  /** Offer following the workspace default, labelled with this voice. */
  workspaceDefault?: string
}) {
  // The list describes each voice; the row shows only the pick's name.
  const picked = value
    ? voiceLabel(voices, value)
    : workspaceDefault ? `Workspace Default (${voiceLabel(voices, workspaceDefault)})` : undefined
  return (
    <Select
      variant="row"
      value={value ?? WORKSPACE_DEFAULT}
      onValueChange={(v) => {
        if (v === WORKSPACE_DEFAULT) onChange(null)
        else if (voices.some((voice) => voice.id === v)) onChange(v)
      }}
      disabled={disabled}
    >
      <SelectTrigger id={id}>
        <SelectValue>{picked}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        {workspaceDefault && (
          <SelectItem value={WORKSPACE_DEFAULT}>Workspace Default ({voiceLabel(voices, workspaceDefault)})</SelectItem>
        )}
        {voices.map((v) => (
          <SelectItem key={v.id} value={v.id}>
            {v.label}
            <span className="text-muted-foreground ml-2">({v.description})</span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

/**
 * The reader's own voice and pace. Per user: stored in user settings, read
 * by the token endpoint, so everyone in a shared deployment hears their own
 * pick. In a shared deployment the picker also offers following the
 * workspace default, which is what everyone gets until they choose.
 *
 * Reads no deployment settings: that endpoint is admin-only, and this
 * section is a member's whole tab.
 */
function PersonalVoiceSection({ heading, offerWorkspaceDefault }: { heading: string; offerWorkspaceDefault: boolean }) {
  const { voices, defaultVoice: workspaceDefault } = useTtsVoices()
  const { data: userSettings, isLoading } = useUserSettings()
  const updateUserSettings = useUpdateUserSettings()
  const speed = resolveTtsSpeed(userSettings?.voice?.ttsSpeed)
  // A stored pick the current provider does not offer reads as no pick.
  const stored = userSettings?.voice?.ttsVoice
  const ownVoice = stored && voices.some((v) => v.id === stored) ? stored : null
  const speedOption = TTS_SPEEDS.find((s) => s.value === speed)
  const holdSound = resolveHoldSound(userSettings?.voice?.holdSound)
  const userMusic = resolveUserMusic(userSettings?.voice?.userMusic)

  return (
    <SettingsSection title={heading} data-testid="personal-voice-section">
      <SettingsCard>
        {voices.length > 0 && (
          <>
            <SettingRow
              name="Voice"
              help="Used when an agent's reply is read aloud. Only you hear your choice."
              htmlFor="tts-voice"
              right={
                <VoicePicker
                  id="tts-voice"
                  voices={voices}
                  value={offerWorkspaceDefault ? ownVoice : (ownVoice ?? workspaceDefault ?? null)}
                  disabled={isLoading}
                  workspaceDefault={offerWorkspaceDefault ? workspaceDefault : undefined}
                  onChange={(ttsVoice) => updateUserSettings.mutate({ voice: { ttsVoice } }, { onSuccess: () => readAloud.restart() })}
                />
              }
            />
            <SettingRow
              name="Speed"
              htmlFor="tts-speed"
              right={
                <Select
                  variant="row"
                  value={String(speed)}
                  onValueChange={(v) => updateUserSettings.mutate({ voice: { ttsSpeed: Number(v) } }, { onSuccess: () => readAloud.restart() })}
                  disabled={isLoading}
                >
                  <SelectTrigger id="tts-speed">
                    {/* A stored speed off the preset list still needs a readable trigger. */}
                    <SelectValue>{speedOption?.label ?? `${speed}×`}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {TTS_SPEEDS.map((s) => (
                      <SelectItem key={s.value} value={String(s.value)}>{s.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              }
            />
            <VoicePreviewRow />
          </>
        )}
        <SettingRow
          name="Hold sound in voice mode"
          help="A soft loop while the agent works, so silence never reads as a dropped call."
          htmlFor="voice-hold-sound"
          right={
            <Switch
              id="voice-hold-sound"
              checked={holdSound}
              disabled={isLoading}
              onCheckedChange={(holdSound) => updateUserSettings.mutate({ voice: { holdSound } })}
            />
          }
        />
        {userMusicSupported() && (
          <SettingRow
            name="Use my music as the hold sound"
            help="When Spotify, Music or a browser is already playing, voice mode pauses it while anyone speaks and, with the hold sound on, lets it play while the agent works."
            htmlFor="voice-user-music"
            right={
              <Switch
                id="voice-user-music"
                checked={userMusic}
                disabled={isLoading}
                onCheckedChange={(userMusic) => updateUserSettings.mutate({ voice: { userMusic } })}
              />
            }
          />
        )}
      </SettingsCard>
    </SettingsSection>
  )
}

/**
 * Admin, shared deployments only: what people hear until they pick their own
 * voice. Each connection has its own voices, so this sits in the section of
 * the connection that reads aloud and is saved on it. The status endpoint
 * already resolves the stored default against the provider's catalogue, so it
 * is read from there rather than re-derived from the raw setting.
 */
function DefaultVoiceField({ connection, disabled }: { connection: VoiceProvider; disabled: boolean }) {
  const { voices, defaultVoice } = useTtsVoices()
  const saveConnection = useSaveVoiceConnection()
  if (voices.length === 0) return null
  return (
    <div data-testid="default-voice-setting">
      <SettingField
        name="Default voice"
        help="What everyone hears until they pick their own voice."
        htmlFor="tts-default-voice"
        right={
          <VoicePicker
            id="tts-default-voice"
            voices={voices}
            value={defaultVoice ?? null}
            disabled={disabled || saveConnection.isPending}
            onChange={(ttsVoice) => {
              if (ttsVoice) saveConnection.mutate({ id: connection, save: { ttsVoice } }, { onSuccess: () => readAloud.restart() })
            }}
          />
        }
      />
      {saveConnection.error && <p className="mt-1 text-xs text-destructive" role="alert">{saveConnection.error.message}</p>}
    </div>
  )
}

const routes = {
  stt: { label: 'Speech-to-text', providers: STT_PROVIDERS, help: 'Dictation and transcription of audio messages.' },
  tts: { label: 'Text-to-speech', providers: TTS_PROVIDERS, help: 'Read agent replies aloud.' },
  conversation: { label: 'Voice mode', providers: LIVE_PROVIDERS, help: 'Talk in real time, or use the speech-to-text and text-to-speech providers selected above.' },
} satisfies Record<keyof VoiceRouting, { label: string; providers: readonly VoiceProvider[]; help: string }>

/** Why a provider cannot take a role now, by provider ('chained' for voice mode's composed engine). */
type UnavailableReasons = Partial<Record<VoiceProvider | 'chained', string>>

/**
 * Each role's unavailable providers, as the host reports its connections. A
 * provider the host does not list (Local where it cannot run) is unavailable.
 */
function unavailableByRole(connections: readonly VoiceConnectionView[]): Record<keyof VoiceRouting, UnavailableReasons> {
  const reasons = (role: keyof VoiceRouting): UnavailableReasons => Object.fromEntries(VOICE_PROVIDER_OPTIONS.flatMap(({ value }) => {
    const connection = connections.find(entry => entry.id === value)
    if (!connection) return [[value, 'Not available on this server']]
    const availability = connection.roles[role]
    return availability && !availability.ready ? [[value, availability.reason]] : []
  }))
  return { stt: reasons('stt'), tts: reasons('tts'), conversation: reasons('conversation') }
}

function ProviderRow({ role, routing, unavailable, disabled }: {
  role: keyof VoiceRouting
  routing: VoiceRouting
  unavailable: UnavailableReasons
  disabled: boolean
}) {
  const update = useUpdateSettings()
  const { label, providers, help } = routes[role]
  const value = routing[role]
  const options = VOICE_PROVIDER_OPTIONS.filter(p => providers.some(id => id === p.value))
  const selected = options.find(p => p.value === value)
  const id = `${role}-provider`
  const chained = value === 'chained'
  let status: ReactNode
  if (value && unavailable[value]) {
    status = unavailable[value]
  } else if (chained && !supportsMobileChainedCall(routing)) {
    status = 'Chained calls on iOS require Deepgram for both speech providers.'
  } else if (role === 'stt' && selected?.docsUrl) {
    status = <a href={selected.docsUrl} target="_blank" rel="noopener noreferrer" className="hover:underline">Supported languages ↗</a>
  }
  return (
    <SettingRow
      name={label}
      htmlFor={id}
      help={help}
      status={status}
      right={
        <Select
          variant="row"
          value={value ?? 'off'}
          disabled={disabled || update.isPending}
          onValueChange={(choice) => {
            const provider = options.find(p => p.value === choice)?.value
            const next = role === 'conversation' && choice === 'chained' ? 'chained' : provider
            if (choice !== 'off' && (!next || unavailable[next])) return
            const voice = { routing: { [role]: next ?? null } }
            if (role === 'tts') update.mutate({ voice }, { onSuccess: () => readAloud.resetConnection() })
            else update.mutate({ voice })
          }}
        >
          <SelectTrigger id={id}>
            <SelectValue>{chained ? 'Chained' : selected?.label ?? 'Off'}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="off">Off</SelectItem>
            {options.map(p => (
              <SelectItem key={p.value} value={p.value} disabled={!!unavailable[p.value]}>
                {p.label}
                <span className="text-muted-foreground ml-2">
                  {unavailable[p.value] ?? p.models[role]}
                </span>
              </SelectItem>
            ))}
            {role === 'conversation' && (
              <SelectItem value="chained" disabled={!!unavailable.chained}>
                Chained<span className="text-muted-foreground ml-2">{unavailable.chained ?? 'Use both speech providers'}</span>
              </SelectItem>
            )}
          </SelectContent>
        </Select>
      }
    />
  )
}

export function VoiceTab() {
  const { isAuthMode, isAdmin } = useUser()
  // Provider and key are deployment-wide, so admins only. The personal
  // section is everyone's — it is the whole tab for members. The settings
  // endpoint is admin-only too, so members must not even ask for it.
  const showAdminFeatures = !isAuthMode || isAdmin
  const { data: settings, isLoading } = useSettings({ enabled: showAdminFeatures })
  const { data: connectionsData } = useVoiceConnections({ enabled: showAdminFeatures })
  const ttsAvailable = useIsTtsConfigured()
  const conversationEngine = useVoiceConversationEngine()
  const conversationNotice = getConversationNotice(conversationEngine)
  const routing = voiceRouting(settings?.voice)
  // What each connection can take now is the host's answer; chained composes the two speech choices.
  const unavailableFor = unavailableByRole(connectionsData?.connections ?? [])
  if (!routing.stt || !routing.tts) unavailableFor.conversation.chained = 'Choose both speech providers to use this mode.'
  else if (unavailableFor.stt[routing.stt] || unavailableFor.tts[routing.tts]) unavailableFor.conversation.chained = 'Connect both speech providers to use this mode.'

  return (
    <div className="space-y-6">
      <MicrophoneSettings />

      {showAdminFeatures && (
        <SettingsSection title="Providers">
          <SettingsCard>
            {(['stt', 'tts', 'conversation'] as const).map(role => (
              // Until the host says what each connection can take, nothing is offered as ready.
              <ProviderRow key={role} role={role} routing={routing} unavailable={unavailableFor[role]} disabled={isLoading || !connectionsData} />
            ))}
          </SettingsCard>
        </SettingsSection>
      )}

      {showAdminFeatures && (
        <VoiceConnections
          connections={connectionsData?.connections}
          routing={routing}
          disabled={isLoading}
          ttsSettings={ttsAvailable && isAuthMode && routing.tts ? <DefaultVoiceField connection={routing.tts} disabled={isLoading} /> : undefined}
        />
      )}

      {(ttsAvailable || conversationEngine) && (
        <PersonalVoiceSection heading={isAuthMode ? 'Your voice' : 'Playback'} offerWorkspaceDefault={isAuthMode} />
      )}

      {conversationNotice && (
        <p className="px-1 text-[11px] text-muted-foreground">
          {conversationNotice}
        </p>
      )}
      {!ttsAvailable && !conversationEngine && !showAdminFeatures && (
        <p className="px-1 text-[11px] text-muted-foreground" data-testid="voice-unavailable-note">
          Text-to-speech isn&apos;t set up for this workspace yet. Ask an admin to configure a voice provider.
        </p>
      )}

      {showAdminFeatures && routing.stt && !unavailableFor.stt[routing.stt] && (
        <SettingsSection title="Test">
          <SettingsCard className="py-3 px-4">
            <VoiceTest />
          </SettingsCard>
        </SettingsSection>
      )}
    </div>
  )
}
