import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getBlockedMicrophonePermission, openMicrophoneSettings } from './microphone-permissions'

const { getMediaAccessStatus, openExternal } = vi.hoisted(() => ({
  getMediaAccessStatus: vi.fn(),
  openExternal: vi.fn(async () => {}),
}))

vi.mock('electron', () => ({
  shell: { openExternal },
  systemPreferences: { getMediaAccessStatus },
}))

const originalPlatform = process.platform

describe('desktop microphone permissions', () => {
  beforeEach(() => vi.clearAllMocks())
  afterEach(() => Object.defineProperty(process, 'platform', { value: originalPlatform }))

  it.each([
    ['darwin', 'x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_Microphone'],
    ['win32', 'ms-settings:privacy-microphone'],
  ])('opens the microphone privacy pane on %s', async (platform, url) => {
    Object.defineProperty(process, 'platform', { value: platform })

    await openMicrophoneSettings()

    expect(openExternal).toHaveBeenCalledWith(url)
  })

  it.each([
    ['denied', 'denied'],
    ['restricted', 'restricted'],
    ['not-determined', null],
    ['granted', null],
    ['unknown', null],
  ])('only reports a known block when the system returns %s', (status, blocked) => {
    Object.defineProperty(process, 'platform', { value: 'darwin' })
    getMediaAccessStatus.mockReturnValue(status)

    expect(getBlockedMicrophonePermission()).toBe(blocked)
    expect(getMediaAccessStatus).toHaveBeenCalledWith('microphone')
  })

  it('skips native microphone settings on Linux', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux' })

    expect(getBlockedMicrophonePermission()).toBeNull()
    await openMicrophoneSettings()

    expect(getMediaAccessStatus).not.toHaveBeenCalled()
    expect(openExternal).not.toHaveBeenCalled()
  })
})
