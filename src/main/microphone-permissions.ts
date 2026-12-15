import { shell, systemPreferences } from 'electron'

export function getBlockedMicrophonePermission(): 'denied' | 'restricted' | null {
  if (process.platform !== 'darwin' && process.platform !== 'win32') return null
  const status = systemPreferences.getMediaAccessStatus('microphone')
  return status === 'denied' || status === 'restricted' ? status : null
}

export async function openMicrophoneSettings(): Promise<void> {
  switch (process.platform) {
    case 'darwin':
      return shell.openExternal('x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_Microphone')
    case 'win32':
      return shell.openExternal('ms-settings:privacy-microphone')
  }
}
