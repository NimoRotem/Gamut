vi.mock('@shared/lib/agent-integrations/mcp', () => ({ integrationMcpProjection: vi.fn(async () => []) }))
vi.mock('@shared/lib/account-providers/provider-factory', () => ({
  getDefaultAccountProvider: () => ({ name: 'composio' }),
}))
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// ============================================================================
// Mocks — must be set up before importing container-host
// ============================================================================

const mockStart = vi.fn()
const mockStop = vi.fn()
const mockStopSync = vi.fn()
const mockGetInfoFromRuntime = vi.fn()
const mockGetStats = vi.fn()
const mockIsHealthy = vi.fn()

const mockClearRunnerAvailabilityCache = vi.fn()
const mockGetContainerClientClass = vi.fn((_runner: string): { requiresLocalImage: boolean; isEligible: () => boolean } => ({
  requiresLocalImage: true,
  isEligible: () => true,
}))

const FUSE_FLAGS = '--device /dev/fuse --cap-add SYS_ADMIN'
const mockVolumeRunFlags = vi.fn((): string | null => FUSE_FLAGS)
const mockHealth = vi.fn()
const mockVolumeStop = vi.fn(async (_path: string, _init?: RequestInit) => Response.json({ drained: true, recovered: 0, recoveryErrors: 0 }))
const mockReportsExits = vi.fn(() => false)

vi.mock('./client-factory', () => ({
  createContainerClient: () => ({
    start: mockStart,
    stop: mockStop,
    stopSync: mockStopSync,
    getInfoFromRuntime: mockGetInfoFromRuntime,
    getStats: mockGetStats,
    isHealthy: (...args: unknown[]) => mockIsHealthy(...args),
    onFatalResult: () => 'settle',
    observeUnexpectedDeath: async () => ({ action: 'settle' as const }),
    getRuntimeGenerationId: () => null,
    fetch: mockVolumeStop,
    getHostApiBaseUrl: () => `http://${mockGetContainerHostUrl()}:${mockGetAppPort()}`,
    health: (port?: number) => mockHealth(port),
    volumeRunFlags: () => mockVolumeRunFlags(),
    get reportsExits() {
      return mockReportsExits()
    },
  }),
  getContainerClientClass: (runner: string) => mockGetContainerClientClass(runner),
  checkAllRunnersAvailability: vi.fn().mockResolvedValue([]),
  checkImageExists: vi.fn().mockResolvedValue(true),
  pullImage: vi.fn(),
  canBuildImage: vi.fn().mockReturnValue(false),
  buildImage: vi.fn(),
  startRunner: vi.fn(),
  refreshRunnerAvailability: vi.fn(),
  clearRunnerAvailabilityCache: (...args: unknown[]) => mockClearRunnerAvailabilityCache(...args),
  getRunnerDisplayName: (runner: string) => runner,
  reconcileRunnerState: vi.fn().mockResolvedValue(false),
  // Routed through the same statfs mock the old module-local helper used, so
  // the per-test disk-space overrides below keep working.
  getAvailableDiskSpace: async () => {
    const stats = await mockStatfs()
    return stats.bavail * stats.bsize
  },
  MIN_IMAGE_DISK_SPACE_BYTES: 5 * 1024 * 1024 * 1024,
}))

const mockGetOrCreateProxyToken = vi.fn()
vi.mock('@shared/lib/proxy/token-store', () => ({
  getOrCreateProxyToken: (...args: unknown[]) => mockGetOrCreateProxyToken(...args),
}))

const mockGetOrCreateHostToken = vi.fn((..._args: unknown[]) => 'hostc_test-token')
vi.mock('@shared/lib/container/host-token-store', () => ({
  getOrCreateHostToken: (...args: unknown[]) => mockGetOrCreateHostToken(...args),
}))

const mockGetContainerHostUrl = vi.fn()
const mockGetAppPort = vi.fn()
vi.mock('@shared/lib/proxy/host-url', () => ({
  getContainerHostUrl: () => mockGetContainerHostUrl(),
  getAppPort: () => mockGetAppPort(),
}))

// DB mock: agentConnectedAccounts join query
const mockDbWhere = vi.fn()
const mockDbInnerJoin = vi.fn()

// DB mock: remote MCPs join query
const mockMcpWhere = vi.fn()
const mockMcpInnerJoin = vi.fn()

vi.mock('@shared/lib/db', () => ({
  db: {
    select: () => ({
      from: vi.fn().mockImplementation((table: unknown) => {
        // agentConnectedAccounts table (first call)
        if (table === 'agent_connected_accounts_table') {
          return { innerJoin: mockDbInnerJoin }
        }
        // agentRemoteMcps table (second call)
        if (table === 'agent_remote_mcps_table') {
          return { innerJoin: mockMcpInnerJoin }
        }
        // Default: return the connected accounts chain
        return { innerJoin: mockDbInnerJoin }
      }),
    }),
  },
}))

vi.mock('@shared/lib/db/schema', () => ({
  connectedAccounts: {
    id: 'id',
    toolkitSlug: 'toolkit_slug',
    providerConnectionId: 'provider_connection_id',
    providerName: 'provider_name',
    status: 'status',
    displayName: 'display_name',
  },
  agentConnectedAccounts: 'agent_connected_accounts_table',
  agentRemoteMcps: 'agent_remote_mcps_table',
  remoteMcpServers: 'remote_mcp_servers_table',
}))

vi.mock('drizzle-orm', () => ({
  eq: (col: string, val: string) => ({ col, val }),
}))

const mockSettingsState = {
  containerRunner: 'docker' as string,
  hostBrowserProvider: undefined as string | undefined,
  containerBrowserHighDpi: false,
}

vi.mock('@shared/lib/config/settings', () => ({
  getSettings: () => ({
    container: { agentImage: 'test-image', containerRunner: mockSettingsState.containerRunner },
    app: {
      hostBrowserProvider: mockSettingsState.hostBrowserProvider,
      containerBrowserHighDpi: mockSettingsState.containerBrowserHighDpi,
    },
  }),
  updateSettings: vi.fn(),
  // the runner auto-switch now persists via mutateSettings; apply the
  // mutator to a fresh snapshot and return it (matching the real return shape).
  mutateSettings: (mutator: (s: { container: { agentImage: string; containerRunner: string }; app: Record<string, unknown> }) => void | false) => {
    const s = {
      container: { agentImage: 'test-image', containerRunner: mockSettingsState.containerRunner },
      app: {},
    }
    // `false` writes nothing; a write persists the runner, as the store would.
    if (mutator(s) !== false) mockSettingsState.containerRunner = s.container.containerRunner
    return s
  },
}))

vi.mock('@shared/lib/config/data-dir', () => ({
  getAgentWorkspaceDir: (id: string) => `/workspace/${id}`,
}))

vi.mock('@shared/lib/notifications/global-feed', () => ({
  globalFeed: { publish: vi.fn(), subscribe: vi.fn(() => () => {}) },
}))

vi.mock('./health-monitor', () => ({
  healthMonitor: {
    checkAll: vi.fn().mockReturnValue([]),
  },
}))

vi.mock('@shared/lib/services/agent-service', () => ({}))

const mockStatfs = vi.fn()
vi.mock('node:fs/promises', () => ({
  statfs: (...args: unknown[]) => mockStatfs(...args),
}))

const mockCaptureMessage = vi.fn()
vi.mock('@shared/lib/error-reporting', () => ({
  captureException: vi.fn(),
  captureMessage: (...args: unknown[]) => mockCaptureMessage(...args),
  addErrorBreadcrumb: vi.fn(),
}))

vi.mock('@shared/lib/composio/client', () => ({
  isPlatformComposioActive: () => false, isPlatformComposioActiveFrom: () => false,
}))

vi.mock('@shared/lib/services/timezone-resolver', () => ({
  resolveTimezoneForAgent: () => 'America/New_York',
}))

const mockListVolumes = vi.fn()
const mockFirstCopies = vi.fn()
const mockRemounted = vi.fn()
const mockGetMounts = vi.fn(async (..._args: unknown[]): Promise<{ id: string }[]> => [])
vi.mock('@shared/lib/services/mount-service', () => ({
  getMounts: (...args: unknown[]) => mockGetMounts(...args),
  listVolumes: (...args: unknown[]) => mockListVolumes(...args),
  firstCopies: (...args: unknown[]) => mockFirstCopies(...args),
  remounted: async (...args: unknown[]) => { mockRemounted(...args); return [] },
  remountedRows: (...args: unknown[]) => mockRemounted(...args),
}))

import { ContainerHost, containerHost } from './container-host'
import { attachTestRuntimes } from './testing/test-runtimes'

const agents = attachTestRuntimes(containerHost)
import { IdleAlarm } from './idle-alarm'
import { ContainerWatch } from './container-watch'

