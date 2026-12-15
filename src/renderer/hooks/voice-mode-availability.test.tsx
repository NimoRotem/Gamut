// @vitest-environment jsdom
import { renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
const state = vi.hoisted(() => ({ data: {} as Record<string, unknown> }))
vi.mock('@tanstack/react-query', () => ({ useQuery: () => ({ data: state.data }) }))
vi.mock('@renderer/context/analytics-context', () => ({ useAnalyticsTracking: () => ({ track: vi.fn() }) }))
import { useIsVoiceConfigured, useCanUseVoiceMode, useIsTtsConfigured, useVoiceConversationEngine } from './use-voice-input'

describe('conversation capability is independent of standalone read-aloud', () => {
  it.each([
    [true, true, 'chained'],
    [false, false, 'openai-live'],
    [true, true, null],
    [false, true, null],
  ])('reads availability from capabilities for STT %s TTS %s mode %s', (stt, tts, conversation) => {
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: vi.fn() } })
    // The flat fields beside it are the iOS and watch apps'; the renderer ignores them.
    state.data = { configured: true, supportsTts: false, capabilities: { stt, tts, conversation } }
    const { result, unmount } = renderHook(() => ({
      stt: useIsVoiceConfigured(), tts: useIsTtsConfigured(), available: useCanUseVoiceMode(), engine: useVoiceConversationEngine(),
    }))
    expect(result.current).toEqual({ stt, tts, available: !!conversation, engine: conversation })
    unmount()
  })

  it('treats a host too old to report capabilities as voice not set up', () => {
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: vi.fn() } })
    state.data = { configured: true, supportsTts: true, conversationEngine: 'chained' }
    const { result, unmount } = renderHook(() => ({
      stt: useIsVoiceConfigured(), tts: useIsTtsConfigured(), available: useCanUseVoiceMode(), engine: useVoiceConversationEngine(),
    }))
    expect(result.current).toEqual({ stt: false, tts: false, available: false, engine: null })
    unmount()
  })
})
