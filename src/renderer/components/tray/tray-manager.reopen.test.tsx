// @vitest-environment jsdom
// The full-screen tests above stand in for the browser tray; this one mounts
// the real tray content through the flow that was reported to break: full
// screen, hide the panel, show it again.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

const stream = {
  aspectRatio: '16 / 9',
  tabs: [{ targetId: 't1', index: 0, url: 'https://www.amazon.com/', title: 'Amazon.com', active: true }],
  viewingTargetId: 't1',
  autoFollow: true,
  needsAttention: false,
  showOverlay: false,
  pendingBrowserInputRequests: [],
  dismissBrowserInputRequest: vi.fn(),
  latestRequestId: null,
  connected: true,
  pageLoading: false,
  isViewOnly: false,
  isClosing: false,
  showCloseWarning: false,
  setShowCloseWarning: vi.fn(),
  dismissOverlay: vi.fn(),
  closeBrowser: vi.fn(),
  handleCloseClick: vi.fn(),
  handleMouseDown: vi.fn(),
  handleMouseUp: vi.fn(),
  handleMouseMove: vi.fn(),
  handleWheel: vi.fn(),
  handleKeyDown: vi.fn(),
  handleKeyUp: vi.fn(),
  handlePaste: vi.fn(),
  handleTabClick: vi.fn(),
  handleCloseTab: vi.fn(),
  toggleAutoFollow: vi.fn(),
  canGoBack: false,
  canGoForward: false,
  pageUrl: 'https://www.amazon.com/',
  navigate: vi.fn(),
}
vi.mock('@renderer/hooks/use-browser-stream', () => ({ useBrowserStream: () => stream }))
vi.mock('@renderer/hooks/use-agents', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@renderer/hooks/use-agents')>()),
  useAgents: () => ({ data: [] }),
  useAgent: () => ({ data: null }),
}))
// The subagents the session stream shows now, each with the tool it last called.
const streamedSubagents: Array<{
  parentToolId: string
  agentId: string
  streamingToolUse: null
  lastToolName: string
  usage: { total_tokens: number; tool_uses: number; duration_ms: number }
}> = []
vi.mock('@renderer/hooks/use-message-stream', () => ({
  useMessageStream: () => ({ browserActive: true, isActive: true, streamingToolUses: [], activeSubagents: streamedSubagents, completedSubagents: null, workflows: [] }),
}))
vi.mock('@shared/lib/tools/request-browser-input/use-browser-input-actions', () => ({
  useBrowserInputActions: () => ({
    status: 'idle',
    submittingAction: null,
    error: null,
    complete: vi.fn(),
    decline: vi.fn(),
  }),
}))
// A transcript read, which the log must not make, answers with a page; every other read with a list.
const mockApiFetch = vi.fn((url: string) =>
  Promise.resolve({ ok: true, json: () => Promise.resolve(url.includes('/messages') ? { messages: [], nextCursor: null } : []) }),
)
vi.mock('@renderer/lib/api', () => ({
  apiFetch: (url: string) => mockApiFetch(url),
  apiJson: async (url: string) => (await mockApiFetch(url)).json(),
}))
vi.mock('@shared/lib/tools/renderers', () => ({ getToolRenderer: () => undefined }))
vi.mock('@renderer/components/file-preview/file-preview-tray-content', () => ({ FilePreviewTrayContent: () => null }))
vi.mock('@renderer/components/workflow/workflow-tray-content', () => ({ WorkflowTrayContent: () => null }))
vi.mock('@renderer/context/file-preview-context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@renderer/context/file-preview-context')>()),
  useFilePreview: () => ({ openTabs: [], activeTabIndex: 0, isOpen: false, focus: null, close: vi.fn(), setActiveTab: vi.fn(), closeTab: vi.fn() }),
}))

vi.mock('@shared/lib/tools/requests/use-pending-user-requests', () => ({
  usePendingUserRequests: () => ({ data: [] }),
}))
const sidebar = {
  open: true,
  setOpen: vi.fn((open: boolean) => {
    sidebar.open = open
  }),
}
vi.mock('@renderer/components/ui/sidebar', () => ({ useSidebar: () => sidebar }))

import { TrayManager as Tray, type TrayManagerProps } from './tray-manager'
import { SessionTrayProvider } from '@renderer/context/session-tray-context'
import { receiveAgentInvocation } from '@renderer/hooks/use-invocations'

function TrayManager(props: TrayManagerProps) {
  return <SessionTrayProvider sessionId={props.sessionId}><Tray {...props} /></SessionTrayProvider>
}