describe('ContainerRuntime.ensureRunning — env var construction', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // Clear internal state by dropping the runtime
    agents.drop('test-agent')
    mockSettingsState.hostBrowserProvider = undefined
    mockSettingsState.containerBrowserHighDpi = false

    mockGetOrCreateProxyToken.mockResolvedValue('synth-token-123')
    mockGetContainerHostUrl.mockReturnValue('192.168.1.100')
    mockGetAppPort.mockReturnValue(3000)

    // Default: no mounts
    mockListVolumes.mockResolvedValue({ volumes: [], notMounted: [] })

    // Default: container not running
    agents.runtime('test-agent').updateCachedStatus('stopped', null)

    // Mock start + sync
    mockStart.mockResolvedValue(undefined)
    mockGetInfoFromRuntime.mockResolvedValue({ status: 'running', port: 8080 })
  })

  function setupAccountMocks(
    accounts: Array<{
      id: string
      toolkitSlug: string
      displayName: string
      status: string
      providerConnectionId: string
      providerName: string
    }>,
    mcps: Array<{
      id: string
      name: string
      status: string
      toolsJson: string | null
    }> = [],
  ) {
    // First db.select().from() call: connected accounts
    mockDbInnerJoin.mockReturnValue({ where: mockDbWhere })
    mockDbWhere.mockResolvedValue(
      accounts.map((a) => ({ account: a }))
    )

    // Second db.select().from() call: remote MCPs
    mockMcpInnerJoin.mockReturnValue({ where: mockMcpWhere })
    mockMcpWhere.mockResolvedValue(mcps.map((mcp) => ({ mcp })))
  }

  it('sets PROXY_BASE_URL with correct format', async () => {
    setupAccountMocks([])

    await agents.runtime('test-agent').ensureRunning()

    expect(mockStart).toHaveBeenCalledOnce()
    const startOpts = mockStart.mock.calls[0][0]
    expect(startOpts.envVars.PROXY_BASE_URL).toBe(
      'http://192.168.1.100:3000/api/proxy/test-agent'
    )
  })

  it('caches the health-validated start result without another runtime query', async () => {
    setupAccountMocks([])
    mockStart.mockResolvedValue({ status: 'running', port: 4567 })

    await agents.runtime('test-agent').ensureRunning()

    expect(mockGetInfoFromRuntime).not.toHaveBeenCalled()
    expect(agents.runtime('test-agent').getCachedInfo()).toEqual({
      status: 'running',
      port: 4567,
    })
  })

  it('sets PROXY_TOKEN from getOrCreateProxyToken return value', async () => {
    setupAccountMocks([])
    mockGetOrCreateProxyToken.mockResolvedValue('custom-proxy-token')

    await agents.runtime('test-agent').ensureRunning()

    const startOpts = mockStart.mock.calls[0][0]
    expect(startOpts.envVars.PROXY_TOKEN).toBe('custom-proxy-token')
    expect(mockGetOrCreateProxyToken).toHaveBeenCalledWith('test-agent')
  })

  it('sets SUPERAGENT_HOST_TOKEN so the container can authenticate host API calls', async () => {
    setupAccountMocks([])

    await agents.runtime('test-agent').ensureRunning()

    const startOpts = mockStart.mock.calls[0][0]
    expect(startOpts.envVars.SUPERAGENT_HOST_TOKEN).toBe('hostc_test-token')
    expect(mockGetOrCreateHostToken).toHaveBeenCalledWith('test-agent')
  })

  describe('the display name a start takes, through its actor', () => {
    const displayName = vi.fn<(slug: string) => Promise<string | null>>()
    let previous: TestRuntimeParts

    beforeEach(() => {
      displayName.mockReset().mockResolvedValue(null)
      agents.drop('test-agent')
      previous = agents.use((slug) => ({ ...previous(slug, () => agents.runtime(slug)), displayName: () => displayName(slug) }))
    })

    afterEach(() => {
      agents.use(previous)
      agents.drop('test-agent')
    })

    it('points a workspace that uses the host browser at the host', async () => {
      setupAccountMocks([])
      mockSettingsState.hostBrowserProvider = 'chrome'

      await agents.runtime('test-agent').ensureRunning()

      expect(mockStart.mock.calls[0][0].envVars.AGENT_BROWSER_USE_HOST).toBe('1')
    })

    it('asks for 2x rendering only when the setting is on and the agent uses the container browser', async () => {
      setupAccountMocks([])
      mockSettingsState.containerBrowserHighDpi = true
      await agents.runtime('test-agent').ensureRunning()
      expect(mockStart.mock.calls[0][0].envVars.BROWSER_HIGH_DPI).toBe('1')

      agents.drop('test-agent')
      mockStart.mockClear()
      mockSettingsState.hostBrowserProvider = 'chrome'
      await agents.runtime('test-agent').ensureRunning()
      expect(mockStart.mock.calls[0][0].envVars.BROWSER_HIGH_DPI).toBeUndefined()

      agents.drop('test-agent')
      mockStart.mockClear()
      mockSettingsState.hostBrowserProvider = undefined
      mockSettingsState.containerBrowserHighDpi = false
      await agents.runtime('test-agent').ensureRunning()
      expect(mockStart.mock.calls[0][0].envVars.BROWSER_HIGH_DPI).toBeUndefined()
    })

    it('hands the agent list name to the start, cleaned for the env file, and starts without one when reading fails', async () => {
      setupAccountMocks([])
      displayName.mockResolvedValue('My\nAgent')
      await agents.runtime('test-agent').ensureRunning()
      expect(displayName).toHaveBeenCalledWith('test-agent')
      expect(mockStart.mock.calls[0][0].agentName).toBe('My Agent')

      agents.drop('test-agent')
      mockStart.mockClear()
      displayName.mockRejectedValue(new Error('database unreachable'))
      await agents.runtime('test-agent').ensureRunning()
      expect(mockStart).toHaveBeenCalledOnce()
      expect(mockStart.mock.calls[0][0].agentName).toBeUndefined()
    })
  })

  it('CONNECTED_ACCOUNTS includes active and reconnectable assigned accounts, grouped by toolkitSlug', async () => {
    setupAccountMocks([
      { id: 'acc-1', toolkitSlug: 'gmail', displayName: 'user@gmail.com', status: 'active', providerConnectionId: 'c1', providerName: 'composio' },
      { id: 'acc-2', toolkitSlug: 'gmail', displayName: 'user2@gmail.com', status: 'active', providerConnectionId: 'c2', providerName: 'composio' },
      { id: 'acc-3', toolkitSlug: 'slack', displayName: 'My Slack', status: 'active', providerConnectionId: 'c3', providerName: 'composio' },
      { id: 'acc-4', toolkitSlug: 'github', displayName: 'My GH', status: 'expired', providerConnectionId: 'c4', providerName: 'composio' },
    ])

    await agents.runtime('test-agent').ensureRunning()

    const startOpts = mockStart.mock.calls[0][0]
    const metadata = JSON.parse(startOpts.envVars.CONNECTED_ACCOUNTS)

    expect(metadata.gmail).toHaveLength(2)
    expect(metadata.slack).toHaveLength(1)
    expect(metadata.github).toEqual([
      { name: 'My GH', id: 'acc-4', status: 'expired' },
    ])
  })

  it('each account entry has { name, id, status } structure', async () => {
    setupAccountMocks([
      { id: 'acc-1', toolkitSlug: 'gmail', displayName: 'user@gmail.com', status: 'active', providerConnectionId: 'c1', providerName: 'composio' },
    ])

    await agents.runtime('test-agent').ensureRunning()

    const startOpts = mockStart.mock.calls[0][0]
    const metadata = JSON.parse(startOpts.envVars.CONNECTED_ACCOUNTS)

    expect(metadata.gmail[0]).toEqual({ name: 'user@gmail.com', id: 'acc-1', status: 'active' })
  })

  it('empty CONNECTED_ACCOUNTS ({}) when no accounts exist', async () => {
    setupAccountMocks([])

    await agents.runtime('test-agent').ensureRunning()

    const startOpts = mockStart.mock.calls[0][0]
    const metadata = JSON.parse(startOpts.envVars.CONNECTED_ACCOUNTS)
    expect(metadata).toEqual({})
  })

  it('unknown inactive statuses are excluded while expired accounts remain available for reconnect', async () => {
    setupAccountMocks([
      { id: 'acc-1', toolkitSlug: 'gmail', displayName: 'active@gmail.com', status: 'active', providerConnectionId: 'c1', providerName: 'composio' },
      { id: 'acc-2', toolkitSlug: 'gmail', displayName: 'inactive@gmail.com', status: 'inactive', providerConnectionId: 'c2', providerName: 'composio' },
      { id: 'acc-3', toolkitSlug: 'slack', displayName: 'expired-slack', status: 'expired', providerConnectionId: 'c3', providerName: 'composio' },
      { id: 'acc-4', toolkitSlug: 'notion', displayName: 'revoked-notion', status: 'revoked', providerConnectionId: 'c4', providerName: 'composio' },
    ])

    await agents.runtime('test-agent').ensureRunning()

    const startOpts = mockStart.mock.calls[0][0]
    const metadata = JSON.parse(startOpts.envVars.CONNECTED_ACCOUNTS)

    expect(metadata.gmail).toHaveLength(1)
    expect(metadata.gmail[0].name).toBe('active@gmail.com')
    expect(metadata.slack).toEqual([
      { name: 'expired-slack', id: 'acc-3', status: 'expired' },
    ])
    expect(metadata.notion).toEqual([
      { name: 'revoked-notion', id: 'acc-4', status: 'revoked' },
    ])
  })

  it('serializes connection projections in stable id order', async () => {
    setupAccountMocks(
      [
        { id: 'slack-z', toolkitSlug: 'slack', displayName: 'Slack Z', status: 'active', providerConnectionId: 'c3', providerName: 'composio' },
        { id: 'gmail-z', toolkitSlug: 'gmail', displayName: 'Gmail Z', status: 'active', providerConnectionId: 'c2', providerName: 'composio' },
        { id: 'gmail-a', toolkitSlug: 'gmail', displayName: 'Gmail A', status: 'active', providerConnectionId: 'c1', providerName: 'composio' },
      ],
      [
        {
          id: 'mcp-z',
          name: 'Zed',
          status: 'active',
          toolsJson: JSON.stringify([{ name: 'search' }, { invalid: true }]),
        },
        { id: 'mcp-disabled', name: 'Disabled', status: 'auth_required', toolsJson: null },
        { id: 'mcp-error', name: 'Broken', status: 'error', toolsJson: null },
        { id: 'mcp-a', name: 'Alpha', status: 'active', toolsJson: '[]' },
      ],
    )

    await agents.runtime('test-agent').ensureRunning()

    const envVars = mockStart.mock.calls[0][0].envVars
    expect(JSON.parse(envVars.CONNECTED_ACCOUNTS)).toEqual({
      gmail: [
        { name: 'Gmail A', id: 'gmail-a', status: 'active' },
        { name: 'Gmail Z', id: 'gmail-z', status: 'active' },
      ],
      slack: [{ name: 'Slack Z', id: 'slack-z', status: 'active' }],
    })
    const mcpConfigs = JSON.parse(envVars.REMOTE_MCPS)
    expect(mcpConfigs.map((mcp: { id: string }) => mcp.id))
      .toEqual(['mcp-a', 'mcp-disabled', 'mcp-z'])
    expect(mcpConfigs[1]).toMatchObject({ status: 'auth_required', tools: [] })
    expect(mcpConfigs[2].tools).toEqual([{ name: 'search' }])
  })

  it('sets TZ env var from resolveTimezoneForAgent', async () => {
    setupAccountMocks([])

    await agents.runtime('test-agent').ensureRunning()

    const startOpts = mockStart.mock.calls[0][0]
    expect(startOpts.envVars.TZ).toBe('America/New_York')
  })

  it('disables Claude Code attribution header injection for stable prompt caching', async () => {
    setupAccountMocks([])

    await agents.runtime('test-agent').ensureRunning()

    const startOpts = mockStart.mock.calls[0][0]
    expect(startOpts.envVars.CLAUDE_CODE_ATTRIBUTION_HEADER).toBe('0')
  })
})

// ============================================================================
// ensureRunning — mount volume integration
// ============================================================================

