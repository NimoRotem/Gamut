// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { CreateAgentFormProps } from '@renderer/components/agents/create-agent-form'
import type { SignupHandoff } from '@renderer/context/nav-transient-context'

const { track, handoff, formProps, formSubmit, create, rename, setAvatar, remove, start, navigate, user, invitePending } = vi.hoisted(() => ({
  track: vi.fn(),
  create: vi.fn(async ({ name }: { name: string }) => ({ name, slug: 'scout', displaySlug: 'scout-id', replayed: false })),
  rename: vi.fn(async () => ({ slug: 'scout', displaySlug: 'scouty-id' })),
  setAvatar: vi.fn(async () => {}),
  remove: vi.fn(async () => {}),
  start: vi.fn(),
  navigate: vi.fn(),
  handoff: { current: null as SignupHandoff | null },
  formProps: { current: null as CreateAgentFormProps | null },
  formSubmit: vi.fn(async () => {}),
  user: { isAuthMode: false },
  invitePending: vi.fn(async () => true),
}))

vi.mock('@renderer/hooks/use-agents', () => ({
  useCreateAgent: () => ({ mutateAsync: create }),
  useUpdateAgent: () => ({ mutateAsync: rename }),
  useUpdateAgentAvatar: () => ({ mutateAsync: setAvatar }),
  useDeleteAgent: () => ({ mutateAsync: remove }),
  useStartAgent: () => ({ mutate: start }),
}))
vi.mock('@renderer/hooks/use-settings', () => ({ useWarmStartOnTypeEnabled: () => true }))
vi.mock('@renderer/context/analytics-context', () => ({ useAnalyticsTracking: () => ({ track }) }))
vi.mock('@tanstack/react-router', async (original) => ({
  ...await original<typeof import('@tanstack/react-router')>(), useNavigate: () => navigate,
}))
vi.mock('@renderer/components/agents/agent-addons-step', () => ({
  AgentAddonsStep: ({ header }: { header: React.ReactNode }) => <div>{header}</div>,
}))

vi.mock('@renderer/context/user-context', () => ({
  useUser: () => ({ isAuthMode: user.isAuthMode, canAdminAgent: () => true }),
}))
// The step is covered by its own tests; here only its place in the flow.
vi.mock('@renderer/components/agents/agent-teammates-step', () => ({
  AgentTeammatesStep: ({ header, invitePendingRef }: { header: React.ReactNode; invitePendingRef: React.MutableRefObject<(() => Promise<boolean>) | null> }) => {
    invitePendingRef.current = invitePending
    return <div data-testid="agent-teammates-step">{header}</div>
  },
}))

vi.mock('@renderer/context/nav-transient-context', () => ({
  useNavTransient: () => ({ signupHandoff: handoff.current }),
}))
// The form is covered by its own tests; here only what the steps hand it.
vi.mock('@renderer/components/agents/create-agent-form', () => ({
  CreateAgentForm: (props: CreateAgentFormProps) => {
    formProps.current = props
    if (props.submitRef) props.submitRef.current = formSubmit
    // Continue from the bottom row: the form's own check is its concern.
    if (props.continueRef) props.continueRef.current = async () => props.onContinue?.('Prepare a briefing', {})
    return <div data-testid="create-agent-form">{props.header}</div>
  },
}))

import { CreateAgentChrome, CreateAgentContinueButton, CreateAgentSkipButton, CreateAgentStep } from './create-agent-step'
import { useCreateAgentFlow, type CreationOptions } from '@renderer/hooks/use-create-agent-flow'

/** The step plus the corner's Skip and the bottom row's Back and Continue, as the create screen and wizard lay them out. */
function Harness(options: CreationOptions) {
  const flow = useCreateAgentFlow(options)
  return (
    <>
      <button type="button" data-testid="back" onClick={() => flow.back()} />
      <CreateAgentSkipButton flow={flow} />
      <CreateAgentStep flow={flow} />
      <CreateAgentContinueButton flow={flow} />
    </>
  )
}

