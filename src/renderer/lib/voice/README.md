# Renderer voice

React hooks connect the UI and agent session to this package. Vendor protocols stay in `providers/`; everything else consumes the contracts below. The layering is a convention kept by review, not by tooling.

| Directory | Responsibility | May import |
| --- | --- | --- |
| `contracts/` | STT, TTS and agent-conversation interfaces; settings metadata types | nothing in this package |
| `shared/` | Leaf utilities: microphone capture, PCM conversion, WebSocket STT lifecycle, HTTP TTS, and `speech/` (playback, segmentation, highlighting data, hold sound, browser audio workarounds) | `contracts/` |
| `providers/openai/`, `providers/deepgram/`, `providers/local/` | Provider protocols: transcription, TTS, Live session/media and mapping, errors, settings metadata. `local/` is the app's own dictation socket ([docs/local-voice.md](../../../../docs/local-voice.md)) | `contracts/`, `shared/`, `services/` |
| `registry/` | Select implementations by provider or engine and expose settings metadata; the only place that imports provider code | everything |
| `services/` | App-wide services that compose providers through the registry: the read-aloud singleton and the microphone listener | `contracts/`, `shared/`, `registry/` |
| `conversation/` | In-session voice: the coordinator that owns the agent loop, and the provider-independent chained engine (listener + read-aloud) | `contracts/`, `services/` |
| `orb/` | The dot-orb renderer behind the voice-mode mic: lattice, projection, the designed states and their motion, level helpers. Plain maths on a 2D context; `components/messages/voice-orb.tsx` owns the canvas and the clock | nothing in this package |

A **conversation** (`contracts/conversation.ts`) is voice inside an agent session: the coordinator drives the agent, and an engine handles speech turn-taking. The `VoiceAgent*` names in that contract (`VoiceAgentCoordinator`, `VoiceAgentState`) refer to the session's agent, not a separate spoken assistant.

## Registry entrypoints

The host resolves `voice.routing` into independent dictation, read-aloud and conversation choices. A provider id names one connection. Chained mode uses the selected STT and TTS connections, while a Live call uses its own connection. The renderer reads `capabilities` from `/api/voice/configured`. The flat `configured`, `conversationEngine` and `supportsTts` beside it are for the shipped iOS and watch apps alone, computed in one place (`src/shared/lib/voice/mobile-compat.ts`) that also keeps them off calls they cannot make (a chained call needs Deepgram for both sockets); it goes once those apps read `capabilities`. Voice settings are stored only in the routed shape: data migration 13 moved the single-provider settings that came before.

There is one entrypoint per capability (`stt`, `tts`, `conversation`, `catalog`) rather than one per provider, so a consumer that only needs dictation or read-aloud never loads the Live session code. Each entrypoint is a `Record` over the provider or engine union checked with `satisfies`, so adding a member to the union without an implementation is a type error. TTS is selected by the connection transport the host reports; the websocket branch is the Deepgram speak protocol today. `catalog.ts` owns the platform option because which vendor backs it is the host's decision.

## Conversation contract

`VoiceConversationAdapter` consumes agent events and emits commands, snapshots and errors. The coordinator owns the agent loop; adapters own speech turn-taking and protocol mapping, and hand the coordinator a `turnPolicy` for their timing and leniency. UI controls use capabilities and snapshots rather than provider-specific branches. `ChainedConversationAdapter` composes the listener and reader services; it is not itself a Deepgram protocol implementation.

The OpenAI conversation implementation is split into a contract adapter (`conversation.ts`), media/session lifecycle (`live-session.ts`) and protocol/mapping logic (`live-bridge.ts`). These layers are private to the provider directory.

## Audio and React

`services/read-aloud.ts` owns the app-wide reader, streaming playback, credentials and exclusive audio ownership (`suspend()` returns a release function). Live holds that ownership while connecting, running or paused. `hooks/use-read-aloud.ts` contains only React subscriptions and highlighting effects. Nothing under `lib/voice/` imports React or a hook.

Safari's output handling belongs to the shared speech player because it applies to every source of PCM audio. HTTP synthesis also stays shared: vendor credentials and synthesis details are handled by the host API.