describe('ContainerRuntime.ensureRunning — mount volumes', () => {
  // The drives the agent's banner lists.
  const mountWarnings = () => agents.runtime('test-agent').getMissingDrives()
  const syncAnswers = (volumes: string[]) => mockVolumeStop.mockImplementation(async (path: string) =>
    path === '/volumes/sync' ? Response.json({ volumes, recovered: 0, recoveryErrors: 0 }) : Response.json({ drained: true, recovered: 0, recoveryErrors: 0 }))
  const syncBodies = () => (mockVolumeStop.mock.calls as unknown as [string, RequestInit][])
    .filter(([path]) => path === '/volumes/sync').map(([, init]) => JSON.parse(String(init.body)))

  beforeEach(() => {
    vi.clearAllMocks()
    agents.drop('test-agent')
    mockListVolumes.mockResolvedValue({ volumes: [], notMounted: [] })
    mockHealth.mockResolvedValue(null)

    mockGetOrCreateProxyToken.mockResolvedValue('token')
    mockGetContainerHostUrl.mockReturnValue('127.0.0.1')
    mockGetAppPort.mockReturnValue(3000)

    agents.runtime('test-agent').updateCachedStatus('stopped', null)
    mockStart.mockResolvedValue(undefined)
    mockGetInfoFromRuntime.mockResolvedValue({ status: 'running', port: 8080 })

    // Default DB mocks (no accounts, no MCPs)
    mockDbInnerJoin.mockReturnValue({ where: mockDbWhere })
    mockDbWhere.mockResolvedValue([])
    mockMcpInnerJoin.mockReturnValue({ where: mockMcpWhere })
    mockMcpWhere.mockResolvedValue([])
  })

  it('sends no volumes and reads no report when nothing is mounted, and asks for the drain only once a drive may be held', async () => {
    const runtime = agents.runtime('test-agent')
    await runtime.ensureRunning()

    expect(mockStart.mock.calls[0][0].volumes).toEqual([])
    expect(mountWarnings()).toEqual([])
    expect(mockHealth).not.toHaveBeenCalled()
    mockStop.mockResolvedValue({ forceStopUsed: false, stopped: true })
    await runtime.stopContainer()
    expect(mockVolumeStop).not.toHaveBeenCalled()

    // What a stopped container held says nothing about the next one seen running.
    runtime.updateCachedStatus('running', 8080)
    await runtime.stopContainer()
    expect(mockVolumeStop).toHaveBeenCalledExactlyOnceWith('/volumes/prepare-stop', expect.anything())
    mockVolumeStop.mockClear()

    // A container found running may hold drives from an earlier start.
    mockStart.mockImplementationOnce(async (options: { onAlreadyRunning?: () => void }) => {
      options.onAlreadyRunning?.()
      return { status: 'running', port: 3000 }
    })
    await runtime.ensureRunning()
    await runtime.stopContainer()
    expect(mockVolumeStop).toHaveBeenCalledExactlyOnceWith('/volumes/prepare-stop', expect.anything())

    // A sync that posted a drive may have mounted it, answered or not.
    mockVolumeStop.mockClear()
    await runtime.ensureRunning()
    mockGetMounts.mockResolvedValue([{ id: 'm1' }])
    mockListVolumes.mockResolvedValue({ volumes: [{ volumeId: 'm1', name: 'a' }], notMounted: [] })
    mockVolumeStop.mockImplementation(async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError') })
    await runtime.syncDrives()
    await runtime.stopContainer()
    expect(mockVolumeStop).toHaveBeenLastCalledWith('/volumes/prepare-stop', expect.anything())
  })

  // A later banner replaces an earlier one, so the one banner lists every folder left out.
  it('starts with the listed volumes and shows one banner with every folder left out and why', async () => {
    mockListVolumes.mockResolvedValue({
      volumes: [{ volumeId: 'm1', name: 'ok' }, { volumeId: 'm2', name: 'stuck' }],
      notMounted: [{ name: 'gone', reason: 'not found' }],
    })
    mockHealth.mockResolvedValueOnce({ status: 'ok', volumes: ['m1'] })

    await agents.runtime('test-agent').ensureRunning()

    const opts = mockStart.mock.calls[0][0]
    expect(opts.volumes).toEqual([{ volumeId: 'm1', name: 'ok' }, { volumeId: 'm2', name: 'stuck' }])
    expect(opts.envVars).not.toHaveProperty('SUPERAGENT_VOLUMES')
    expect(mockHealth).toHaveBeenCalledWith(8080)
    expect(mountWarnings()).toEqual([{ name: 'gone', reason: 'not found' }, { name: 'stuck', reason: 'failed in the agent' }])
    expect(mockCaptureMessage).toHaveBeenCalledWith('Agent container could not mount folders', expect.objectContaining({ extra: { agentId: 'test-agent', count: 1 } }))
    // Its drives start with empty caches, so they forget what earlier mounts held.
    expect(mockRemounted).toHaveBeenCalledExactlyOnceWith('test-agent')
  })

  it.each(['preparing', 'preparing: GitHub is busy'])('reads the drives again once a drive that missed its start (%s) has its first copy', async (reason) => {
    let copied!: () => void
    mockFirstCopies.mockReturnValueOnce(new Promise<void>((resolve) => { copied = resolve }))
    mockListVolumes.mockResolvedValueOnce({ volumes: [], notMounted: [{ name: 'repo', reason }] })
    await agents.runtime('test-agent').ensureRunning()
    expect(mockListVolumes).toHaveBeenCalledTimes(1)

    copied()
    await vi.waitFor(() => expect(mockListVolumes).toHaveBeenCalledTimes(2))
  })

  it('drops the drives a start went without when that start fails', async () => {
    mockListVolumes.mockResolvedValueOnce({ volumes: [], notMounted: [{ name: 'gone', reason: 'not found', driveId: 'd1' }] })
    mockStart.mockRejectedValueOnce(new Error('no runtime'))

    await expect(agents.runtime('test-agent').ensureRunning()).rejects.toThrow('no runtime')
    expect(mountWarnings()).toEqual([])
  })

  it('mounts a drive the start went without once a health read finds it fine, with no restart', async () => {
    mockListVolumes.mockResolvedValueOnce({ volumes: [], notMounted: [{ name: 'team', reason: 'unreadable', driveId: 'd1' }, { name: 'gone', reason: 'not found' }] })
    const runtime = agents.runtime('test-agent')
    await runtime.ensureRunning()

    expect(runtime.noteDriveHealth('d1', 'unreadable')).toBe(false)
    mockGetMounts.mockResolvedValue([{ id: 'm1' }])
    mockListVolumes.mockResolvedValue({ volumes: [{ volumeId: 'm1', name: 'team' }], notMounted: [{ name: 'gone', reason: 'not found' }] })
    syncAnswers(['m1'])
    expect(runtime.noteDriveHealth('d1', null)).toBe(true)
    await runtime.syncDrives()

    expect(syncBodies()).toEqual([{ volumes: [{ volumeId: 'm1', name: 'team' }], leave: [] }])
    expect(mountWarnings()).toEqual([{ name: 'gone', reason: 'not found' }])
    expect(runtime.isStale()).toBe(false)
  })

  it('keeps a mounted drive whose source is unwell while another changes, and marks the agent for a restart when the container cannot sync', async () => {
    mockListVolumes.mockResolvedValueOnce({ volumes: [{ volumeId: 'm1', name: 'a' }, { volumeId: 'm2', name: 'b' }], notMounted: [] })
    mockHealth.mockResolvedValueOnce({ status: 'ok', volumes: ['m1', 'm2'] })
    const runtime = agents.runtime('test-agent')
    await runtime.ensureRunning()

    mockGetMounts.mockResolvedValue([{ id: 'm1' }, { id: 'm2' }])
    mockListVolumes.mockResolvedValue({ volumes: [{ volumeId: 'm1', name: 'a' }], notMounted: [{ name: 'b', reason: 'unreadable', driveId: 'd2' }] })
    syncAnswers(['m1', 'm2'])
    await runtime.syncDrives()
    expect(syncBodies()).toEqual([{ volumes: [{ volumeId: 'm1', name: 'a' }], leave: ['m2'] }])
    expect(mountWarnings()).toEqual([{ name: 'b', reason: 'unreadable', driveId: 'd2' }])

    // An answer is not asked again: it would be the same.
    mockVolumeStop.mockImplementation(async () => new Response('down', { status: 500 }))
    await runtime.syncDrives()
    expect(syncBodies()).toHaveLength(2)
    expect(runtime.isStale()).toBe(true)
  })

  it('leaves a drive a change is removing out of every sync until the change restores it, and asks again only a sync that never reached the container', async () => {
    mockListVolumes.mockResolvedValueOnce({ volumes: [{ volumeId: 'm1', name: 'a' }], notMounted: [] })
    mockHealth.mockResolvedValueOnce({ status: 'ok', volumes: ['m1'] })
    const runtime = agents.runtime('test-agent')
    await runtime.ensureRunning()

    mockGetMounts.mockResolvedValue([{ id: 'm1' }])
    mockListVolumes.mockResolvedValue({ volumes: [{ volumeId: 'm1', name: 'a' }], notMounted: [] })
    syncAnswers([])
    await runtime.syncDrives({ release: ['m1'] })
    // A health read or another change syncs meanwhile: the drive stays out.
    await runtime.syncDrives()
    expect(syncBodies()).toEqual([{ volumes: [], leave: [] }, { volumes: [], leave: [] }])

    let dropped = false
    mockVolumeStop.mockImplementation(async (path: string) => {
      if (path === '/volumes/sync' && !dropped) { dropped = true; throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) }) }
      return Response.json({ volumes: ['m1'], recovered: 0, recoveryErrors: 0 })
    })
    await runtime.syncDrives({ restore: ['m1'] })
    expect(syncBodies().slice(2)).toEqual([{ volumes: [{ volumeId: 'm1', name: 'a' }], leave: [] }, { volumes: [{ volumeId: 'm1', name: 'a' }], leave: [] }])
    expect(runtime.isStale()).toBe(false)

    // One cut off or timed out may still be mounting, so it is not asked again.
    mockVolumeStop.mockImplementation(async () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) }) })
    await runtime.syncDrives()
    expect(syncBodies()).toHaveLength(5)
    mockVolumeStop.mockImplementation(async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError') })
    await runtime.syncDrives()
    expect(syncBodies()).toHaveLength(6)
    expect(runtime.isStale()).toBe(true)
    expect(mockFirstCopies).not.toHaveBeenCalled()
  })

  it('reads the drives again once a drive a live sync found still copying has its first copy', async () => {
    const runtime = agents.runtime('test-agent')
    await runtime.ensureRunning()
    let copied!: () => void
    mockFirstCopies.mockReturnValueOnce(new Promise<void>((resolve) => { copied = resolve }))
    mockGetMounts.mockResolvedValue([{ id: 'm1' }])
    mockListVolumes.mockResolvedValue({ volumes: [], notMounted: [{ name: 'repo', reason: 'preparing', driveId: 'd1' }] })
    syncAnswers([])
    await runtime.syncDrives()
    expect(mockListVolumes).toHaveBeenCalledTimes(2)

    copied()
    await vi.waitFor(() => expect(mockListVolumes).toHaveBeenCalledTimes(3))
  })

  it('resets a drive\'s per-mount state once the container has let it go, never while it is mounted', async () => {
    mockListVolumes.mockResolvedValueOnce({ volumes: [{ volumeId: 'm1', name: 'a' }, { volumeId: 'm2', name: 'b' }], notMounted: [] })
    mockHealth.mockResolvedValueOnce({ status: 'ok', volumes: ['m1', 'm2'] })
    const runtime = agents.runtime('test-agent')
    await runtime.ensureRunning()

    mockGetMounts.mockResolvedValue([{ id: 'm1' }, { id: 'm2' }])
    mockListVolumes.mockResolvedValue({ volumes: [{ volumeId: 'm1', name: 'a' }], notMounted: [] })
    syncAnswers(['m1'])
    await runtime.syncDrives({ release: ['m2'] })
    expect(mockRemounted).toHaveBeenLastCalledWith('test-agent', [{ id: 'm2' }])

    // A drive the reply lists is mounted: its record is never reset.
    mockRemounted.mockClear()
    mockListVolumes.mockResolvedValue({ volumes: [{ volumeId: 'm1', name: 'a' }, { volumeId: 'm3', name: 'c' }], notMounted: [] })
    syncAnswers(['m1', 'm3'])
    await runtime.syncDrives({ restore: ['m2'] })
    expect(mockRemounted.mock.calls.flatMap(([, rows]) => rows as { id: string }[]).some((row) => ['m1', 'm3'].includes(row.id))).toBe(false)

    // An attachment gone since the last sync (a global drive an own attachment replaced) is still reset.
    mockRemounted.mockClear()
    mockGetMounts.mockResolvedValue([{ id: 'm1' }])
    mockListVolumes.mockResolvedValue({ volumes: [{ volumeId: 'm1', name: 'a' }], notMounted: [] })
    syncAnswers(['m1'])
    await runtime.syncDrives()
    expect(mockRemounted.mock.calls.flatMap(([, rows]) => rows as { id: string }[])).toContainEqual({ id: 'm2' })
  })

  it('takes a drive out in a post that mounts nothing, then sends the full list', async () => {
    mockListVolumes.mockResolvedValueOnce({ volumes: [{ volumeId: 'm1', name: 'a' }, { volumeId: 'm2', name: 'b' }], notMounted: [] })
    mockHealth.mockResolvedValueOnce({ status: 'ok', volumes: ['m1', 'm2'] })
    const runtime = agents.runtime('test-agent')
    await runtime.ensureRunning()

    mockGetMounts.mockResolvedValue([{ id: 'm1' }, { id: 'm3' }])
    mockListVolumes.mockResolvedValue({ volumes: [{ volumeId: 'm1', name: 'a' }, { volumeId: 'm3', name: 'c' }], notMounted: [] })
    mockRemounted.mockClear()
    const answers = [['m1'], ['m1', 'm3']]
    mockVolumeStop.mockImplementation(async (path: string) =>
      path === '/volumes/sync' ? Response.json({ volumes: answers.shift(), recovered: 0, recoveryErrors: 0 }) : Response.json({ drained: true, recovered: 0, recoveryErrors: 0 }))
    await runtime.syncDrives()
    expect(syncBodies()).toEqual([
      { volumes: [], leave: ['m1', 'm3'] },
      { volumes: [{ volumeId: 'm1', name: 'a' }, { volumeId: 'm3', name: 'c' }], leave: [] },
    ])
    expect(mockRemounted.mock.calls.flatMap(([, rows]) => rows as { id: string }[]).some((row) => row.id === 'm1')).toBe(false)

    // Adding alone is one post.
    mockVolumeStop.mockClear()
    mockListVolumes.mockResolvedValue({ volumes: [{ volumeId: 'm1', name: 'a' }, { volumeId: 'm3', name: 'c' }, { volumeId: 'm4', name: 'd' }], notMounted: [] })
    syncAnswers(['m1', 'm3', 'm4'])
    await runtime.syncDrives()
    expect(syncBodies()).toHaveLength(1)

    // The removal lands and the full list fails: the agent is marked for a restart, and the failure is not asked again.
    mockVolumeStop.mockClear()
    mockListVolumes.mockResolvedValue({ volumes: [{ volumeId: 'm1', name: 'a' }], notMounted: [] })
    let posts = 0
    mockVolumeStop.mockImplementation(async (path: string) =>
      path === '/volumes/sync' && ++posts === 2 ? new Response('down', { status: 500 }) : Response.json({ volumes: ['m1'], recovered: 0, recoveryErrors: 0 }))
    await runtime.syncDrives()
    expect(syncBodies()).toHaveLength(2)
    expect(runtime.isStale()).toBe(true)
  })

  it('reports a removed drive whose unsent files the container kept in recovery', async () => {
    mockListVolumes.mockResolvedValueOnce({ volumes: [{ volumeId: 'm1', name: 'a' }], notMounted: [] })
    mockHealth.mockResolvedValueOnce({ status: 'ok', volumes: ['m1'] })
    const runtime = agents.runtime('test-agent')
    await runtime.ensureRunning()

    mockCaptureMessage.mockClear()
    mockGetMounts.mockResolvedValue([{ id: 'm1' }])
    mockListVolumes.mockResolvedValue({ volumes: [{ volumeId: 'm1', name: 'a' }], notMounted: [] })
    for (const [recovered, recoveryErrors] of [[0, 0], [1, 0], [0, 1]]) {
      mockVolumeStop.mockImplementation(async () => Response.json({ volumes: [], recovered, recoveryErrors }))
      await runtime.syncDrives({ release: ['m1'] })
      if (recovered + recoveryErrors === 0) expect(mockCaptureMessage).not.toHaveBeenCalled()
      else expect(mockCaptureMessage).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({
        tags: { component: 'volumes', operation: 'remove-recovery' }, extra: { agentId: 'test-agent', recovered, recoveryErrors },
      }))
    }
  })

  it('takes a renamed drive out before its per-mount state resets, and mounts it again after', async () => {
    mockListVolumes.mockResolvedValueOnce({ volumes: [{ volumeId: 'm1', name: 'a' }], notMounted: [] })
    mockHealth.mockResolvedValueOnce({ status: 'ok', volumes: ['m1'] })
    const runtime = agents.runtime('test-agent')
    await runtime.ensureRunning()

    mockGetMounts.mockResolvedValue([{ id: 'm1' }])
    mockListVolumes.mockResolvedValue({ volumes: [{ volumeId: 'm1', name: 'a2' }], notMounted: [] })
    // The container answers the first post without the drive, the second with it.
    const answers = [[], ['m1']]
    mockVolumeStop.mockImplementation(async (path: string) =>
      path === '/volumes/sync' ? Response.json({ volumes: answers.shift(), recovered: 0, recoveryErrors: 0 }) : Response.json({ drained: true, recovered: 0, recoveryErrors: 0 }))
    mockRemounted.mockClear()
    await runtime.syncDrives()

    expect(syncBodies()).toEqual([{ volumes: [], leave: [], quiet: true }, { volumes: [{ volumeId: 'm1', name: 'a2' }], leave: [] }])
    const posts = mockVolumeStop.mock.invocationCallOrder
    const resetAt = mockRemounted.mock.calls.findIndex(([, rows]) => (rows as { id: string }[]).some((row) => row.id === 'm1'))
    const reset = mockRemounted.mock.invocationCallOrder[resetAt]
    expect(posts[0]).toBeLessThan(reset)
    expect(reset).toBeLessThan(posts[1])
  })

  it.each([
    ['fails the read', () => mockHealth.mockRejectedValueOnce(new Error('socket hang up'))],
    ['reports no volume list', () => mockHealth.mockResolvedValueOnce({ status: 'ok' })],
  ])('lists every volume as not confirmed when the container %s', async (_case, answer) => {
    mockListVolumes.mockResolvedValue({ volumes: [{ volumeId: 'm1', name: 'ok' }], notMounted: [{ name: 'gone', reason: 'not found' }] })
    answer()

    await agents.runtime('test-agent').ensureRunning()

    expect(mountWarnings()).toEqual([{ name: 'gone', reason: 'not found' }, { name: 'ok', reason: 'not confirmed' }])
  })

  // A stop, or a stop and a later start, during the report read own the agent now.
  it.each([['a finished stop', false], ['a stop and a later start', true]])('rejects a start overtaken during its report read by %s, and publishes nothing', async (_case, laterStart) => {
    mockListVolumes.mockResolvedValue({ volumes: [{ volumeId: 'm1', name: 'ok' }], notMounted: [] })
    let answer: (report: unknown) => void = () => {}
    mockHealth.mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
    mockStop.mockResolvedValueOnce({ forceStopUsed: false, stopped: true })
    const runtime = agents.runtime('test-agent')

    const first = runtime.ensureRunning()
    await vi.waitFor(() => expect(mockHealth).toHaveBeenCalled())
    await runtime.stopContainer()
    if (laterStart) {
      mockStart.mockReturnValueOnce(new Promise(() => {}))
      void runtime.ensureRunning()
      await vi.waitFor(() => expect(mockStart).toHaveBeenCalledTimes(2))
    }
    answer({ status: 'ok', volumes: [] })
    await expect(first).rejects.toThrow(/overtook/)

    expect(mountWarnings()).toEqual([])
    if (laterStart) {
      // The later start is still the one in flight, so a third request joins it.
      void runtime.ensureRunning()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(mockStart).toHaveBeenCalledTimes(2)
    }
  })

  it.each([
    ['no volumes', [], () => {}],
    ['dropped volumes', [{ volumeId: 'm1', name: 'ok' }], (options: { onVolumesDropped?: () => void }) => options.onVolumesDropped?.()],
  ])('rejects a start that a finished stop overtook during the container start, with %s, and caches and publishes nothing', async (_case, volumes, during) => {
    mockListVolumes.mockResolvedValue({ volumes, notMounted: [] })
    let release = () => {}
    mockStart.mockImplementationOnce((options: { onVolumesDropped?: () => void }) => new Promise((resolve) => {
      release = () => { during(options); resolve({ status: 'running', port: 3000 }) }
    }))
    mockStop.mockResolvedValueOnce({ forceStopUsed: false, stopped: true })
    const runtime = agents.runtime('test-agent')

    const started = runtime.ensureRunning()
    await vi.waitFor(() => expect(mockStart).toHaveBeenCalled())
    await runtime.stopContainer()
    vi.mocked(globalFeed.publish).mockClear()
    release()
    await expect(started).rejects.toThrow(/overtook/)

    expect(runtime.getCachedInfo().status).toBe('stopped')
    expect(globalFeed.publish).not.toHaveBeenCalled()
  })

  // The stop left the container running, so the alarm is what tries again.
  it('arms the idle alarm when a stop that could not finish overtakes a start', async () => {
    mockListVolumes.mockResolvedValue({ volumes: [{ volumeId: 'm1', name: 'ok' }], notMounted: [] })
    let answer: (report: unknown) => void = () => {}
    mockHealth.mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
    mockStop.mockResolvedValueOnce({ forceStopUsed: false, stopped: false })
    // The agent's alarm, as its actor would hold it.
    const alarm = new IdleAlarm({ timeoutMs: async () => 30 * 60_000, lastActivityAt: () => agents.runtime('test-agent').sleepableSince(), isBusy: () => false, sleep: async () => {}, wakeAt: () => {}, cancelWake: () => {} })
    agents.drop('test-agent')
    const previous: TestRuntimeParts = agents.use((slug, self) => ({ ...previous(slug, self), idleAlarm: alarm }))
    const runtime = agents.runtime('test-agent')

    try {
      const started = runtime.ensureRunning()
      await vi.waitFor(() => expect(mockHealth).toHaveBeenCalled())
      await runtime.stopContainer()
      answer({ status: 'ok', volumes: ['m1'] })
      await expect(started).rejects.toThrow(/overtook/)

      await vi.waitFor(() => expect(alarm.isArmed()).toBe(true))
    } finally {
      alarm.disarm()
      agents.use(previous)
      agents.drop('test-agent')
    }
  })

  it('reads the status from the first client until the runtime is dropped, and checks health while it runs', async () => {
    mockStop.mockResolvedValueOnce({ forceStopUsed: false, stopped: true })
    // The agent's watch, as its actor would hold it.
    const watch = new ContainerWatch({ checkHealth: async () => {}, checkStatus: async () => {} })
    agents.drop('test-agent')
    const previous: TestRuntimeParts = agents.use((slug, self) => ({ ...previous(slug, self), containerWatch: watch }))
    const runtime = agents.runtime('test-agent')

    try {
      await runtime.ensureRunning()
      expect(watch.isWatching()).toBe(true)
      expect(watch.isCheckingHealth()).toBe(true)
      await runtime.stopContainer()
      expect(watch.isCheckingHealth()).toBe(false)
      expect(watch.isWatching()).toBe(true)
      agents.drop('test-agent')
      expect(watch.isWatching()).toBe(false)
    } finally {
      watch.stop()
      agents.use(previous)
      agents.drop('test-agent')
    }
  })

  it('watches nothing when the runner hears the container exit itself', async () => {
    mockReportsExits.mockReturnValue(true)
    const watch = new ContainerWatch({ checkHealth: async () => {}, checkStatus: async () => {} })
    agents.drop('test-agent')
    const previous: TestRuntimeParts = agents.use((slug, self) => ({ ...previous(slug, self), containerWatch: watch }))
    const runtime = agents.runtime('test-agent')

    try {
      await runtime.ensureRunning()
      expect(runtime.getCachedInfo().status).toBe('running')
      expect(watch.isWatching()).toBe(false)
    } finally {
      mockReportsExits.mockReturnValue(false)
      agents.use(previous)
      agents.drop('test-agent')
    }
  })

  it.each([
    ['during its report read', () => {
      let release = () => {}
      mockHealth.mockReturnValueOnce(new Promise((resolve) => { release = () => resolve({ status: 'ok', volumes: [] }) }))
      return { reached: () => expect(mockHealth).toHaveBeenCalled(), release: () => release() }
    }],
    ['during a start that dropped its volumes', () => {
      let release = () => {}
      mockStart.mockImplementationOnce((options: { onVolumesDropped?: () => void }) => new Promise((resolve) => {
        release = () => { options.onVolumesDropped?.(); resolve({ status: 'running', port: 3000 }) }
      }))
      return { reached: () => expect(mockStart).toHaveBeenCalled(), release: () => release() }
    }],
  ])('publishes nothing for a runtime replaced %s', async (_case, hold) => {
    mockListVolumes.mockResolvedValue({ volumes: [{ volumeId: 'm1', name: 'ok' }], notMounted: [] })
    const { reached, release } = hold()

    const started = agents.runtime('test-agent').ensureRunning()
    await vi.waitFor(reached)
    agents.drop('test-agent')
    release()
    await started.catch(() => {})

    expect(mountWarnings()).toEqual([])
    expect(mockCaptureMessage).not.toHaveBeenCalled()
  })

  // A container already running got its volumes from an earlier start, not this list.
  it('reads no mount report when the container was already running', async () => {
    // Today's health says nothing about what that container mounted when it started.
    mockListVolumes.mockResolvedValue({ volumes: [{ volumeId: 'm1', name: 'ok' }], notMounted: [{ name: 'gone', reason: 'not found', driveId: 'd1' }] })
    mockStart.mockImplementationOnce(async (options: { onAlreadyRunning?: () => void }) => {
      options.onAlreadyRunning?.()
      return { status: 'running', port: 3000 }
    })

    await agents.runtime('test-agent').ensureRunning()

    expect(mockHealth).not.toHaveBeenCalled()
    expect(mountWarnings()).toEqual([])
    expect(mockRemounted).not.toHaveBeenCalled()
  })

  it('leaves every volume out when the runtime refused the flags', async () => {
    mockListVolumes.mockResolvedValue({ volumes: [{ volumeId: 'm1', name: 'ok' }], notMounted: [{ name: 'gone', reason: 'not found' }] })
    mockStart.mockImplementationOnce(async (options: { onVolumesDropped?: () => void }) => {
      options.onVolumesDropped?.()
      return { status: 'running', port: 3000 }
    })

    await agents.runtime('test-agent').ensureRunning()

    expect(mountWarnings()).toEqual([{ name: 'gone', reason: 'not found' }, { name: 'ok', reason: 'start failed with folders' }])
    expect(mockHealth).not.toHaveBeenCalled()
  })

  // A start with nothing left out clears a banner an earlier start left behind.
  it('clears the banner when every volume mounted', async () => {
    mockListVolumes.mockResolvedValue({ volumes: [{ volumeId: 'm1', name: 'ok' }], notMounted: [] })
    mockHealth.mockResolvedValueOnce({ status: 'ok', volumes: ['m1'] })

    await agents.runtime('test-agent').ensureRunning()

    expect(mockHealth).toHaveBeenCalled()
    expect(mountWarnings()).toEqual([])
  })

  it('leaves every folder out on a runtime that cannot mount', async () => {
    mockVolumeRunFlags.mockReturnValueOnce(null)
    mockListVolumes.mockResolvedValue({ volumes: [{ volumeId: 'm1', name: 'ok' }], notMounted: [] })

    await agents.runtime('test-agent').ensureRunning()

    expect(mockStart.mock.calls[0][0].volumes).toEqual([])
    expect(mountWarnings()).toEqual([{ name: 'ok', reason: 'not supported here' }])
  })
})

