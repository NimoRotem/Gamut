# Local voice

The **Local** voice provider runs open speech models on the machine that serves the API, with nothing sent to a vendor and no API key. It can be the speech-to-text provider (dictation, transcription of WAV attachments), the text-to-speech provider (read-aloud), or both, and voice mode's chained engine composes whichever two are selected. Nothing is bundled: an admin downloads models in Settings → Voice.

Code: `src/shared/lib/voice/local/`, plus the dictation socket (`src/main/local-voice-socket.ts`), the worker launcher for Electron (`src/main/voice-worker-launcher.ts`), its model store (`local/models.ts`, served by the generic voice connection routes) and the renderer's adapter (`src/renderer/lib/voice/providers/local/`). Settings show it through the shared connection UI (`voice-connections.tsx`, `voice-connection-models.tsx`): nothing in settings is Local's own.

## How it fits the voice seams

| Seam | Local's part |
| --- | --- |
| Provider registry (`voice/index.ts`) | `local` → `LocalVoiceProvider`, in `STT_PROVIDERS` and `TTS_PROVIDERS` (not a Live provider). It has no key, so `BaseVoiceProvider`'s key fields are optional. |
| Readiness | `availability(role, settings)` from the connection contract ([the voice README](../src/renderer/lib/voice/README.md#connections-in-settings)): Local is ready for speech-to-text once a speech-to-text model is downloaded, and for text-to-speech once a speech model is; otherwise it says "Download a model". `/api/voice/configured`, chat transcription and the personal-voice check ask it per role. |
| Dictation | Protocol `local`. `/api/voice/token` mints a one-time, one-minute token (AppState) that names the dictation model; the renderer's `LocalSttAdapter` opens `/api/voice/local/stt?token=…` and streams 16 kHz int16 PCM; the socket answers with the same events the vendors' adapters produce. Under `/api`, so the cloud stream proxy forwards it for a remote workspace. |
| Read-aloud | `getTtsSynthesis()`: the HTTP transport (`POST /api/voice/tts`, 24 kHz PCM streamed as it is generated). A voice id names its model (`pocket-tts:bria`), so picking a voice picks the model. |
| Voice mode | Nothing of its own: the chained engine uses Local for whichever role it is selected for. |
| Chat voice notes | `transcribe()`: WAV only. Any other format reads as no transcript, so the chat keeps the attachment, as with a provider that cannot transcribe files. |
| Which model dictates | `voice.connections.local.sttModel`, a field of Local's connection save (`PUT /api/voice/connections/local` with `sttModel`), which refuses a model that is not a downloaded speech-to-text model. Until one is picked, the first downloaded one in catalog order. |
| Models | Local implements the contract's optional `models` capability (`VoiceModelStore`): its connection view carries the catalog, what is downloaded, downloads under way and a runtime line, and `POST`/`DELETE /api/voice/connections/local/models/:model[/download]` download, cancel and delete. A download publishes `voice_connections_changed` on the live feed at each progress write (at most every 500 ms), so an open settings page refetches instead of polling; an install or delete adds `capabilities`, and every client refreshes what voice can do. |
| Capability | Server capability `canRunVoiceModels`: every desktop build, the Mac App Store build included (the models are data in its container and the native library ships signed in the bundle), and web deployments; not Cloudflare. Where it is off, `isOffered()` keeps Local out of the connection listing, and the selectors show it as not available on this server. |
| Clients older than `capabilities` | Shipped iOS and watch builds know only the vendors' protocols, so `/api/voice/configured` leaves a Local speech-to-text provider out of the legacy `configured` flag, and the flat `sttProvider` projection names only legacy providers. |

## The worker

The models run in `voice-worker.ts`, a process of its own, never the main process: sherpa-onnx decodes synchronously. The desktop app starts it as an Electron utility process (the launcher is installed by `src/main/index.ts`); the web server forks it with `serialization: 'advanced'`. Shared code never imports Electron. `worker-host.ts` is the host's end: it starts the worker on first use, fails every request in flight if it exits, and starts a new one on the next request.

- **Two threads per model** (`GAMUT_VOICE_THREADS` to change), and models unused for 10 minutes are unloaded, on the worker's own timer: it is a process apart, with no task manager. Deleting a model unloads only that one; sessions already using it finish, since a loaded model is in memory.
- **`--expose-gc`**: sherpa frees a stream only from a GC finalizer, so the worker collects after each session; without it memory grows about 7 MB per utterance.
- **Live dictation comes first.** A whole-file transcription is fed a second at a time and yields between steps.
- **Speech synthesis runs one request at a time**, cancellable between chunks, resampled to 24 kHz.
- **The worker unpacks downloaded archives** too: bzip2 in JavaScript is CPU work the host should not do.

Things that are easy to get wrong:

- **Electron refuses N-API external buffers** (V8's memory cage). sherpa's `readWave` and TTS output use them unless told not to: pass `enableExternalBuffer: false` (and `readWave(file, false)`). Plain Node accepts them, so only Electron fails, with an empty read-aloud response.
- **Node's IPC hands bytes over at odd offsets** in pooled buffers; copy before viewing them as `Int16Array`.
- **The streaming encoder mangles a first word** that starts on the very first frame ("Hello there" heard as "There"). Every new stream is primed with 0.3 s of silence, and 0.8 s is fed after the last audio so the final chunk decodes.
- **ONNX Runtime refuses external weights outside the model folder**, symlinks included.
- **The native library is one npm package per platform** (`sherpa-onnx-win-arm64`, …), and npm installs only the build machine's. The Windows installer packages x64 and arm64 on one x64 runner, so electron-builder's `beforePack` re-installs each target's platform packages and `afterPack` fails the build if the packaged app holds the wrong ones (`scripts/electron-builder/platform-packages.cjs`, for every such dependency, not only sherpa). Without it the arm64 app shipped the x64 addon, the worker exited on load, and even a download failed ("the voice engine stopped unexpectedly"), since the worker unpacks archives.

## Downloads

`model-download.ts` follows the Ollama pull: a `Task` on `taskManager()` (registered by `LocalVoiceService`), progress in a strong AppState namespace, cancel. The archive streams to `<dataDir>/voice-models/.downloads/`, hashed as it goes, with a size cap and a two-minute stall timeout, and is refused unless it matches the catalog's SHA-256. The worker unpacks it (plain files and folders only), and the `installed.json` marker is written last, so an interrupted install counts as absent. Models live in `<dataDir>/voice-models/<id>/`.

The catalog (`catalog.ts`) pins each archive (sherpa-onnx's GitHub releases), its size and licence: Nemotron Speech (English) and Nemotron 3.5 (about 40 languages) for speech-to-text; Pocket TTS and Supertonic 3 for speech. Supertonic speaks 31 languages, but a reply reaches it with no language, so it reads English.

## GPU (Linux x64 with an NVIDIA driver)

The npm package runs on the CPU everywhere. On Linux x64, speech-to-text can use an NVIDIA GPU, when an operator installs what it needs; nothing downloads it yet.

- **The int8 models in the catalog are slower on CUDA than on the CPU**: their quantized ops have no CUDA kernels. The GPU pays only with an fp16 encoder (depthwise convolutions rewritten as 2-D), which decodes a 560 ms chunk in about 10 ms against about 60 ms on two CPU threads.
- **Speech synthesis is slower on the GPU** (step by step, batch size 1), so it always runs on the CPU.
- **A missing or partial cuDNN can abort the process or hang a call for good.**

So the GPU is used only when all of these hold: the driver is loaded (`/proc/driver/nvidia/version`); sherpa-onnx's CUDA build of the same version, with its libraries, is in `<dataDir>/voice-runtime/cuda/` (its `sherpa-onnx.node` beside them); a downloaded speech-to-text model's folder has `encoder.gpu.onnx`; and a throwaway probe process loads that model on CUDA, decodes three seconds within 90 s, and takes at most 30 ms per chunk. The probe runs beside a CPU worker, so nobody waits on it; once it passes, the next request that finds the worker idle replaces it with a GPU one. `GAMUT_VOICE_GPU=0` turns this off.

## Limits

- Compressed voice notes are not transcribed (no decoder ships with the app).
- Models download from sherpa-onnx's GitHub releases; an air-gapped install has no other source yet.
- The runtime line in Settings shows the worker as it was when the list was last loaded.
