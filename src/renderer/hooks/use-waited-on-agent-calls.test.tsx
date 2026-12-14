// @vitest-environment jsdom
import { renderHook } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { createAssistantMessage, createToolCall, createUserMessage } from '@renderer/test/factories'
import { INVOKE_AGENT_TOOL } from '@shared/lib/services/x-agent/invoked-session-schema'
import { useWaitedOnAgentCalls } from './use-waited-on-agent-calls'

vi.mock('./use-agents', async importOriginal => ({
  ...await importOriginal<typeof import('./use-agents')>(),
  useAgents: () => ({ data: [{ slug: 'analyst', name: 'Analyst' }] }),
}))
vi.mock('@tanstack/react-query', async importOriginal => ({
  ...await importOriginal<typeof import('@tanstack/react-query')>(),
  useQueries: () => [{ data: { isActive: true } }],
}))

it.each([undefined, 'invoke'])('labels an existing wait from its invocation, even after a later turn (%s)', toolUseId => {
  const messages = [
    createUserMessage(),
    createAssistantMessage({ toolCalls: [createToolCall({
      id: 'invoke', name: INVOKE_AGENT_TOOL, input: { slug: 'analyst', prompt: 'Inspect' },
      result: toolUseId ? undefined : 'session_id: child\nstatus: running',
    })] }),
    createUserMessage(),
    createAssistantMessage({ toolCalls: [createToolCall({
      id: 'follow-up', name: INVOKE_AGENT_TOOL, input: { slug: 'analyst', session_id: 'child', prompt: 'Inspect again' }, result: undefined,
    })] }),
  ]
  const view = renderHook(() => useWaitedOnAgentCalls(messages, 'caller', [
    { agentSlug: 'analyst', sessionId: 'child', waitId: 'w1', openedAt: '2026-01-01T01:00:02Z', toolUseId },
  ]))
  expect(view.result.current).toMatchObject([
    { name: 'Analyst', prompt: 'Inspect', state: 'working', sessionId: 'child', wait: { id: 'w1', openedAt: '2026-01-01T01:00:02Z' } },
  ])
})