// ============================================================================
// Status caching — getCachedInfo / updateCachedStatus / markAsStopped
// ============================================================================

describe('ContainerRuntime — status caching', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    containerHost.clearRuntimes()
  })

  it('getCachedInfo returns stopped when agent has no cached status', () => {
    const info = agents.runtime('unknown-agent').getCachedInfo()
    expect(info).toEqual({ status: 'stopped', port: null })
  })

  it('getCachedInfo returns cached status after updateCachedStatus', () => {
    agents.runtime('agent-1').updateCachedStatus('running', 4001)
    const info = agents.runtime('agent-1').getCachedInfo()
    expect(info).toEqual({ status: 'running', port: 4001 })
  })

  it('updateCachedStatus overwrites previous status', () => {
    agents.runtime('agent-1').updateCachedStatus('running', 4001)
    agents.runtime('agent-1').updateCachedStatus('stopped', null)
    const info = agents.runtime('agent-1').getCachedInfo()
    expect(info).toEqual({ status: 'stopped', port: null })
  })

  it('markAsStopped sets status to stopped with null port', () => {
    agents.runtime('agent-1').updateCachedStatus('running', 4001)
    agents.runtime('agent-1').markAsStopped()
    const info = agents.runtime('agent-1').getCachedInfo()
    expect(info).toEqual({ status: 'stopped', port: null })
  })

  it('clearRuntimes removes all cached statuses', () => {
    agents.runtime('agent-1').updateCachedStatus('running', 4001)
    agents.runtime('agent-2').updateCachedStatus('running', 4002)
    containerHost.clearRuntimes()
    expect(agents.runtime('agent-1').getCachedInfo()).toEqual({ status: 'stopped', port: null })
    expect(agents.runtime('agent-2').getCachedInfo()).toEqual({ status: 'stopped', port: null })
  })

  it('dropRuntime clears cache for specific agent only', () => {
    agents.runtime('agent-1').updateCachedStatus('running', 4001)
    agents.runtime('agent-2').updateCachedStatus('running', 4002)
    agents.drop('agent-1')
    expect(agents.runtime('agent-1').getCachedInfo()).toEqual({ status: 'stopped', port: null })
    expect(agents.runtime('agent-2').getCachedInfo()).toEqual({ status: 'running', port: 4002 })
  })
})

