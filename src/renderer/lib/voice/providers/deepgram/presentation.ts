import type { VoiceProviderOption } from '../../contracts/presentation'

export const deepgramOption: VoiceProviderOption = {
  value: 'deepgram', label: 'Deepgram',
  models: { stt: 'Nova 3', tts: 'Aura 2' },
  docsUrl: 'https://developers.deepgram.com/docs/models-languages-overview',
  note: 'Lowest latency (~200ms). 47 languages supported.',
  keyEntry: { placeholder: 'Enter your Deepgram API key', dashboardUrl: 'https://console.deepgram.com/', dashboardLabel: 'Deepgram Console' },
}