## Dictation starts on the click

`useVoiceInput` opens the microphone in the same tick as the click or the shortcut. `/api/voice/configured` names the dictation provider and protocol ahead of time, so the adapter is created and capture runs into it at once. The token round-trip and the socket handshake catch up, and the adapter's pre-open buffer holds what was said meanwhile. A stop that beats the token waits for it, so a short utterance is not dropped. A host too old to name the protocol gets its capture only once the token is in.

The mic shows "connecting" until the microphone is heard, then "recording": the capture's `signal` settles on the first chunk above digital silence. An open track is not yet a listening one. Safari's echo cancellation is Apple's voice-processing unit, which reconfigures the microphone and the speakers on every open, so the track gives exact zeros for about two seconds. Words spoken then are never captured, so the mic does not say it is listening. In Chrome and the desktop app the microphone is heard a few hundred milliseconds after the click. A permission prompt holds "connecting" too. A microphone that stays silent (a muted input) is shown recording after `SIGNAL_WAIT_MAX_MS`.

The shortcut is Control+M on every platform (`lib/dictation-shortcut.ts` says why, and which mic it means when several are mounted). While dictating, the same shortcut stops and keeps the text, and Enter stops and sends on a surface that passes `onSend` to `VoiceInputButton`; the button shows both as a hint.

## Connections in settings

Settings → Voice treats each provider as a connection, as Model Providers does for LLM connections. `GET /api/voice/connections` (admin) lists every connection with the roles it can take and, for each, whether it can take it now or what it needs (`VoiceAvailability`), plus where its key comes from. `PUT /api/voice/connections/:id` is the one save: the provider's own `connectionSaveSchema` says which fields it takes (a key, its default voice), and `prepareConnectionSave` checks them before the settings write, trying a new key with the vendor. A refused save stores nothing. The contract types are in `src/shared/lib/voice/connection-types.ts`; the routes only carry `src/shared/lib/voice/connections.ts`.

The renderer branches on what the host reports, never on provider names: a connection with a `credential` gets the key field, one whose presentation names `managedIn` gets a button to where it is set up, and the selectors disable a provider for a role from its `roles` availability. There is no separate validation endpoint: a key is checked only as part of its connection's save.

## Extending a provider

List the provider only for the capabilities it implements in `src/shared/lib/voice/provider-types.ts`. The host registry type-checks those contracts. Give it what settings need: `availability` per role if it is not simply "has a key", a narrower `connectionSaveSchema` if it takes fewer fields, and its own checks in `prepareConnectionSave` for any field it adds. Add the corresponding renderer adapters and settings metadata in `catalog.ts` (`keyEntry` for where its key comes from), and keep protocol tests beside their implementation.

Tests sit beside what they exercise: the shared WebSocket STT lifecycle cases live in `shared/`, run against both vendor adapters; registry tests cover selection only; Live and TTS protocol tests live beside their implementations.

## Independent voice transcripts

Adapters declare `capabilities.transcript` as `agent-session` or `separate`. Chained STT/TTS uses `agent-session`: its speech is already the agent's conversation. An adapter with its own conversation declares `separate` and emits `onSpeech` for incoming speech and audible replies, including exchanges it never delegates to the agent. Transcript persistence does not select by engine or provider name.

`useConversationMode` owns one `VoiceTranscriptRelay` per explicit activation. The host allocates `/workspace/sessions/<sessionId>/transcript-N.md` using immutable, exclusively created allocation records, so retries, reconnects, concurrent hosts, and host restarts cannot reuse another activation's index. Leaving and entering voice again allocates the next file. Speech batches are appended before acknowledgement, and pending speech is flushed before a delegated request reaches the agent. Batches whose response was lost can appear twice; page teardown can still interrupt delivery of an unsent backlog.

The app's entry notice includes the path for a separate conversation. A session created from Home already has its initial entry notice before the voice engine exists, so startup adds the transcript location without a second entry boundary. Meetings use the same recording and transcript-only notice, then add active-speaker names on the host and meeting-specific reading guidance. Their speaking/listening policy stays in the meeting prompt. Chained adapters retain the original notice and allocate no file.
