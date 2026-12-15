import type { VoiceProviderOption } from '../../contracts/presentation'

export const openaiOption: VoiceProviderOption = {
  value: 'openai', label: 'OpenAI',
  models: { stt: 'GPT-4o Mini Transcribe', tts: 'GPT-4o Mini TTS', conversation: 'GPT-Live' },
  docsUrl: 'https://platform.openai.com/docs/guides/speech-to-text#supported-languages',
  note: 'Dictation and read-aloud use your OpenAI API key. Conversation voice uses GPT-Live and the app’s configured summarizer.',
  keyEntry: { placeholder: 'sk-...', dashboardUrl: 'https://platform.openai.com/api-keys', dashboardLabel: 'OpenAI Dashboard' },
}
export const openaiConversationNotice = 'Conversation voice uses OpenAI Live with the Marin voice. Playback preferences only affect read-aloud.'