// ============================================================================
// ensureRunning — cached 'running' liveness TTL (ELECTRON-35 check-then-use)
// ============================================================================

describe('ContainerRuntime.ensureRunning — cached running liveness TTL', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    agents.drop('test-agent')

    mockGetOrCreateProxyToken.mockResolvedValue('synth-token-123')
    mockGetContainerHostUrl.mockReturnValue('192.168.1.100')
    mockGetAppPort.mockReturnValue(3000)
    mockListVolumes.mockResolvedValue({ volumes: [], notMounted: [] })
    mockStart.mockResolvedValue(undefined)
    mockGetInfoFromRuntime.mockResolvedValue({ status: 'running', port: 8080 })

    // DB mocks so a (re)start can build env vars without throwing
    mockDbInnerJoin.mockReturnValue({ where: mockDbWhere })
    mockDbWhere.mockResolvedValue([])
    mockMcpInnerJoin.mockReturnValue({ where: mockMcpWhere })
    mockMcpWhere.mockResolvedValue([])
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('does not probe or restart when the cached running status is fresh', async () => {
    agents.runtime('test-agent').updateCachedStatus('running', 4001)

    await agents.runtime('test-agent').ensureRunning()

    expect(mockIsHealthy).not.toHaveBeenCalled()
    expect(mockStart).not.toHaveBeenCalled()
  })

  it('re-probes once the cached running status ages past the TTL and keeps it when healthy', async () => {
    vi.useFakeTimers()
    agents.runtime('test-agent').updateCachedStatus('running', 4001)
    mockIsHealthy.mockResolvedValue(true)

    // Age the cache past the 10s TTL
    vi.advanceTimersByTime(11_000)

    await agents.runtime('test-agent').ensureRunning()

    expect(mockIsHealthy).toHaveBeenCalledWith(4001)
    expect(mockStart).not.toHaveBeenCalled()
    // Cache stays 'running'
    expect(agents.runtime('test-agent').getCachedInfo()).toEqual({ status: 'running', port: 4001 })
  })

  it('restarts when the stale cached running status fails the liveness probe', async () => {
    vi.useFakeTimers()
    agents.runtime('test-agent').updateCachedStatus('running', 4001)
    mockIsHealthy.mockResolvedValue(false)

    vi.advanceTimersByTime(11_000)

    await agents.runtime('test-agent').ensureRunning()

    expect(mockIsHealthy).toHaveBeenCalledWith(4001)
    expect(mockStart).toHaveBeenCalledOnce()
  })
})

// ============================================================================
// hasRunningAgents / getRunningAgentIds
// ============================================================================

// ============================================================================
// clearRuntimes while a container is starting
//
// The settings route clears the runtimes when the container runner changes.
// A start already in flight finishes on the runtime it began on; that runtime
// has to stay the agent's, or the container it brings up is running with
// nothing counting it as running or stopping it on quit.
// ============================================================================

describe('ContainerHost.clearRuntimes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    containerHost.clearRuntimes()
    mockDbInnerJoin.mockReturnValue({ where: mockDbWhere })
    mockDbWhere.mockResolvedValue([])
    mockMcpInnerJoin.mockReturnValue({ where: mockMcpWhere })
    mockMcpWhere.mockResolvedValue([])
    mockListVolumes.mockResolvedValue({ volumes: [], notMounted: [] })
    mockGetOrCreateProxyToken.mockResolvedValue('test-token')
    mockGetContainerHostUrl.mockReturnValue('127.0.0.1')
    mockGetAppPort.mockReturnValue(3000)
  })

  it('keeps a runtime whose container is starting and records the start on it', async () => {
    let finishStart!: () => void
    mockStart.mockReturnValue(new Promise<void>((resolve) => { finishStart = resolve }))
    mockGetInfoFromRuntime.mockResolvedValue({ status: 'running', port: 4001 })
    const runtime = agents.runtime('agent-1')
    const started = runtime.ensureRunning()
    await vi.waitFor(() => expect(mockStart).toHaveBeenCalledOnce())

    containerHost.clearRuntimes()

    expect(agents.peek('agent-1')).toBe(runtime)
    finishStart()
    await started
    expect(agents.runtime('agent-1').getCachedInfo()).toEqual({ status: 'running', port: 4001 })
  })

  it('drops the kept runtime\'s client so the next one is built for the new runner', async () => {
    let finishStart!: () => void
    mockStart.mockReturnValue(new Promise<void>((resolve) => { finishStart = resolve }))
    mockGetInfoFromRuntime.mockResolvedValue({ status: 'running', port: 4001 })
    const runtime = agents.runtime('agent-1')
    const started = runtime.ensureRunning()
    await vi.waitFor(() => expect(mockStart).toHaveBeenCalledOnce())

    containerHost.clearRuntimes()
    expect(runtime.hasClient()).toBe(false)

    finishStart()
    await started
    expect(runtime.hasClient()).toBe(false)
  })

  it('drops a runtime whose container is not starting (control)', () => {
    const runtime = agents.runtime('agent-1')
    runtime.updateCachedStatus('running', 4001)

    containerHost.clearRuntimes()

    expect(agents.peek('agent-1')).toBeUndefined()
    // The agent's next runtime starts from nothing.
    expect(agents.runtime('agent-1').getCachedInfo().status).toBe('stopped')
  })

  it('forgets a runtime its agent dropped: a later clear leaves the agent\'s new one alone', () => {
    const first = agents.runtime('agent-1')
    agents.drop('agent-1')
    const second = agents.runtime('agent-1')
    second.updateCachedStatus('running', 4001)
    expect(second).not.toBe(first)

    containerHost.clearRuntimes()

    expect(agents.peek('agent-1')).toBeUndefined()
  })
})

