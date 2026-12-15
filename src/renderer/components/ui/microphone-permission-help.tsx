import { useState } from 'react'
import { canOpenMicrophoneSettings } from '@renderer/lib/capabilities'
import { clientFacts } from '@renderer/lib/facts'
import type { MicrophonePermissionIssue } from '@renderer/lib/voice/shared/microphone-permission'

function permissionInstructions(): string {
  const client = clientFacts()
  switch (client.os) {
    case 'darwin':
      return 'Allow Gamut in System Settings → Privacy & Security → Microphone, then quit and reopen Gamut.'
    case 'win32':
      return 'In Windows Microphone privacy settings, turn on Microphone access and Let apps access your microphone. Enable Gamut if listed, or turn on Let desktop apps access your microphone.'
    default:
      return client.shell === 'browser'
        ? 'Allow microphone access for this site in your browser settings and check your browser’s microphone access in system settings.'
        : 'Allow microphone access in your system settings, then try again.'
  }
}

export function MicrophonePermissionHelp({ issue }: { issue: MicrophonePermissionIssue }) {
  const [openFailed, setOpenFailed] = useState(false)
  const openSettings = async () => {
    setOpenFailed(false)
    try {
      await window.electronAPI?.openMicrophoneSettings()
    } catch {
      setOpenFailed(true)
    }
  }

  return (
    <div className="space-y-1">
      <p>
        {issue.restricted
          ? 'Microphone access is restricted by your system. If this device is managed, ask your administrator to allow access.'
          : `Microphone access was denied. ${permissionInstructions()}`}
      </p>
      {canOpenMicrophoneSettings() && (
        <button
          type="button"
          className="font-medium underline underline-offset-2"
          onClick={() => { void openSettings() }}
        >
          Open microphone settings
        </button>
      )}
      {openFailed && <p role="status">Couldn’t open settings. Search your system settings for Microphone.</p>}
    </div>
  )
}
