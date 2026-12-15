// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'

interface StreamedTool {
  id: string
  name: string
  partialInput: string
}

interface StreamedSubagent {
  parentToolId: string
  agentId: string | null
  streamingToolUse: null
  lastToolName: string | null
  usage: { total_tokens: number; tool_uses: number; duration_ms: number } | null
}

// What the session stream holds now. A test replaces a field and re-renders,
// the way a stream event reaches the log.
const mockStream: { streamingToolUses: StreamedTool[]; activeSubagents: StreamedSubagent[] } = {
  streamingToolUses: [],
  activeSubagents: [],
}

vi.mock('@renderer/hooks/use-message-stream', () => ({
  useMessageStream: () => ({ ...mockStream }),
}))

const mockApiFetch = vi.fn()
vi.mock('@renderer/lib/api', () => ({
  apiFetch: (...args: unknown[]) => mockApiFetch(...args),
}))

vi.mock('@shared/lib/tools/renderers', () => ({
  getToolRenderer: () => ({
    getSummary: (input: { url?: string } | undefined) => input?.url ?? null,
  }),
}))

vi.mock('@renderer/components/ui/scroll-area', () => ({
  ScrollArea: ({ children, className }: { children: React.ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
}))

// jsdom doesn't implement scrollIntoView
Element.prototype.scrollIntoView = vi.fn()

import { BrowserActivityLog } from './browser-activity-log'

/** A subagent whose progress in the stream names the tool of its nth call. */
function subagentCall(agentId: string, toolName: string, toolUses: number): StreamedSubagent {
  return {
    parentToolId: `task-${agentId}`,
    agentId,
    streamingToolUse: null,
    lastToolName: toolName,
    usage: { total_tokens: 100, tool_uses: toolUses, duration_ms: 10 },
  }
}

// A new element each time: React skips a re-render with the same element.
const log = () => <BrowserActivityLog sessionId="s1" agentSlug="agent-1" />
const rowLabels = () => screen.queryAllByRole('listitem').map((row) => row.textContent)

describe('BrowserActivityLog', () => {
  beforeEach(() => {
    mockStream.streamingToolUses = []
    mockStream.activeSubagents = []
    mockApiFetch.mockClear()
  })

  it('starts empty and reads nothing', () => {
    render(log())
    expect(screen.getByText('No browser activity yet')).toBeInTheDocument()
    expect(mockApiFetch).not.toHaveBeenCalled()
  })

  it('shows the main agent\'s browser tool as its input streams, and keeps it after the turn ends', () => {
    mockStream.streamingToolUses = [
      { id: 'tc-1', name: 'mcp__browser__browser_open', partialInput: '{"url":"https://exa' },
      { id: 'tc-2', name: 'Bash', partialInput: '' },
    ]
    const { rerender } = render(log())
    expect(rowLabels()).toEqual(['browser_open'])

    mockStream.streamingToolUses = [
      { id: 'tc-1', name: 'mcp__browser__browser_open', partialInput: '{"url":"https://example.com"}' },
    ]
    rerender(log())
    expect(rowLabels()).toEqual(['browser_openhttps://example.com'])

    mockStream.streamingToolUses = []
    rerender(log())
    expect(rowLabels()).toEqual(['browser_openhttps://example.com'])
  })

  it('adds one row for each browser call a subagent\'s progress reports', () => {
    mockStream.activeSubagents = [subagentCall('sub-1', 'mcp__browser__browser_open', 1)]
    const { rerender } = render(log())

    for (const [toolName, toolUses] of [
      ['mcp__browser__browser_open', 1],
      ['Read', 2],
      ['mcp__browser__browser_snapshot', 3],
      ['mcp__browser__browser_snapshot', 3],
    ] as const) {
      mockStream.activeSubagents = [subagentCall('sub-1', toolName, toolUses)]
      rerender(log())
    }
    mockStream.activeSubagents = []
    rerender(log())

    expect(rowLabels()).toEqual(['browser_open', 'browser_snapshot'])
    expect(mockApiFetch).not.toHaveBeenCalled()
  })

  it('keeps the newest 80 calls', () => {
    const { rerender } = render(log())
    for (let i = 1; i <= 85; i++) {
      mockStream.activeSubagents = [subagentCall('sub-1', `mcp__browser__call_${i}`, i)]
      rerender(log())
    }

    const labels = rowLabels()
    expect(labels).toHaveLength(80)
    expect(labels[0]).toBe('call_6')
    expect(labels[79]).toBe('call_85')
  })
})
