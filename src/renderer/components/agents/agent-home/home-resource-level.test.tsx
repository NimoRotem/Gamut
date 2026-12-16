// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const mocks = vi.hoisted(() => ({
  useLevel: vi.fn(),
  mutate: vi.fn(),
  pending: false,
  canAdminAgent: vi.fn(),
}))

vi.mock('@renderer/hooks/use-agent-resource-level', () => ({
  useAgentResourceLevel: (...args: unknown[]) => mocks.useLevel(...args),
  useUpdateAgentResourceLevel: () => ({ mutate: mocks.mutate, isPending: mocks.pending }),
}))

vi.mock('@renderer/context/user-context', () => ({
  useUser: () => ({ canAdminAgent: mocks.canAdminAgent }),
}))

// Radix popovers portal their content and need pointer plumbing jsdom lacks;
// render trigger and content inline so the options are reachable.
vi.mock('@renderer/components/ui/popover', () => ({
  Popover: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  PopoverTrigger: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  PopoverContent: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}))

import { HomeResourceLevel } from './home-resource-level'

const levels = [
  { id: 'default', cpu: 2, memory: '4g' },
  { id: '1c-2g', cpu: 1, memory: '2g' },
  { id: '4c-8g', cpu: 4, memory: '8g', warning: "More than the built-in runtime's VM has: 4 GB of memory, 4 CPUs." },
]

beforeEach(() => {
  vi.clearAllMocks()
  mocks.pending = false
  mocks.canAdminAgent.mockReturnValue(true)
  mocks.useLevel.mockReturnValue({ data: { levelId: 'default', levels } })
})

afterEach(() => cleanup())

describe('HomeResourceLevel', () => {
  it('shows the level in effect on the trigger and marks it in the list', () => {
    render(<HomeResourceLevel agentSlug="sales" />)

    expect(screen.getByTestId('home-resource-level-trigger')).toHaveTextContent('Default (2 CPUs · 4 GB)')
    expect(screen.getByTestId('home-resource-level-option-default')).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByTestId('home-resource-level-option-1c-2g')).toHaveAttribute('aria-selected', 'false')
  })

  it('lists every level the host app sends, with its CPU and memory', () => {
    render(<HomeResourceLevel agentSlug="sales" />)

    expect(screen.getByTestId('home-resource-level-option-default')).toHaveTextContent('2 CPUs · 4 GB')
    expect(screen.getByTestId('home-resource-level-option-1c-2g')).toHaveTextContent('1 CPU · 2 GB')
    expect(screen.getByTestId('home-resource-level-option-4c-8g')).toHaveTextContent('4 CPUs · 8 GB')
  })

  it('lets the agent pin the current default size', async () => {
    const same = { ...levels[0], id: '2c-4g' }
    mocks.useLevel.mockReturnValue({ data: { levelId: 'default', levels: [levels[0], same] } })
    render(<HomeResourceLevel agentSlug="sales" />)

    await userEvent.click(screen.getByRole('option', { name: /Fixed/ }))
    expect(mocks.mutate).toHaveBeenCalledWith('2c-4g')
  })

  it('shows the price when the only alternative has the default size', () => {
    const paid = { ...levels[0], id: 'priority', extraCost: '$0.10/h' }
    mocks.useLevel.mockReturnValue({ data: { levelId: 'default', levels: [levels[0], paid] } })
    render(<HomeResourceLevel agentSlug="sales" />)

    expect(screen.getByTestId('home-resource-level-option-priority')).toHaveTextContent('$0.10/h')
  })

  it('identifies a different instance of the same size on the option and trigger', () => {
    const alternate = { ...levels[0], id: 'compute', instance: 'compute-2' }
    mocks.useLevel.mockReturnValue({ data: { levelId: 'compute', levels: [levels[0], alternate] } })
    render(<HomeResourceLevel agentSlug="sales" />)

    expect(screen.getByTestId('home-resource-level-option-compute')).toHaveTextContent('compute-2')
    expect(screen.getByTestId('home-resource-level-trigger')).toHaveTextContent('compute-2')
  })

  it('disables every open option until the save completes', async () => {
    const { rerender } = render(<HomeResourceLevel agentSlug="sales" />)
    await userEvent.click(screen.getByTestId('home-resource-level-option-1c-2g'))
    mocks.pending = true
    rerender(<HomeResourceLevel agentSlug="sales" />)
    for (const option of screen.getAllByRole('option')) expect(option).toBeDisabled()
    await userEvent.click(screen.getByTestId('home-resource-level-option-4c-8g'))
    expect(mocks.mutate).toHaveBeenCalledTimes(1)
  })

  it('shows extra cost only on the option that specifies it', () => {
    const extraCost = '$0.10/h'
    const choices = [levels[0], { ...levels[1], extraCost }]
    mocks.useLevel.mockReturnValue({ data: { levelId: 'default', levels: choices } })
    render(<HomeResourceLevel agentSlug="sales" />)

    expect(screen.getByTestId('home-resource-level-option-1c-2g')).toHaveTextContent(extraCost)
    expect(screen.getByTestId('home-resource-level-option-default')).not.toHaveTextContent(extraCost)
  })

  it('shows the warning the host app gives for a level, and still lets it be picked', async () => {
    render(<HomeResourceLevel agentSlug="sales" />)

    expect(screen.getByTestId('home-resource-level-warning-4c-8g')).toHaveTextContent("More than the built-in runtime's VM has")
    expect(screen.queryByTestId('home-resource-level-warning-1c-2g')).not.toBeInTheDocument()

    await userEvent.click(screen.getByTestId('home-resource-level-option-4c-8g'))

    expect(mocks.mutate).toHaveBeenCalledWith('4c-8g')
  })

  it('does not save again when the level in effect is clicked', async () => {
    render(<HomeResourceLevel agentSlug="sales" />)

    await userEvent.click(screen.getByTestId('home-resource-level-option-default'))

    expect(mocks.mutate).not.toHaveBeenCalled()
  })

  it('is left out when the runtime lists only its default level', () => {
    mocks.useLevel.mockReturnValue({ data: { levelId: 'default', levels: levels.slice(0, 1) } })
    render(<HomeResourceLevel agentSlug="sales" />)

    expect(screen.queryByTestId('home-resource-level-card')).not.toBeInTheDocument()
  })

  it('is shown only to the agent’s owners, and does not ask for the levels otherwise', () => {
    mocks.canAdminAgent.mockReturnValue(false)
    render(<HomeResourceLevel agentSlug="sales" />)

    expect(screen.queryByTestId('home-resource-level-card')).not.toBeInTheDocument()
    expect(mocks.useLevel).toHaveBeenCalledWith('sales', false)
  })
})
