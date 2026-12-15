// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const canAdminAgent = vi.fn()
vi.mock('@renderer/context/user-context', () => ({
  useUser: () => ({ canAdminAgent }),
}))

const useCapabilitiesMock = vi.fn()
const mutateMock = vi.fn()
vi.mock('@renderer/hooks/use-agent-capabilities', () => ({
  useAgentCapabilities: (...args: unknown[]) => useCapabilitiesMock(...args),
  useUpdateAgentCapabilities: () => ({ mutate: mutateMock, isPending: false }),
}))

vi.mock('@renderer/components/ui/popover', () => ({
  Popover: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  PopoverTrigger: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  PopoverContent: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}))

import { HomeLaunchPolicies } from './home-launch-policies'

const global = { subagents: 'allow', workflows: 'review' } as const

beforeEach(() => {
  vi.clearAllMocks()
  canAdminAgent.mockReturnValue(true)
  useCapabilitiesMock.mockReturnValue({ data: { global, override: {}, effective: global } })
})

afterEach(() => cleanup())

describe('HomeLaunchPolicies', () => {
  it('shows the global policy when the agent has no override', () => {
    render(<HomeLaunchPolicies agentSlug="sales" />)

    expect(screen.getByTestId('home-capability-subagents-trigger')).toHaveTextContent('Allow')
    expect(screen.getByTestId('home-capability-workflows-trigger')).toHaveTextContent('Review')
    expect(screen.getByTestId('home-capability-workflows-global-default')).toBeDisabled()
    expect(screen.getByTestId('home-capability-workflows-global-default')).toHaveTextContent('Reset to Global Default (Review)')
  })

  it('writes an override for one capability', async () => {
    render(<HomeLaunchPolicies agentSlug="sales" />)

    await userEvent.click(screen.getByTestId('home-capability-workflows-option-allow'))

    expect(mutateMock).toHaveBeenCalledWith({ workflows: 'allow' })
  })

  it('marks the override and clears it back to the global policy with null', async () => {
    useCapabilitiesMock.mockReturnValue({ data: { global, override: { workflows: 'allow' }, effective: { ...global, workflows: 'allow' } } })
    render(<HomeLaunchPolicies agentSlug="sales" />)

    expect(screen.getByTestId('home-capability-workflows-trigger')).toHaveTextContent('Allow')
    expect(screen.getByTestId('home-capability-workflows-option-allow')).toHaveAttribute('aria-selected', 'true')

    await userEvent.click(screen.getByTestId('home-capability-workflows-global-default'))

    expect(mutateMock).toHaveBeenCalledWith({ workflows: null })
  })

  it('renders nothing, and fetches nothing, for someone who cannot change the agent', () => {
    canAdminAgent.mockReturnValue(false)
    const { container } = render(<HomeLaunchPolicies agentSlug="sales" />)

    expect(container).toBeEmptyDOMElement()
    expect(useCapabilitiesMock).toHaveBeenCalledWith('sales', false)
  })
})
