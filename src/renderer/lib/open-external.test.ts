// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openExternalUrl } from './open-external'

describe('openExternalUrl (web)', () => {
  let open: ReturnType<typeof vi.spyOn>
  let warn: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    delete (window as { electronAPI?: unknown }).electronAPI
    open = vi.spyOn(window, 'open').mockImplementation(() => null)
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    open.mockRestore()
    warn.mockRestore()
  })

  it.each([
    ['https://example.com/docs?a=1#x', 'https://example.com/docs?a=1#x'],
    ['http://localhost:3000/dashboard', 'http://localhost:3000/dashboard'],
    ['HTTPS://Example.com/', 'https://example.com/'],
    ['mailto:support@example.com', 'mailto:support@example.com'],
    ['sms:+15551234567', 'sms:+15551234567'],
    ['tel:+15551234567', 'tel:+15551234567'],
  ])('opens %s in a new tab', async (url, expected) => {
    await openExternalUrl(url)
    expect(open).toHaveBeenCalledWith(expected, '_blank', 'noopener,noreferrer')
  })

  it('resolves a same-origin relative path against the current page, as window.open would', async () => {
    await openExternalUrl('/settings/mobile')
    expect(open).toHaveBeenCalledWith(`${window.location.origin}/settings/mobile`, '_blank', 'noopener,noreferrer')
  })

  it.each([
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    ' javascript:alert(1)',
    '\tjavascript:alert(1)',
    'java\tscript:alert(1)',
    'java\nscript:alert(1)',
    '\u{0}javascript:alert(1)',
    '\u{1f}javascript:alert(1)',
    'javascript://example.com/%0Aalert(1)',
    'data:text/html,<script>alert(1)</script>',
    'DATA:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
    'file:///etc/passwd',
    'vbscript:msgbox(1)',
    'blob:https://example.com/uuid',
    'ftp://example.com/file',
    'myapp://do-something',
    'x-apple.systempreferences:com.apple.preference.security',
    'http://[invalid',
  ])('refuses %j', async (url) => {
    await openExternalUrl(url)
    expect(open).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalled()
  })

  it('leaves the Electron path to the main process, which applies its own allowlist', async () => {
    const openExternal = vi.fn().mockResolvedValue(undefined)
    ;(window as { electronAPI?: unknown }).electronAPI = { openExternal }
    try {
      await openExternalUrl('x-apple.systempreferences:com.apple.preference.security')
      expect(openExternal).toHaveBeenCalledWith('x-apple.systempreferences:com.apple.preference.security')
      expect(open).not.toHaveBeenCalled()
    } finally {
      delete (window as { electronAPI?: unknown }).electronAPI
    }
  })
})