// ============================================================================
// Health warning change detection
// ============================================================================

import { healthMonitor } from './health-monitor'
import { NO_LIVE_SESSIONS, type TestRuntimeParts } from './testing/test-runtimes'
import type { RuntimeSessions } from './agent-sessions-access'
import { globalFeed } from '@shared/lib/notifications/global-feed'

// The agents' live sessions, as the runtimes mark them when a container stops:
// every agent's marks land on one mock, under the agent's slug.
const markAllInactive = vi.fn()
agents.use((slug) => ({
  sessions: { ...NO_LIVE_SESSIONS, markAllInactive: (...args: Parameters<RuntimeSessions['markAllInactive']>) => markAllInactive(slug, ...args) },
}))

describe('ContainerRuntime — health warnings', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    containerHost.clearRuntimes()
  })

  it('getHealthWarnings returns empty array for unknown agent', () => {
    expect(agents.runtime('unknown').getHealthWarnings()).toEqual([])
  })

  it('getHealthWarnings returns empty array after clearRuntimes', () => {
    // We can't directly set healthWarnings, but clearRuntimes clears them
    containerHost.clearRuntimes()
    expect(agents.runtime('any-agent').getHealthWarnings()).toEqual([])
  })

  it('dropRuntime clears health warnings for that agent', () => {
    // Create a client first (so it registers internally)
    agents.runtime('health-agent').getClient()
    agents.runtime('health-agent').updateCachedStatus('running', 4001)

    // Run health checks with a warning
    const mockWarning = { checkName: 'memory', status: 'warning' as const, message: 'High mem' }
    vi.mocked(healthMonitor.checkAll).mockReturnValue([mockWarning])
    mockGetStats.mockResolvedValue({
      memoryUsageBytes: 400_000_000,
      memoryLimitBytes: 512_000_000,
      memoryPercent: 78,
      cpuPercent: 50,
    })

    agents.drop('health-agent')
    expect(agents.runtime('health-agent').getHealthWarnings()).toEqual([])
  })
})

// ============================================================================
// ensureImageReady — state machine (CHECKING -> READY / ERROR / RUNTIME_UNAVAILABLE)
// ============================================================================

import { checkAllRunnersAvailability, checkImageExists, pullImage, canBuildImage, buildImage, startRunner } from './client-factory'

describe('ContainerHost.ensureImageReady — state machine', () => {
  const originalE2eMock = process.env.E2E_MOCK

  beforeEach(() => {
    vi.clearAllMocks()
    containerHost.clearRuntimes()
    delete process.env.E2E_MOCK
    mockSettingsState.containerRunner = 'docker'
    // Default: plenty of disk space (100 GB)
    mockStatfs.mockResolvedValue({ bavail: 100 * 1024 * 1024 * 1024 / 4096, bsize: 4096 })
  })

  afterEach(() => {
    // Restore E2E_MOCK
    if (originalE2eMock !== undefined) {
      process.env.E2E_MOCK = originalE2eMock
    } else {
      delete process.env.E2E_MOCK
    }
  })

  it('sets READY immediately in E2E mock mode', async () => {
    process.env.E2E_MOCK = 'true'

    await containerHost.ensureImageReady()

    const readiness = containerHost.getReadiness()
    expect(readiness.status).toBe('READY')
    expect(readiness.message).toContain('E2E mock')

    // Should NOT have called any real runner checks
    expect(checkAllRunnersAvailability).not.toHaveBeenCalled()
  })

  it('transitions to READY when runner is available and image exists', async () => {
    vi.mocked(checkAllRunnersAvailability).mockResolvedValue([
      { runner: 'docker', installed: true, running: true, available: true, canStart: false, supportsCustomAgentImage: true },
    ])
    vi.mocked(checkImageExists).mockResolvedValue(true)

    await containerHost.ensureImageReady()

    const readiness = containerHost.getReadiness()
    expect(readiness.status).toBe('READY')
    expect(readiness.pullProgress).toBeNull()
  })

  it('transitions to RUNTIME_UNAVAILABLE when configured runner is not available', async () => {
    vi.mocked(checkAllRunnersAvailability).mockResolvedValue([
      { runner: 'docker', installed: false, running: false, available: false, canStart: false, supportsCustomAgentImage: true },
    ])

    await containerHost.ensureImageReady()

    const readiness = containerHost.getReadiness()
    expect(readiness.status).toBe('RUNTIME_UNAVAILABLE')
    expect(readiness.message).toContain('docker')
  })

  it('does not auto-provision apple-container when CLI is missing (no silent elevate)', async () => {
    mockSettingsState.containerRunner = 'apple-container'
    vi.mocked(checkAllRunnersAvailability).mockResolvedValue([
      {
        runner: 'apple-container',
        installed: false,
        running: false,
        available: false,
        canStart: true,
        supportsCustomAgentImage: true,
      },
    ])

    await containerHost.ensureImageReady()

    expect(startRunner).not.toHaveBeenCalled()
    const readiness = containerHost.getReadiness()
    expect(readiness.status).toBe('RUNTIME_UNAVAILABLE')
  })

  it('pulls image when runner available but image does not exist', async () => {
    vi.mocked(checkAllRunnersAvailability).mockResolvedValue([
      { runner: 'docker', installed: true, running: true, available: true, canStart: false, supportsCustomAgentImage: true },
    ])
    vi.mocked(checkImageExists).mockResolvedValue(false)
    vi.mocked(canBuildImage).mockReturnValue(false)
    vi.mocked(pullImage).mockImplementation(async (_runner, _image, _onProgress) => {
      // Simulate successful pull
    })

    await containerHost.ensureImageReady()

    expect(pullImage).toHaveBeenCalled()
    const readiness = containerHost.getReadiness()
    expect(readiness.status).toBe('READY')
  })

  it('builds image when canBuildImage is true and image does not exist', async () => {
    vi.mocked(checkAllRunnersAvailability).mockResolvedValue([
      { runner: 'docker', installed: true, running: true, available: true, canStart: false, supportsCustomAgentImage: true },
    ])
    vi.mocked(checkImageExists).mockResolvedValue(false)
    vi.mocked(canBuildImage).mockReturnValue(true)
    vi.mocked(buildImage).mockImplementation(async (_runner, _image, _onProgress) => {
      // Simulate successful build
    })

    await containerHost.ensureImageReady()

    expect(buildImage).toHaveBeenCalled()
    expect(pullImage).not.toHaveBeenCalled()
    const readiness = containerHost.getReadiness()
    expect(readiness.status).toBe('READY')
  })

  it('transitions to ERROR when pull fails', async () => {
    vi.mocked(checkAllRunnersAvailability).mockResolvedValue([
      { runner: 'docker', installed: true, running: true, available: true, canStart: false, supportsCustomAgentImage: true },
    ])
    vi.mocked(checkImageExists).mockResolvedValue(false)
    vi.mocked(canBuildImage).mockReturnValue(false)
    vi.mocked(pullImage).mockRejectedValue(new Error('Network timeout pulling image'))

    await containerHost.ensureImageReady()

    const readiness = containerHost.getReadiness()
    expect(readiness.status).toBe('ERROR')
    expect(readiness.message).toContain('Network timeout pulling image')
  })

  it('retries a stalled pull and reaches READY when the retry succeeds', async () => {
    vi.mocked(checkAllRunnersAvailability).mockResolvedValue([
      { runner: 'docker', installed: true, running: true, available: true, canStart: false, supportsCustomAgentImage: true },
    ])
    vi.mocked(checkImageExists).mockResolvedValue(false)
    vi.mocked(canBuildImage).mockReturnValue(false)
    vi.mocked(pullImage)
      .mockRejectedValueOnce(new Error('Image pull stalled: no progress output for 120s while pulling img'))
      .mockResolvedValueOnce(undefined)

    // Fake timers to skip the retry backoff delay
    vi.useFakeTimers()
    try {
      const promise = containerHost.ensureImageReady()
      await vi.advanceTimersByTimeAsync(10_000)
      await promise
    } finally {
      vi.useRealTimers()
    }

    expect(pullImage).toHaveBeenCalledTimes(2)
    expect(containerHost.getReadiness().status).toBe('READY')
  })

  it('transitions to ERROR when the pull keeps stalling after all retries', async () => {
    vi.mocked(checkAllRunnersAvailability).mockResolvedValue([
      { runner: 'docker', installed: true, running: true, available: true, canStart: false, supportsCustomAgentImage: true },
    ])
    vi.mocked(checkImageExists).mockResolvedValue(false)
    vi.mocked(canBuildImage).mockReturnValue(false)
    vi.mocked(pullImage).mockRejectedValue(new Error('Image pull stalled: no progress output for 120s while pulling img'))

    vi.useFakeTimers()
    try {
      const promise = containerHost.ensureImageReady()
      await vi.advanceTimersByTimeAsync(20_000)
      await promise
    } finally {
      vi.useRealTimers()
    }

    // Initial attempt + MAX_PULL_RETRIES retries
    expect(pullImage).toHaveBeenCalledTimes(3)
    const readiness = containerHost.getReadiness()
    expect(readiness.status).toBe('ERROR')
    expect(readiness.message).toContain('Image pull stalled')
  })

  it('transitions to ERROR when build fails', async () => {
    vi.mocked(checkAllRunnersAvailability).mockResolvedValue([
      { runner: 'docker', installed: true, running: true, available: true, canStart: false, supportsCustomAgentImage: true },
    ])
    vi.mocked(checkImageExists).mockResolvedValue(false)
    vi.mocked(canBuildImage).mockReturnValue(true)
    vi.mocked(buildImage).mockRejectedValue(new Error('Dockerfile not found'))

    await containerHost.ensureImageReady()

    const readiness = containerHost.getReadiness()
    expect(readiness.status).toBe('ERROR')
    expect(readiness.message).toContain('Dockerfile not found')
  })

  it('broadcasts readiness changes via SSE', async () => {
    vi.mocked(checkAllRunnersAvailability).mockResolvedValue([
      { runner: 'docker', installed: true, running: true, available: true, canStart: false, supportsCustomAgentImage: true },
    ])
    vi.mocked(checkImageExists).mockResolvedValue(true)

    await containerHost.ensureImageReady()

    // Should have broadcasted at least: CHECKING and READY
    const broadcasts = vi.mocked(globalFeed.publish).mock.calls
    const readinessEvents = broadcasts
      .filter(([msg]: any) => msg.type === 'runtime_readiness_changed')
      .map(([msg]: any) => msg.readiness.status)

    expect(readinessEvents).toContain('CHECKING')
    expect(readinessEvents).toContain('READY')
  })

  it('auto-switches runner when configured runner unavailable but alternative exists', async () => {
    vi.mocked(checkAllRunnersAvailability).mockResolvedValue([
      { runner: 'docker', installed: false, running: false, available: false, canStart: false, supportsCustomAgentImage: true },
      { runner: 'podman', installed: true, running: true, available: true, canStart: false, supportsCustomAgentImage: true },
    ])
    vi.mocked(checkImageExists).mockResolvedValue(true)

    await containerHost.ensureImageReady()

    const readiness = containerHost.getReadiness()
    expect(readiness.status).toBe('READY')

    // Should have called checkImageExists with the alternative runner
    expect(checkImageExists).toHaveBeenCalledWith('podman', 'test-image')
  })

  it('does not auto-switch over a runner the user picked during the availability check', async () => {
    vi.mocked(checkAllRunnersAvailability).mockImplementation(async () => {
      // The user picks Lima while the (slow) availability check is running.
      mockSettingsState.containerRunner = 'lima'
      return [
        { runner: 'docker', installed: false, running: false, available: false, canStart: false, supportsCustomAgentImage: true },
        { runner: 'podman', installed: true, running: true, available: true, canStart: false, supportsCustomAgentImage: true },
      ]
    })
    vi.mocked(checkImageExists).mockResolvedValue(true)

    await containerHost.ensureImageReady()

    expect(mockSettingsState.containerRunner).toBe('lima')
    expect(checkImageExists).not.toHaveBeenCalledWith('podman', 'test-image')
  })

  it('reports RUNTIME_UNAVAILABLE when runner installed but not running and no alternative', async () => {
    vi.mocked(checkAllRunnersAvailability).mockResolvedValue([
      { runner: 'docker', installed: true, running: false, available: false, canStart: false, supportsCustomAgentImage: true },
    ])

    await containerHost.ensureImageReady()

    const readiness = containerHost.getReadiness()
    expect(readiness.status).toBe('RUNTIME_UNAVAILABLE')
    expect(readiness.message).toContain('not running')
  })

  it('invokes progress callback during pull', async () => {
    vi.mocked(checkAllRunnersAvailability).mockResolvedValue([
      { runner: 'docker', installed: true, running: true, available: true, canStart: false, supportsCustomAgentImage: true },
    ])
    vi.mocked(checkImageExists).mockResolvedValue(false)
    vi.mocked(canBuildImage).mockReturnValue(false)
    vi.mocked(pullImage).mockImplementation(async (_runner, _image, onProgress) => {
      // Simulate progress callbacks
      if (onProgress) {
        onProgress({ status: 'Layer 1/3', percent: 33, completedLayers: 1, totalLayers: 3 })
        onProgress({ status: 'Layer 2/3', percent: 66, completedLayers: 2, totalLayers: 3 })
        onProgress({ status: 'Layer 3/3', percent: 100, completedLayers: 3, totalLayers: 3 })
      }
    })

    await containerHost.ensureImageReady()

    // Broadcasts should include PULLING_IMAGE with progress
    const broadcasts = vi.mocked(globalFeed.publish).mock.calls
    const pullEvents = broadcasts
      .filter(([msg]: any) => msg.type === 'runtime_readiness_changed' && msg.readiness.status === 'PULLING_IMAGE')

    expect(pullEvents.length).toBeGreaterThan(0)
  })

  it('transitions to ERROR when disk space is insufficient', async () => {
    vi.mocked(checkAllRunnersAvailability).mockResolvedValue([
      { runner: 'docker', installed: true, running: true, available: true, canStart: false, supportsCustomAgentImage: true },
    ])
    vi.mocked(checkImageExists).mockResolvedValue(false)
    // 1 GB free (below 5 GB threshold)
    mockStatfs.mockResolvedValue({ bavail: 1 * 1024 * 1024 * 1024 / 4096, bsize: 4096 })

    await containerHost.ensureImageReady()

    const readiness = containerHost.getReadiness()
    expect(readiness.status).toBe('ERROR')
    expect(readiness.message).toContain('Insufficient disk space')
    expect(readiness.message).toContain('1.0 GB available')
    // Should NOT have attempted to pull
    expect(pullImage).not.toHaveBeenCalled()
  })

  it('sends info-level Sentry event when disk space is insufficient', async () => {
    vi.mocked(checkAllRunnersAvailability).mockResolvedValue([
      { runner: 'docker', installed: true, running: true, available: true, canStart: false, supportsCustomAgentImage: true },
    ])
    vi.mocked(checkImageExists).mockResolvedValue(false)
    mockStatfs.mockResolvedValue({ bavail: 2 * 1024 * 1024 * 1024 / 4096, bsize: 4096 })

    await containerHost.ensureImageReady()

    expect(mockCaptureMessage).toHaveBeenCalledWith(
      'Insufficient disk space for image pull',
      expect.objectContaining({
        level: 'info',
        tags: { component: 'runtime', operation: 'disk-space-check' },
        extra: expect.objectContaining({ availableGB: 2, requiredGB: 5 }),
      }),
    )
  })

  it('proceeds with pull when disk space is sufficient', async () => {
    vi.mocked(checkAllRunnersAvailability).mockResolvedValue([
      { runner: 'docker', installed: true, running: true, available: true, canStart: false, supportsCustomAgentImage: true },
    ])
    vi.mocked(checkImageExists).mockResolvedValue(false)
    vi.mocked(canBuildImage).mockReturnValue(false)
    vi.mocked(pullImage).mockResolvedValue(undefined)
    // 20 GB free (above 5 GB threshold)
    mockStatfs.mockResolvedValue({ bavail: 20 * 1024 * 1024 * 1024 / 4096, bsize: 4096 })

    await containerHost.ensureImageReady()

    expect(pullImage).toHaveBeenCalled()
    expect(containerHost.getReadiness().status).toBe('READY')
  })

  it('proceeds with pull when statfs fails', async () => {
    vi.mocked(checkAllRunnersAvailability).mockResolvedValue([
      { runner: 'docker', installed: true, running: true, available: true, canStart: false, supportsCustomAgentImage: true },
    ])
    vi.mocked(checkImageExists).mockResolvedValue(false)
    vi.mocked(canBuildImage).mockReturnValue(false)
    vi.mocked(pullImage).mockResolvedValue(undefined)
    mockStatfs.mockRejectedValue(new Error('ENOSYS: function not implemented'))

    await containerHost.ensureImageReady()

    expect(pullImage).toHaveBeenCalled()
    expect(containerHost.getReadiness().status).toBe('READY')
  })

  it('skips disk space check when image already exists', async () => {
    vi.mocked(checkAllRunnersAvailability).mockResolvedValue([
      { runner: 'docker', installed: true, running: true, available: true, canStart: false, supportsCustomAgentImage: true },
    ])
    vi.mocked(checkImageExists).mockResolvedValue(true)

    await containerHost.ensureImageReady()

    expect(mockStatfs).not.toHaveBeenCalled()
    expect(containerHost.getReadiness().status).toBe('READY')
  })
})

