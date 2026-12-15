// @vitest-environment jsdom
//
// Render counts of the browser drawer's activity log, with the real
// useMessageStream underneath, fed through a fake EventSource.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

class MockEventSource {
  static instances: MockEventSource[] = []
  static CONNECTING = 0
  static OPEN = 1
  static CLOSED = 2
  url: string
  readyState = MockEventSource.OPEN
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  onopen: (() => void) | null = null
  constructor(url: string) {
    this.url = url
    MockEventSource.instances.push(this)
  }
  close() {
    this.readyState = MockEventSource.CLOSED
  }
}

vi.mock('@renderer/lib/env', () => ({ getApiBaseUrl: () => '' }))

// --- Fake server -----------------------------------------------------------

// The chat already holds browser calls; the log must not show or read them.
const fetched: string[] = []
vi.mock('@renderer/lib/api', () => ({
  apiFetch: (url: string) => {
    fetched.push(url)
    const messages = [{ id: 'm-0', type: 'assistant', content: { text: '' }, toolCalls: [{ id: 'old', name: 'mcp__browser__click', input: {} }] }]
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ messages, nextCursor: null }) })
  },
}))

// --- Render probes ---------------------------------------------------------

// A row looks up its renderer once per render, so this says which rows rendered.
const rowRenders: string[] = []
vi.mock('@shared/lib/tools/renderers', () => ({
  getToolRenderer: (name: string) => {
    rowRenders.push(name)
    return { getSummary: (input: { marker?: string }) => input.marker ?? null }
  },
}))

// The log renders its ScrollArea every time it renders with anything to show.
let logRenders = 0
vi.mock('@renderer/components/ui/scroll-area', () => ({
  ScrollArea: ({ children, className }: any) => {
    logRenders++
    return <div className={className}>{children}</div>
  },
}))

const scrollIntoView = vi.fn()
Element.prototype.scrollIntoView = scrollIntoView

import { BrowserActivityLog } from './browser-activity-log'

// --- Helpers ---------------------------------------------------------------

const AGENT = 'agent-1'
let sessionCounter = 0
let sessionId = ''
let queryClient: QueryClient

function send(data: Record<string, unknown>) {
  const source = MockEventSource.instances.find((es) => es.url.includes(sessionId) && es.readyState === MockEventSource.OPEN)
  if (!source) throw new Error('no open stream for the session')
  act(() => source.onmessage?.({ data: JSON.stringify(data) }))
}

function resetProbes() {
  rowRenders.length = 0
  logRenders = 0
  scrollIntoView.mockClear()
}

const rowLabels = () => screen.queryAllByRole('listitem').map((row) => row.textContent)

/** The stream shows the nth call of the subagent's run under parentToolId, to the named tool. */
function sendSubagentCall(toolName: string, toolUses: number, parentToolId = 'task-1') {
  send({
    type: 'subagent_progress', parentToolId, agentId: 'sub-1', lastToolName: toolName,
    usage: { total_tokens: 100, tool_uses: toolUses, duration_ms: 10 },
  })
}

/** Mounts the log while a subagent is at work and has made two browser calls. */
async function mountWithSubagentCalls() {
  render(
    <QueryClientProvider client={queryClient}>
      <BrowserActivityLog sessionId={sessionId} agentSlug={AGENT} />
    </QueryClientProvider>,
  )
  send({ type: 'session_active' })
  send({ type: 'subagent_started', parentToolId: 'task-1', agentId: 'sub-1', subagentType: 'web-browser' })
  sendSubagentCall('mcp__browser__browser_open', 1)
  sendSubagentCall('mcp__browser__browser_click', 2)
  expect(rowLabels()).toEqual(['browser_open', 'browser_click'])
  resetProbes()
}

const originalEventSource = globalThis.EventSource
const originalFetch = globalThis.fetch

beforeEach(() => {
  sessionId = `session-${++sessionCounter}`
  fetched.length = 0
  MockEventSource.instances = []
  ;(globalThis as any).EventSource = MockEventSource
  globalThis.fetch = vi.fn().mockResolvedValue({ json: () => Promise.resolve({ active: false }) }) as any
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  resetProbes()
})

afterEach(() => {
  queryClient.clear()
  ;(globalThis as any).EventSource = originalEventSource
  globalThis.fetch = originalFetch
})

// --- Tests -----------------------------------------------------------------

describe('BrowserActivityLog renders', () => {
  it('does not render the log or any row for streamed tokens or other tools', async () => {
    await mountWithSubagentCalls()

    send({ type: 'stream_start' })
    for (let i = 0; i < 50; i++) {
      send({ type: 'stream_delta', text: `main ${i} ` })
      send({ type: 'subagent_stream_delta', parentToolId: 'task-1', agentId: 'sub-1', text: `sub ${i} ` })
    }
    sendSubagentCall('Read', 3)
    send({ type: 'tool_use_start', toolId: 'bash-1', toolName: 'Bash', partialInput: '' })
    send({ type: 'tool_use_streaming', toolId: 'bash-1', toolName: 'Bash', partialInput: '{"command":"ls"}' })
    send({ type: 'stream_end' })

    expect(logRenders).toBe(0)
    expect(rowRenders).toEqual([])
    expect(scrollIntoView).not.toHaveBeenCalled()
    expect(rowLabels()).toHaveLength(2)
  })

  it('renders only the streaming row per input delta, scrolls once, and keeps the row after the turn', async () => {
    await mountWithSubagentCalls()

    const frame = (partialInput: string) => ({ type: 'tool_use_streaming', toolId: 'live-1', toolName: 'mcp__browser__browser_navigate', partialInput })
    send({ ...frame(''), type: 'tool_use_start' })
    send(frame('{"marker":"li'))
    send(frame('{"marker":"live"}'))

    expect(rowRenders).toEqual(Array(3).fill('mcp__browser__browser_navigate'))
    expect(logRenders).toBe(3)
    expect(scrollIntoView).toHaveBeenCalledTimes(1)

    send({ type: 'session_idle' })
    expect(rowLabels()).toEqual(['browser_open', 'browser_click', 'browser_navigatelive'])
  })

  it('shows none of the chat\'s earlier browser calls and reads no transcript', async () => {
    await mountWithSubagentCalls()
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })

    expect(rowLabels()).not.toContain('click')
    expect(fetched.filter((url) => url.includes('/messages'))).toEqual([])
  })

  it('adds the calls of a subagent resumed by SendMessage after the earlier ones', async () => {
    await mountWithSubagentCalls()
    send({ type: 'subagent_completed', parentToolId: 'task-1', agentId: 'sub-1' })
    send({ type: 'session_idle' })

    // A later turn resumes the same agent under the SendMessage call, and its
    // run counts from 1 again (the sendmessage-resumed-subagent capture).
    send({ type: 'session_active' })
    send({ type: 'subagent_started', parentToolId: 'send-1', agentId: 'sub-1', subagentType: 'web-browser' })
    sendSubagentCall('mcp__browser__browser_snapshot', 1, 'send-1')
    sendSubagentCall('mcp__browser__browser_type', 2, 'send-1')

    expect(rowLabels()).toEqual(['browser_open', 'browser_click', 'browser_snapshot', 'browser_type'])
    expect(scrollIntoView).toHaveBeenCalledTimes(2)
  })
})
