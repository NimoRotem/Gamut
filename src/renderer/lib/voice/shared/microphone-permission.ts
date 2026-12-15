export interface MicrophonePermissionIssue {
  kind: 'microphone-permission'
  restricted?: boolean
}

export const microphonePermissionDenied: MicrophonePermissionIssue = { kind: 'microphone-permission' }

export function isMicrophonePermissionRefusal(error: unknown): boolean {
  return error instanceof DOMException
    && (error.name === 'NotAllowedError' || error.name === 'PermissionDeniedError' || error.name === 'SecurityError')
}

/** Check without prompting. Unknown or unsupported checks leave the decision to getUserMedia. */
export async function checkMicrophonePermission(): Promise<MicrophonePermissionIssue | null> {
  try {
    if (window.electronAPI) {
      const status = await window.electronAPI.getBlockedMicrophonePermission?.()
      if (status === 'restricted') return { kind: 'microphone-permission', restricted: true }
      return status === 'denied' ? microphonePermissionDenied : null
    }
    const status = await navigator.permissions?.query({ name: 'microphone' as PermissionName })
    return status?.state === 'denied' ? microphonePermissionDenied : null
  } catch {
    return null
  }
}