// ============================================================================
// syncAgentStatus — broadcasts on status change
// ============================================================================

describe('ContainerRuntime.syncAgentStatus', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    containerHost.clearRuntimes()
  })

  it('updates cached status from runtime', async () => {
    agents.runtime('sync-agent').getClient()
    agents.runtime('sync-agent').updateCachedStatus('stopped', null)
    mockGetInfoFromRuntime.mockResolvedValue({ status: 'running', port: 4005 })

    await agents.runtime('sync-agent').syncAgentStatus()

    expect(agents.runtime('sync-agent').getCachedInfo()).toEqual({
      status: 'running',
      port: 4005,
    })
  })

  it('broadcasts status change when runtime status differs from cache', async () => {
    agents.runtime('sync-agent').getClient()
    agents.runtime('sync-agent').updateCachedStatus('running', 4005)
    mockGetInfoFromRuntime.mockResolvedValue({ status: 'stopped', port: null })

    await agents.runtime('sync-agent').syncAgentStatus()

    expect(globalFeed.publish).toHaveBeenCalledWith({
      type: 'agent_status_changed',
      agentSlug: 'sync-agent',
      status: 'stopped',
    })
  })

  it('does not broadcast when status has not changed', async () => {
    agents.runtime('sync-agent').getClient()
    agents.runtime('sync-agent').updateCachedStatus('running', 4005)
    mockGetInfoFromRuntime.mockResolvedValue({ status: 'running', port: 4005 })

    await agents.runtime('sync-agent').syncAgentStatus()

    expect(globalFeed.publish).not.toHaveBeenCalled()
  })

  it('marks sessions inactive when container transitions to stopped', async () => {
    agents.runtime('sync-agent').getClient()
    agents.runtime('sync-agent').updateCachedStatus('running', 4005)
    mockGetInfoFromRuntime.mockResolvedValue({ status: 'stopped', port: null })

    await agents.runtime('sync-agent').syncAgentStatus()

    expect(markAllInactive).toHaveBeenCalledWith('sync-agent')
  })
})

// ============================================================================
// resetReadiness — PULLING_IMAGE guard
// ============================================================================

describe('ContainerHost.resetReadiness', () => {
  it('resets to CHECKING when current status is READY', () => {
    // Set initial state to READY
    ;(containerHost as any)._readiness = {
      status: 'READY',
      message: 'Runtime ready',
      pullProgress: null,
    }

    containerHost.resetReadiness('Restarting...')

    const readiness = containerHost.getReadiness()
    expect(readiness.status).toBe('CHECKING')
    expect(readiness.message).toBe('Restarting...')
  })

  it('resets to CHECKING when current status is ERROR', () => {
    ;(containerHost as any)._readiness = {
      status: 'ERROR',
      message: 'Something failed',
      pullProgress: null,
    }

    containerHost.resetReadiness()

    expect(containerHost.getReadiness().status).toBe('CHECKING')
  })

  it('resets to CHECKING when current status is RUNTIME_UNAVAILABLE', () => {
    ;(containerHost as any)._readiness = {
      status: 'RUNTIME_UNAVAILABLE',
      message: 'No runtime',
      pullProgress: null,
    }

    containerHost.resetReadiness()

    expect(containerHost.getReadiness().status).toBe('CHECKING')
  })

  it('does NOT reset when current status is PULLING_IMAGE', () => {
    const pullProgress = {
      status: '3 of 7 layers',
      percent: 43,
      completedLayers: 3,
      totalLayers: 7,
    }
    ;(containerHost as any)._readiness = {
      status: 'PULLING_IMAGE',
      message: 'Pulling...',
      pullProgress,
    }

    containerHost.resetReadiness('Should be ignored')

    const readiness = containerHost.getReadiness()
    expect(readiness.status).toBe('PULLING_IMAGE')
    expect(readiness.message).toBe('Pulling...')
    expect(readiness.pullProgress).toEqual(pullProgress)
  })

  it('uses default message when none provided', () => {
    ;(containerHost as any)._readiness = {
      status: 'READY',
      message: 'Ready',
      pullProgress: null,
    }

    containerHost.resetReadiness()

    expect(containerHost.getReadiness().message).toBe('Restarting runtime...')
  })
})

