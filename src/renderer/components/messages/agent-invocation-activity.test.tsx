// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { applySessionActivityStatus } from '@renderer/lib/agent-cache'
import { apiJson } from '@renderer/lib/api'
import { createAssistantMessage, createToolCall, createUserMessage } from '@renderer/test/factories'
import { INVOKE_AGENT_TOOL } from '@shared/lib/services/x-agent/invoked-session-schema'
import { AgentActivityIndicator } from './agent-activity-indicator'
import { ToolCallItem } from './tool-call-item'

vi.mock('@renderer/lib/api', async original => ({
  ...await original<typeof import('@renderer/lib/api')>(), apiJson: vi.fn(),
}))
vi.mock('@renderer/hooks/use-message-stream', () => ({
  useMessageStream: () => ({ isActive: true }), isSessionStreamOpen: () => true,
}))
vi.mock('@renderer/hooks/use-session-subagents', () => ({ useSessionSubagents: () => ({}) }))
vi.mock('@renderer/hooks/use-settings', () => ({ useSettings: () => ({}) }))

it.each(['new call', 'follow-up', 'older host'])('keeps an invocation out of the working list until approval (%s)', async scenario => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  const caller = { slug: 'caller', name: 'Caller' }
  const prompt = 'Please reply with just: ping'
  const call = createToolCall({
    id: 'invoke', name: INVOKE_AGENT_TOOL, result: undefined,
    input: { slug: 'helper', prompt, session_id: scenario === 'follow-up' ? 'existing' : undefined },
  })
  const requests = ['pending-user-requests', caller.slug, 'parent']
  const review = {
    kind: 'x_agent_review', id: 'review', blocking: true, autoApproved: false,
    scope: { agentSlug: caller.slug, sessionId: 'parent' },
    payload: { xAgent: { operation: 'invoke', targetAgentSlug: 'helper', preview: prompt,
      toolUseId: scenario === 'older host' ? undefined : call.id } },
  }
  client.setQueryData(['agents'], [caller, { slug: 'helper', name: 'Invoke Helper' }])
  client.setQueryData(['agents', caller.slug], caller)
  client.setQueryData(['session', 'parent', caller.slug], { waitingOn: [] })
  client.setQueryData(['invoked-sessions', 'parent', caller.slug, false], [])
  client.setQueryData(['messages', 'parent', caller.slug], {
    messages: [createUserMessage(), createAssistantMessage({ toolCalls: [call] })], nextCursor: null,
  })
  client.setQueryData(requests, [review])
  render(
    <QueryClientProvider client={client}>
      <ToolCallItem toolCall={call} agentSlug="caller" sessionId="parent" isSessionActive />
      <AgentActivityIndicator agentSlug="caller" sessionId="parent" />
    </QueryClientProvider>,
  )

  const header = within(screen.getByTestId('invoke-agent-row'))
  expect(screen.getByText('Waiting for input...')).toBeVisible()
  expect(screen.queryByTestId('agent-call-activity-row')).toBeNull()
  expect(header.getByLabelText('Waiting for input')).toBeVisible()

  // Another call to the same agent can still be awaiting approval after ours is allowed.
  const other = { ...review, id: 'other', payload: { xAgent: { ...review.payload.xAgent, toolUseId: 'other' } } }
  act(() => { client.setQueryData(requests, scenario === 'older host' ? [] : [other]) })
  const row = await screen.findByTestId('agent-call-activity-row')
  expect(within(row).getByLabelText('Working')).toBeVisible()
  expect(header.getByLabelText('Working')).toBeVisible()
})

it.each(['receipt', 'tool result'])('keeps a follow-up working through delivery by %s and checks it off only after its wait closes', async delivery => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  const caller = { slug: 'caller', name: 'Caller' }
  const child = { agentSlug: 'analyst', sessionId: 'existing' }
  const parentKey = ['session', 'parent', caller.slug]
  const receiptsKey = ['invoked-sessions', 'parent', caller.slug, false]
  const call = createToolCall({
    id: 'follow-up', name: INVOKE_AGENT_TOOL,
    input: { slug: 'analyst', session_id: 'existing', prompt: 'Check again' }, result: undefined,
  })
  const receipt = { ...child, prompt: 'Check again', calledAt: '2025-01-01T00:00:02Z' }
  const live = Promise.withResolvers<{ isActive: boolean }>()
  vi.mocked(apiJson).mockReset().mockReturnValue(live.promise)
  client.setQueryData(['agents'], [caller, { slug: child.agentSlug, name: 'Analyst' }])
  client.setQueryData(['agents', caller.slug], caller)
  client.setQueryData(['pending-user-requests', caller.slug, 'parent'], [])
  client.setQueryData(parentKey, { waitingOn: [] })
  client.setQueryData(['session', child.sessionId, child.agentSlug], { isActive: false })
  client.setQueryData(receiptsKey, [{ ...receipt, toolUseId: 'earlier' }])

  const thread = (toolCall: typeof call) => (
    <QueryClientProvider client={client}>
      <ToolCallItem toolCall={toolCall} agentSlug="caller" sessionId="parent" isSessionActive />
      <AgentActivityIndicator agentSlug="caller" sessionId="parent" />
    </QueryClientProvider>
  )
  const transcript = (toolCall: typeof call) => client.setQueryData(['messages', 'parent', 'caller'], {
    messages: [createUserMessage(), createAssistantMessage({ toolCalls: [toolCall] })], nextCursor: null,
  })
  transcript(call)
  const view = render(thread(call))
  const row = () => screen.getByTestId('agent-call-activity-row')
  const header = screen.getByTestId('invoke-agent-row')
  // The target still reports the previous turn. No new delivery or wait yet.
  expect(row()).not.toHaveTextContent('✓')
  expect(within(row()).getByLabelText('Working')).toBeVisible()
  expect(within(header).getByLabelText('Working')).toBeVisible()
  expect(apiJson).not.toHaveBeenCalled()

  // Parallel tools can delay the transcript result. Either signal can arrive
  // first, before session_active and while the cache still says idle.
  if (delivery === 'receipt') {
    act(() => { client.setQueryData(receiptsKey, [{ ...receipt, toolUseId: call.id }]) })
  } else {
    const delivered = { ...call, result: 'session_id: existing\nstatus: running' }
    act(() => { transcript(delivered) })
    view.rerender(thread(delivered))
  }
  await waitFor(() => expect(apiJson).toHaveBeenCalledWith('/api/agents/analyst/sessions/existing'))
  expect(row()).not.toHaveTextContent('✓')
  expect(within(header).getByLabelText('Working')).toBeVisible()

  await act(async () => { live.resolve({ isActive: true }) })
  act(() => {
    client.setQueryData(parentKey, { waitingOn: [{ ...child, waitId: 'w', openedAt: receipt.calledAt }] })
  })
  await screen.findByRole('button', { name: 'Stop waiting for Analyst' })
  expect(within(row()).getByLabelText('Working')).toBeVisible()

  act(() => { applySessionActivityStatus(client, child.agentSlug, child.sessionId, { isActive: false }) })
  await waitFor(() => expect(within(row()).getByLabelText('Paused')).toBeVisible())
  expect(row()).not.toHaveTextContent('✓')
  expect(within(header).getByLabelText('Idle')).toBeVisible()

  act(() => { client.setQueryData(parentKey, { waitingOn: [] }) })
  await waitFor(() => expect(row()).toHaveTextContent('✓'))
})
