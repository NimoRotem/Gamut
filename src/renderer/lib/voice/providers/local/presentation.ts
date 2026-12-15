import type { VoiceProviderOption } from '../../contracts/presentation'

export const localOption: VoiceProviderOption = {
  value: 'local', label: 'Local',
  models: { stt: 'Nemotron', tts: 'Pocket TTS' },
  note: 'Open speech models on the computer running Gamut. Nothing leaves it, and no key is needed.',
}
