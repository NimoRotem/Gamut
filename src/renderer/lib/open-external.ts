import { parseSafeExternalUrl } from '@shared/lib/safe-external-url'

/** Open a URL in the system browser (Electron) or a new tab (web). */
export async function openExternalUrl(url: string): Promise<void> {
  if (window.electronAPI?.openExternal) {
    // The main process checks the scheme (safeOpenExternalFromApp), and also
    // allows app-only deep links such as x-apple.systempreferences:.
    await window.electronAPI.openExternal(url)
    return
  }
  // Web: window.open runs javascript:/data: URLs in this origin, so only the
  // schemes main allows from untrusted content get through. A relative path
  // resolves against the current page, as window.open itself would resolve it.
  const safe = parseSafeExternalUrl(url, window.location.href)
  if (!safe) {
    console.warn(`openExternalUrl: refusing to open disallowed URL: ${url}`)
    return
  }
  window.open(safe.href, '_blank', 'noopener,noreferrer')
}