describe('ContainerHost start/fail guards vs PULLING_IMAGE', () => {
  it.each([
    {
      label: 'markRuntimeUnavailable',
      act: () => containerHost.markRuntimeUnavailable('should be ignored'),
      assert: () => expect(containerHost.getReadiness().status).toBe('PULLING_IMAGE'),
    },
    {
      label: 'updateStartProgress',
      act: () =>
        containerHost.updateStartProgress({
          status: 'Downloading...',
          percent: 50,
          completedLayers: 0,
          totalLayers: 0,
        }),
      assert: () => expect(containerHost.getReadiness().pullProgress?.percent).toBe(10),
    },
  ])('$label does NOT override PULLING_IMAGE', ({ act, assert }) => {
    ;(containerHost as any)._readiness = {
      status: 'PULLING_IMAGE',
      message: 'Pulling...',
      pullProgress: { status: 'layer', percent: 10, completedLayers: 1, totalLayers: 3 },
    }
    act()
    assert()
  })
})

// ============================================================================
// stopContainer — forceStopUsed recovery
// ============================================================================

describe('ContainerRuntime.stopContainer force stop recovery', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    containerHost.clearRuntimes()
  })

  it('reports unfinished uploads and still stops the runtime', async () => {
    const runtime = agents.runtime('pending-agent')
    runtime.updateCachedStatus('running', 4001)
    mockVolumeStop.mockResolvedValueOnce(Response.json({ drained: false, recovered: 1, recoveryErrors: 0 }))
    mockStop.mockResolvedValueOnce({ forceStopUsed: false, stopped: true })
    await runtime.stopContainer()
    expect(mockStop).toHaveBeenCalledOnce()
    expect(mockVolumeStop.mock.invocationCallOrder[0]).toBeLessThan(mockStop.mock.invocationCallOrder[0])
    expect(mockCaptureMessage).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ tags: { component: 'volumes', operation: 'stop-recovery' } }))
    expect(runtime.getCachedInfo().status).toBe('stopped')
  })

  it('marks all other running agents as stopped when forceStopUsed', async () => {
    agents.runtime('stuck-agent').getClient()
    agents.runtime('other-agent-1').getClient()
    agents.runtime('other-agent-2').getClient()

    // Simulate other agents as running
    agents.runtime('stuck-agent').updateCachedStatus('running', 4001)
    agents.runtime('other-agent-1').updateCachedStatus('running', 4002)
    agents.runtime('other-agent-2').updateCachedStatus('running', 4003)

    // The stuck agent required force stop
    mockStop.mockResolvedValue({ forceStopUsed: true })

    await agents.runtime('stuck-agent').stopContainer()

    // All agents should now be stopped
    expect(agents.runtime('stuck-agent').getCachedInfo()).toEqual({ status: 'stopped', port: null })
    expect(agents.runtime('other-agent-1').getCachedInfo()).toEqual({ status: 'stopped', port: null })
    expect(agents.runtime('other-agent-2').getCachedInfo()).toEqual({ status: 'stopped', port: null })

    // Sessions should be marked inactive for all agents
    expect(markAllInactive).toHaveBeenCalledWith('stuck-agent', {
      settleRecovering: true,
    })
    expect(markAllInactive).toHaveBeenCalledWith('other-agent-1', {
      settleRecovering: true,
    })
    expect(markAllInactive).toHaveBeenCalledWith('other-agent-2', {
      settleRecovering: true,
    })
  })

  it('broadcasts agent_status_changed for all affected agents', async () => {
    agents.runtime('stuck-agent').getClient()
    agents.runtime('other-agent').getClient()
    agents.runtime('stuck-agent').updateCachedStatus('running', 4001)
    agents.runtime('other-agent').updateCachedStatus('running', 4002)

    mockStop.mockResolvedValue({ forceStopUsed: true })

    await agents.runtime('stuck-agent').stopContainer()

    const broadcasts = vi.mocked(globalFeed.publish).mock.calls
    const statusEvents = broadcasts
      .filter(([msg]: any) => msg.type === 'agent_status_changed')
      .map(([msg]: any) => ({ agentSlug: msg.agentSlug, status: msg.status }))

    expect(statusEvents).toContainEqual({ agentSlug: 'stuck-agent', status: 'stopped' })
    expect(statusEvents).toContainEqual({ agentSlug: 'other-agent', status: 'stopped' })
  })

  it('broadcasts system_alert when forceStopUsed', async () => {
    agents.runtime('stuck-agent').getClient()
    agents.runtime('stuck-agent').updateCachedStatus('running', 4001)

    mockStop.mockResolvedValue({ forceStopUsed: true })

    await agents.runtime('stuck-agent').stopContainer()

    const broadcasts = vi.mocked(globalFeed.publish).mock.calls
    const alertEvents = broadcasts.filter(([msg]: any) => msg.type === 'system_alert')

    expect(alertEvents).toHaveLength(1)
    expect(alertEvents[0][0]).toMatchObject({
      type: 'system_alert',
      level: 'warning',
    })
  })

  it('clears runner availability cache when forceStopUsed', async () => {
    agents.runtime('stuck-agent').getClient()
    agents.runtime('stuck-agent').updateCachedStatus('running', 4001)

    mockStop.mockResolvedValue({ forceStopUsed: true })

    await agents.runtime('stuck-agent').stopContainer()

    expect(mockClearRunnerAvailabilityCache).toHaveBeenCalled()
  })

  it('does not trigger recovery when forceStopUsed is false', async () => {
    agents.runtime('normal-agent').getClient()
    agents.runtime('other-agent').getClient()
    agents.runtime('normal-agent').updateCachedStatus('running', 4001)
    agents.runtime('other-agent').updateCachedStatus('running', 4002)

    mockStop.mockResolvedValue({ forceStopUsed: false })

    await agents.runtime('normal-agent').stopContainer()

    // Only the stopped agent should be marked stopped
    expect(agents.runtime('normal-agent').getCachedInfo()).toEqual({ status: 'stopped', port: null })
    expect(agents.runtime('other-agent').getCachedInfo()).toEqual({ status: 'running', port: 4002 })

    // No system_alert
    const broadcasts = vi.mocked(globalFeed.publish).mock.calls
    const alertEvents = broadcasts.filter(([msg]: any) => msg.type === 'system_alert')
    expect(alertEvents).toHaveLength(0)

    // No cache clear
    expect(mockClearRunnerAvailabilityCache).not.toHaveBeenCalled()
  })

  it('leaves container running and skips recovery when stop bails (stopped: false)', async () => {
    // Auto-sleep path: stop+kill timed out and force-stop was disabled, so the
    // container is still alive. We must NOT mark it stopped, broadcast a stop,
    // or trigger VM-restart recovery — the next sweep retries.
    agents.runtime('stuck-agent').getClient()
    agents.runtime('other-agent').getClient()
    agents.runtime('stuck-agent').updateCachedStatus('running', 4001)
    agents.runtime('other-agent').updateCachedStatus('running', 4002)

    mockStop.mockResolvedValue({ forceStopUsed: false, stopped: false })

    await agents.runtime('stuck-agent').stopContainer({ escalateToForceStop: false })

    // Still running — status untouched
    expect(agents.runtime('stuck-agent').getCachedInfo()).toEqual({ status: 'running', port: 4001 })
    expect(agents.runtime('other-agent').getCachedInfo()).toEqual({ status: 'running', port: 4002 })

    // No stopped broadcast for the stuck agent, no system_alert, no recovery
    const broadcasts = vi.mocked(globalFeed.publish).mock.calls
    const stoppedEvents = broadcasts.filter(
      ([msg]: any) => msg.type === 'agent_status_changed' && msg.status === 'stopped'
    )
    expect(stoppedEvents).toHaveLength(0)
    expect(broadcasts.filter(([msg]: any) => msg.type === 'system_alert')).toHaveLength(0)
    expect(markAllInactive).not.toHaveBeenCalledWith('stuck-agent')
    expect(mockClearRunnerAvailabilityCache).not.toHaveBeenCalled()
  })

  it('still cleans up even when stop() throws', async () => {
    agents.runtime('error-agent').getClient()
    agents.runtime('error-agent').updateCachedStatus('running', 4001)

    mockStop.mockRejectedValue(new Error('unexpected error'))

    await expect(agents.runtime('error-agent').stopContainer()).rejects.toThrow('unexpected error')

    // Should still be marked as stopped despite the error
    expect(agents.runtime('error-agent').getCachedInfo()).toEqual({ status: 'stopped', port: null })
    expect(markAllInactive).toHaveBeenCalledWith('error-agent', {
      settleRecovering: true,
    })
  })
})

// The stale-agents record: agents still running on a container env that a
// setting change replaced. Stops clear it.
describe('ContainerRuntime stale agents', () => {
  beforeEach(() => {
    containerHost.clearRuntimes()
  })

  function running(...slugs: string[]) {
    for (const slug of slugs) agents.runtime(slug).updateCachedStatus('running', 4000)
  }

  const stale = () => ['a', 'b', 'c'].map((s) => agents.runtime(s).isStale())

  it('a running agent marked stale stays so; a stop or a drop clears it', () => {
    running('a', 'b')
    for (const slug of ['a', 'b']) agents.runtime(slug).markStale()
    running('c') // started after the change: fresh until the next change
    expect(stale()).toEqual([true, true, false])
    agents.runtime('c').markStale()
    expect(stale()).toEqual([true, true, true])

    agents.runtime('a').updateCachedStatus('stopped', null)
    agents.drop('b')
    expect(stale()).toEqual([false, false, true])
  })
})

describe('ContainerHost.getReadiness before this process has checked', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    delete process.env.E2E_MOCK
    mockGetContainerClientClass.mockImplementation((runner: string) => ({
      requiresLocalImage: runner !== 'lambda-microvm',
      isEligible: () => true,
    }))
  })

  afterEach(() => {
    mockGetContainerClientClass.mockImplementation(() => ({ requiresLocalImage: true, isEligible: () => true }))
    mockSettingsState.containerRunner = 'docker'
  })

  // As on Cloudflare, where startup's localContainers: false leaves out the readiness check.
  const uncheckedProcess = () => {
    const host = new ContainerHost()
    host.deriveReadiness()
    return host
  }

  it('reads as ready when a runner that needs no local image is set up here, without a check', () => {
    const freshProcess = uncheckedProcess()

    expect(freshProcess.getReadiness()).toEqual({ status: 'READY', message: 'Ready (lambda-microvm)', pullProgress: null })
    expect(checkAllRunnersAvailability).not.toHaveBeenCalled()
  })

  it('stays checking when every runner set up here pulls an image', () => {
    mockGetContainerClientClass.mockImplementation(() => ({ requiresLocalImage: true, isEligible: () => true }))
    expect(uncheckedProcess().getReadiness().status).toBe('CHECKING')
  })

  it('stays checking for a runner that needs no image but is not set up here', () => {
    mockGetContainerClientClass.mockImplementation(() => ({ requiresLocalImage: false, isEligible: () => false }))
    expect(uncheckedProcess().getReadiness().status).toBe('CHECKING')
  })

  it('reports what a check found once one ran', async () => {
    mockSettingsState.containerRunner = 'lambda-microvm'
    vi.mocked(checkAllRunnersAvailability).mockResolvedValue([
      { runner: 'lambda-microvm', installed: false, running: false, available: false, canStart: false, supportsCustomAgentImage: false },
    ])
    const freshProcess = uncheckedProcess()

    await freshProcess.ensureImageReady()

    expect(freshProcess.getReadiness().status).toBe('RUNTIME_UNAVAILABLE')
  })

  it('stays checking until its own check in a process that runs one, such as a MicroVM host', () => {
    expect(new ContainerHost().getReadiness().status).toBe('CHECKING')
    expect(checkAllRunnersAvailability).not.toHaveBeenCalled()
  })
})