beforeEach(() => {
  user.isAuthMode = false
  handoff.current = null
  formProps.current = null
  vi.clearAllMocks()
})

async function toAddons() {
  render(<Harness />)
  await userEvent.type(screen.getByTestId('agent-identity-name'), 'Scout{Enter}')
  await userEvent.click(screen.getByTestId('create-agent-continue'))
}

describe('CreateAgentStep', () => {
  it('asks about teammates last where people can be invited, and finishes from there', async () => {
    user.isAuthMode = true
    await toAddons()
    // Add-ons is no longer the last step: its button goes on, not Done.
    expect(screen.queryByTestId('create-agent-finish')).toBeNull()
    await userEvent.click(screen.getByTestId('create-agent-addons-continue'))

    expect(screen.getByRole('heading', { name: 'Should we bring in any teammates? You can always invite more later.' })).toBeInTheDocument()
    // The job step's form stays mounted: it holds the prompt the create sends.
    expect(screen.getByTestId('create-agent-form')).not.toBeVisible()

    expect(screen.getByTestId('create-agent-finish')).toHaveTextContent('Done')
    await userEvent.click(screen.getByTestId('create-agent-finish'))
    expect(formSubmit).toHaveBeenCalledTimes(1)
  })

  it('has no teammates step where nobody can be invited', async () => {
    await toAddons()
    expect(screen.queryByTestId('create-agent-addons-continue')).toBeNull()
    expect(screen.getByTestId('create-agent-finish')).toHaveTextContent('Done')
  })

  it('sends the teammates picked and not yet invited before it finishes, and stays when one fails', async () => {
    user.isAuthMode = true
    await toAddons()
    await userEvent.click(screen.getByTestId('create-agent-addons-continue'))

    invitePending.mockResolvedValueOnce(false)
    await userEvent.click(screen.getByTestId('create-agent-finish'))
    expect(formSubmit).not.toHaveBeenCalled()
    expect(screen.getByTestId('agent-teammates-step')).toBeInTheDocument()

    await userEvent.click(screen.getByTestId('create-agent-finish'))
    expect(invitePending).toHaveBeenCalledTimes(2)
    expect(formSubmit).toHaveBeenCalledTimes(1)
  })

  it('steps back from teammates to add-ons', async () => {
    user.isAuthMode = true
    await toAddons()
    await userEvent.click(screen.getByTestId('create-agent-addons-continue'))
    await userEvent.click(screen.getByTestId('back'))
    expect(screen.queryByTestId('agent-teammates-step')).toBeNull()
    expect(screen.getByRole('heading', { name: 'Want to give me any add-ons? You can always modify later.' })).toBeInTheDocument()
  })

  it('skips the creation event when the named agent was already created by the first request', async () => {
    create.mockResolvedValueOnce({ name: 'Scout', slug: 'scout', displaySlug: 'scout-id', replayed: true })
    await toAddons()
    expect(track).not.toHaveBeenCalled()
  })

  it('reports a create that failed, and no creation', async () => {
    create.mockRejectedValueOnce(new Error('offline'))
    render(<Harness surface="home" />)
    await userEvent.type(screen.getByTestId('agent-identity-name'), 'Scout{Enter}')
    await waitFor(() => expect(track).toHaveBeenCalledWith('agent_creation_failed', { creation_method: 'new', reason_code: 'request_failed', surface: 'home' }))
    expect(track).toHaveBeenCalledTimes(1)
  })

  it('reports a finished creation that skipped the first job', async () => {
    render(<Harness surface="nav" />)
    await userEvent.type(screen.getByTestId('agent-identity-name'), 'Scout{Enter}')
    await userEvent.click(screen.getByTestId('create-agent-skip'))
    await waitFor(() => expect(track).toHaveBeenCalledWith('agent_creation_finished', { skipped_first_job: true, dream_selected: false, surface: 'nav' }))
  })

  it('asks for a name first and only continues once one is typed', async () => {
    render(<Harness />)
    expect(screen.getByRole('heading', { name: 'Name your first AI teammate' })).toBeInTheDocument()
    expect(screen.queryByTestId('create-agent-form')).toBeNull()
    expect(screen.getByTestId('agent-identity-continue')).toBeDisabled()

    await userEvent.type(screen.getByTestId('agent-identity-name'), '   ')
    expect(screen.getByTestId('agent-identity-continue')).toBeDisabled()
  })

  it('asks only for a name and an orb on the name step', () => {
    render(<Harness />)
    expect(screen.queryByRole('button', { name: 'Browse Templates' })).toBeNull()
    expect(screen.queryByRole('button', { name: /import an agent/i })).toBeNull()
  })

  it('offers an import on the job step, under the chosen name', async () => {
    render(<Harness />)
    await userEvent.type(screen.getByTestId('agent-identity-name'), '  Scout  {Enter}')
    expect(formProps.current?.importAs?.name).toBe('Scout')
  })

  it('puts an imported agent in the named one’s place: its orb, its section, and the empty one deleted', async () => {
    const onIdentityCreated = vi.fn()
    render(<Harness onIdentityCreated={onIdentityCreated} />)
    await userEvent.type(screen.getByTestId('agent-identity-name'), 'Scout')
    await userEvent.click(screen.getByRole('button', { name: 'Hexagon' }))
    await userEvent.click(screen.getByTestId('agent-identity-continue'))
    onIdentityCreated.mockClear()

    await act(async () => { await formProps.current?.importAs?.onImported({ slug: 'imported' }) })
    expect(setAvatar).toHaveBeenCalledWith({ slug: 'imported', avatar: expect.objectContaining({ shape: 'hexagon' }) })
    expect(onIdentityCreated).toHaveBeenCalledWith({ slug: 'imported' })
    expect(remove).toHaveBeenCalledWith('scout')
  })

  it('still hands over an imported agent when the empty one cannot be deleted', async () => {
    remove.mockRejectedValueOnce(new Error('container is busy'))
    render(<Harness />)
    await userEvent.type(screen.getByTestId('agent-identity-name'), 'Scout{Enter}')
    await act(async () => { await formProps.current?.importAs?.onImported({ slug: 'imported' }) })
    expect(remove).toHaveBeenCalledWith('scout')
  })

  it('offers Skip on the job step only', async () => {
    render(<Harness />)
    expect(screen.queryByTestId('create-agent-skip')).toBeNull()
    await userEvent.type(screen.getByTestId('agent-identity-name'), 'Scout{Enter}')
    expect(screen.getByTestId('create-agent-skip')).toHaveTextContent('Skip')
    await userEvent.click(screen.getByTestId('create-agent-continue'))
    expect(screen.queryByTestId('create-agent-skip')).toBeNull()
  })

  it('offers Continue only on the name step', async () => {
    render(<Harness />)
    await userEvent.type(screen.getByTestId('agent-identity-name'), 'Scout')
    await userEvent.click(screen.getByTestId('agent-identity-continue'))
    expect(screen.queryByTestId('agent-identity-continue')).toBeNull()
  })

  it('hands the trimmed name and the picked orb to the describe step', async () => {
    render(<Harness />)
    await userEvent.type(screen.getByTestId('agent-identity-name'), '  Scout  ')
    await userEvent.click(screen.getByRole('button', { name: 'Hexagon' }))
    await userEvent.click(screen.getByTestId('agent-identity-continue'))

    expect(screen.getByRole('heading', { name: 'Hey there! I’m Scout. What job will you give me?' })).toBeInTheDocument()
    expect(screen.getByTestId('agent-identity-name-label')).toHaveTextContent('Scout')
    expect(create).toHaveBeenCalledWith({ name: 'Scout', avatar: expect.objectContaining({ shape: 'hexagon' }), requestId: expect.any(String) })
  })

  it('continues on Enter in the name field', async () => {
    render(<Harness />)
    await userEvent.type(screen.getByTestId('agent-identity-name'), 'Scout{Enter}')
    expect(screen.getByTestId('create-agent-form')).toBeVisible()
  })

  it('goes back to the name step from the describe step without unmounting the form', async () => {
    render(<Harness />)
    await userEvent.type(screen.getByTestId('agent-identity-name'), 'Scout{Enter}')
    await userEvent.click(screen.getByTestId('agent-identity-edit'))

    expect(screen.getByTestId('agent-identity-name')).toHaveValue('Scout')
    // Hidden, not gone: a prompt typed there survives the trip back.
    expect(screen.getByTestId('create-agent-form')).not.toBeVisible()

    await userEvent.type(screen.getByTestId('agent-identity-name'), 'y{Enter}')
    expect(rename).toHaveBeenCalledWith({ slug: 'scout', name: 'Scouty' })
    expect(create).toHaveBeenCalledTimes(1)
  })

  it('opens on the describe step, unnamed, for a template handoff', () => {
    handoff.current = { template_slug: 'sales-assistant' }
    render(<Harness />)
    expect(screen.getByTestId('create-agent-form')).toBeVisible()
    expect(formProps.current?.existingAgent).toBeUndefined()
    // Unnamed, the form keeps its roster, whose last tile is the import.
    expect(formProps.current?.importAs).toBeUndefined()
    expect(screen.getByRole('heading', { name: 'Describe your first AI teammate' })).toBeInTheDocument()
  })

  it('still asks for a name when the handoff carries a prompt', () => {
    handoff.current = { prompt: 'Draft my weekly update', template_slug: 'sales-assistant' }
    render(<Harness />)
    expect(screen.getByTestId('agent-identity-step')).toBeInTheDocument()
  })

  it('goes from the job step to add-ons, and creates from there', async () => {
    await toAddons()
    expect(screen.getByRole('heading', { name: 'Want to give me any add-ons? You can always modify later.' })).toBeInTheDocument()
    // The job step's form stays mounted: it holds the prompt the create sends.
    expect(screen.getByTestId('create-agent-form')).not.toBeVisible()

    await userEvent.click(screen.getByTestId('create-agent-finish'))
    expect(formSubmit).toHaveBeenCalledTimes(1)
  })

  it('starts the named agent in the background and skips straight to its empty home', async () => {
    render(<Harness />)
    await userEvent.type(screen.getByTestId('agent-identity-name'), 'Scout{Enter}')
    expect(start).toHaveBeenCalledWith({ slug: 'scout', source: 'warm-start' })
    await userEvent.click(screen.getByTestId('create-agent-skip'))
    expect(navigate).toHaveBeenCalledWith({ to: '/agents/$slug', params: { slug: 'scout-id' }, replace: true })
    expect(formSubmit).not.toHaveBeenCalled()
    expect(create).toHaveBeenCalledTimes(1)
  })
})

describe('CreateAgentChrome: Esc', () => {
  function renderChrome(onClose?: () => void) {
    return render(
      <CreateAgentChrome data-testid="chrome" footer={null} onClose={onClose}>
        <input data-testid="name" />
      </CreateAgentChrome>,
    )
  }

  it('closes the screen, as the X does', async () => {
    const onClose = vi.fn()
    renderChrome(onClose)
    await userEvent.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('closes from the name field too', async () => {
    const onClose = vi.fn()
    renderChrome(onClose)
    await userEvent.type(screen.getByTestId('name'), 'Scout{Escape}')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('leaves Esc to an open dialog or menu', async () => {
    const onClose = vi.fn()
    renderChrome(onClose)
    const menu = document.createElement('div')
    menu.setAttribute('role', 'menu')
    document.body.append(menu)
    await userEvent.keyboard('{Escape}')
    menu.remove()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('does nothing without an X (the onboarding wizard)', async () => {
    renderChrome(undefined)
    expect(screen.queryByTestId('create-agent-close')).toBeNull()
    await userEvent.keyboard('{Escape}')
  })
})