async function flushFrames() {
  await act(async () => {
    await new Promise((r) => requestAnimationFrame(() => r(null)))
    await new Promise((r) => requestAnimationFrame(() => r(null)))
  })
}

describe('TrayManager with the real browser tray', () => {
  beforeEach(() => {
    sidebar.open = true
    sidebar.setOpen.mockClear()
    localStorage.clear()
    streamedSubagents.length = 0
    mockApiFetch.mockClear()
    Element.prototype.scrollIntoView = vi.fn()
    // jsdom has no ResizeObserver; give it one so the full-screen measurement path runs.
    class RO {
      observe() {}
      disconnect() {}
      unobserve() {}
    }
    vi.stubGlobal('ResizeObserver', RO)
  })

  it('opens Invoked agents for a new delivery in this session and respects hide until the next one', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const notify = (session: string) => act(() => receiveAgentInvocation(client, session))
    notify('caller')
    render(
      <QueryClientProvider client={client}>
        <TrayManager agentSlug="a" sessionId="caller" browserActive={false} persistent />
      </QueryClientProvider>,
    )
    notify('another-session')
    expect(screen.queryByTestId('tray-drawer')).toBeNull()
    notify('caller')
    expect(await screen.findByTestId('agent-sessions-list')).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: 'Hide panel' }))
    notify('another-session')
    expect(screen.getByTestId('tray-drawer')).toHaveClass('hidden')
    notify('caller')
    expect(screen.getByTestId('agent-sessions-list')).toBeVisible()
    expect(screen.getAllByTestId('utility-tab')).toHaveLength(1)
  })

  it('survives full screen → hide panel → show panel with the real content', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const user = userEvent.setup()
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <TrayManager agentSlug="a" sessionId="s" browserActive={true} persistent />
      </QueryClientProvider>,
    )
    await flushFrames()
    expect(screen.getByTestId('browser-drawer-panel')).toBeInTheDocument()

    await user.click(screen.getByLabelText('Full screen'))
    expect(screen.getByTestId('tray-drawer')).toHaveAttribute('data-fullscreen')
    expect(screen.getByLabelText('Exit full screen')).toBeInTheDocument()

    await user.click(screen.getByLabelText('Hide panel'))
    // Hidden, the drawer keeps the browser mounted but takes no space.
    expect(screen.getByTestId('tray-drawer')).toHaveClass('hidden')
    expect(screen.getByTestId('browser-tab')).toHaveTextContent('Amazon.com')

    await user.click(screen.getByTitle('Show panel'))
    await flushFrames()
    expect(screen.getByTestId('tray-drawer')).not.toHaveAttribute('data-fullscreen')
    expect(screen.getByTestId('browser-drawer-panel')).toBeInTheDocument()
    expect(screen.getByLabelText('Full screen')).toBeInTheDocument()
    expect(screen.getByText('Browser agent actions')).toBeInTheDocument()

    const reactErrors = errors.mock.calls.filter((c) => /Cannot update|Warning|Error/.test(String(c[0])))
    expect(reactErrors).toEqual([])
    errors.mockRestore()
  })

  it('preserves log rows after full screen and reads no transcript', async () => {
    // A subagent's progress in the stream names the browser tool it last called.
    streamedSubagents.push({
      parentToolId: 'task-1',
      agentId: 'sub-1',
      streamingToolUse: null,
      lastToolName: 'mcp__browser__click',
      usage: { total_tokens: 100, tool_uses: 1, duration_ms: 10 },
    })
    const user = userEvent.setup()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 5000 } } })
    const view = render(
      <QueryClientProvider client={client}>
        <TrayManager agentSlug="a" sessionId="s" browserActive={true} persistent />
      </QueryClientProvider>,
    )
    await flushFrames()
    const row = screen.getByText('click')
    const scrollViewport = screen
      .getByTestId('browser-activity-region')
      .querySelector('[data-radix-scroll-area-viewport]')!
    scrollViewport.scrollTop = 80

    await user.click(screen.getByLabelText('Full screen'))
    expect(screen.getByTestId('browser-activity-region')).toHaveClass('hidden')
    try {
      await user.click(screen.getByLabelText('Exit full screen'))
      expect(screen.getByText('click')).toBe(row)
      expect(screen.getByTestId('browser-activity-region')).not.toHaveClass('hidden')
      expect(scrollViewport.scrollTop).toBe(80)
      expect(mockApiFetch.mock.calls.filter(([url]) => url.includes('/subagent/'))).toHaveLength(0)
    } finally {
      view.unmount()
      client.clear()
    }
  })
})
