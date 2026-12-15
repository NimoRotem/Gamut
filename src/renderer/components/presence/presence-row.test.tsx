// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { AgentMember } from '@shared/lib/agent-members-schema'
import type { ApiSession } from '@shared/lib/types/api'
import type { MemberAgent } from '@shared/lib/types/agent-sharing'
import type { PresentPerson } from '@shared/lib/presence/presence-schema'
import { UserAvatar } from '@renderer/components/ui/user-avatar'
import { AVATAR_FACE_KIND_CLASS } from '@renderer/components/ui/user-avatar-stack'
import { DashboardPresenceRow, PresenceRow, SessionPresenceRow } from './presence-row'

const state = vi.hoisted(() => ({
  session: undefined as Partial<ApiSession> | undefined,
  members: [] as AgentMember[],
  memberAgents: [] as MemberAgent[],
  presence: [] as PresentPerson[],
  presenceReads: [] as string[],
  user: {
    isAuthMode: true, isAdmin: false, user: { id: 'maya', name: 'Maya Chen', email: 'maya@example.test' } as { id: string; name: string; email: string; avatarColor?: string } | null,
    canAdminAgent: (_slug: string): boolean => false, agentMemberCount: (_slug: string): number => 4,
  },
  sessionReads: [] as (string | null)[],
  /** Mounts of the hooks that fetch member agents and subscribe to the minute clock. */
  memberAgentReads: 0,
  clockSubscriptions: 0,
}))
vi.mock('@renderer/context/user-context', () => ({ useUser: () => state.user }))
vi.mock('@renderer/hooks/use-sessions', () => ({
  useSession: (id: string | null) => { state.sessionReads.push(id); return { data: id ? state.session : undefined } },
}))
vi.mock('@renderer/hooks/use-agent-members', () => ({ useAgentMembers: () => ({ data: state.members }) }))
vi.mock('@renderer/hooks/use-agent-member-agents', () => ({
  useAgentMemberAgents: () => { state.memberAgentReads++; return state.memberAgents },
}))
const navigate = vi.hoisted(() => vi.fn())
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigate }))
vi.mock('@renderer/hooks/use-minute-clock', () => ({ useMinuteClock: () => { state.clockSubscriptions++ } }))
vi.mock('@renderer/hooks/use-presence', () => ({
  useAgentPresence: (slug: string) => { state.presenceReads.push(slug); return { data: state.presence } },
}))
vi.mock('@renderer/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@renderer/lib/env', () => ({ getApiBaseUrl: () => '' }))
vi.mock('@renderer/components/agents/agent-share-popover', () => ({ AgentSharePopover: ({ trigger }: { trigger: React.ReactNode }) => trigger }))

const profile = (id: string, name: string) => ({ id, name, email: `${id}@example.test`, image: null, avatarColor: 'tonal-blue' as const })
const triage = { slug: 'triage', name: 'Support Triage', avatar: { color: 'tonal-brown', shape: 'triangle' } } as const
const props = { agentSlug: 'revenue', agentName: 'Revenue Analyst', sessionId: 's1' }

/** Their last message: `minutes` ago, as the single-session read gives it. */
const wrote = (messageId: string, minutes: number) => ({ lastMessageId: messageId, lastWroteAt: new Date(Date.now() - minutes * 60_000).toISOString() })

beforeEach(() => {
  navigate.mockClear()
  state.session = {
    id: 's1',
    participants: [
      { ...profile('maya', 'Maya Chen'), ...wrote('m-maya', 1) }, { ...profile('sam', 'Sam Rivera'), ...wrote('m-sam', 5) },
      { ...profile('priya', 'Priya Shah'), ...wrote('m-priya', 180) },
    ],
    agentParticipants: [{ ...triage, ...wrote('m-triage', 60 * 24 * 2) }],
  }
  state.members = [
    { ...profile('maya', 'Maya Chen'), role: 'owner' }, { ...profile('sam', 'Sam Rivera'), role: 'user' },
    { ...profile('priya', 'Priya Shah'), role: 'user' }, { ...profile('nora', 'Nora Patel'), role: 'viewer' },
  ]
  state.memberAgents = []
  state.presence = []
  state.presenceReads = []
  state.user = { isAuthMode: true, isAdmin: false, user: { id: 'maya', name: 'Maya Chen', email: 'maya@example.test' }, canAdminAgent: () => false, agentMemberCount: () => 4 }
  state.sessionReads = []
  state.memberAgentReads = 0
  state.clockSubscriptions = 0
})
afterEach(cleanup)

const row = () => screen.getByTestId('presence-row-session')
/** Someone with this session, another session or a dashboard open. */
const inSession = (id: string, name: string, sessionId = 's1'): PresentPerson => ({ ...profile(id, name), place: { kind: 'session', sessionId } })

describe('SessionPresenceRow', () => {
  it('draws everyone who took part except the viewer, people and agents, as away', () => {
    render(<SessionPresenceRow {...props} />)
    const faces = within(row()).getAllByRole('img', { hidden: true }).map(face => face.getAttribute('aria-label'))
    expect(faces).toEqual(['Sam Rivera', 'Priya Shah'])
    expect(within(row()).getByLabelText('Sam Rivera')).toHaveClass(AVATAR_FACE_KIND_CLASS.away)
    expect(row().querySelector('[data-agent-face="triage"]')).toHaveClass(AVATAR_FACE_KIND_CLASS.away)
    expect(row().querySelector('[data-agent-face="revenue"]')).toBeNull()
  })

  it('says the row in words for a screen reader', () => {
    render(<SessionPresenceRow {...props} />)
    expect(row()).toHaveAccessibleName('Nobody else is here. Took part: Sam Rivera, Priya Shah, Support Triage. Show everyone')
  })

  it('draws who is here in full color and first, and who took part faded', () => {
    state.presence = [inSession('priya', 'Priya Shah'), inSession('nora', 'Nora Patel'), inSession('maya', 'Maya Chen')]
    render(<SessionPresenceRow {...props} />)
    const faces = within(row()).getAllByRole('img', { hidden: true })
    // Here: Priya (wrote) and Nora (a viewer who never wrote). Then Sam, who took part. Never the viewer.
    expect(faces.map(face => face.getAttribute('aria-label'))).toEqual(['Priya Shah', 'Nora Patel', 'Sam Rivera'])
    expect(faces.map(face => face.classList.contains(AVATAR_FACE_KIND_CLASS.away))).toEqual([false, false, true])
    expect(row()).toHaveAccessibleName('Here now: Priya Shah, Nora Patel. Took part: Sam Rivera, Support Triage. Show everyone')
  })

  it('draws each person in their stored color: someone who is here, someone who took part, and the viewer', () => {
    const background = (element: Element) => (element as HTMLElement).style.background
    const fill = (avatarColor: string) => {
      const { container, unmount } = render(<UserAvatar user={{ id: 'sample', name: 'Sample', avatarColor }} />)
      const value = background(container.firstElementChild!)
      unmount()
      return value
    }
    state.session!.participants = [{ ...profile('sam', 'Sam Rivera'), avatarColor: 'tonal-teal', ...wrote('m-sam', 5) }]
    state.presence = [{ ...inSession('nora', 'Nora Patel'), avatarColor: 'tonal-pink' }]
    state.user = { ...state.user, user: { id: 'maya', name: 'Maya Chen', email: 'maya@example.test', avatarColor: 'tonal-orange' } }
    render(<SessionPresenceRow {...props} />)
    expect(within(row()).getAllByRole('img', { hidden: true }).map(background)).toEqual([fill('tonal-pink'), fill('tonal-teal')])
    fireEvent.click(row())
    const you = within(screen.getByTestId('presence-row-session-list')).getByRole('img', { name: 'Maya Chen' })
    expect(background(you)).toBe(fill('tonal-orange'))
  })

  it('draws an agent waiting on this session as here, after the people, in full color', () => {
    const scout = { slug: 'scout', name: 'Scout', avatar: { color: 'tonal-red', shape: 'circle' } } as const
    state.session = { ...state.session, agentsHere: [triage, scout] }
    state.presence = [inSession('priya', 'Priya Shah')]
    render(<SessionPresenceRow {...props} />)
    expect(row()).toHaveAccessibleName('Here now: Priya Shah, Support Triage, Scout. Took part: Sam Rivera. Show everyone')
    expect(row().querySelector('[data-agent-face="triage"]')).not.toHaveClass(AVATAR_FACE_KIND_CLASS.away)
    expect(row().querySelector('[data-agent-face="scout"]')).not.toHaveClass(AVATAR_FACE_KIND_CLASS.away)
    fireEvent.click(row())
    const hereNow = within(screen.getByTestId('presence-row-session-list')).getByRole('region', { name: 'Here now' })
    // A waiting agent's line says why it is here, whether or not it wrote.
    expect(within(hereNow).getAllByRole('listitem').map(item => item.textContent)).toEqual([
      'MCMaya Chen (you)Last wrote 1m agoowner',
      'PSPriya ShahLast wrote 3h agouser',
      'Support TriageWaiting for an answer hereAgent',
      'ScoutWaiting for an answer hereAgent',
    ])
    // Support Triage also wrote here: its row still jumps to its last message.
    expect(within(hereNow).getByRole('button', { name: /Support Triage/ })).toBeInTheDocument()
  })

  it('counts only people in this session as here', () => {
    state.presence = [inSession('sam', 'Sam Rivera', 'another-session'), { ...profile('priya', 'Priya Shah'), place: { kind: 'dashboard', dashboardSlug: 'q3' } }]
    render(<SessionPresenceRow {...props} />)
    expect(row()).toHaveAccessibleName('Nobody else is here. Took part: Sam Rivera, Priya Shah, Support Triage. Show everyone')
  })

  it('shows the row for someone who is here in a session nobody else wrote in', () => {
    state.session = { id: 's1', participants: [{ ...profile('maya', 'Maya Chen'), ...wrote('m-maya', 1) }], agentParticipants: [] }
    state.presence = [inSession('nora', 'Nora Patel')]
    render(<SessionPresenceRow {...props} />)
    expect(row()).toHaveAccessibleName('Here now: Nora Patel. Show everyone')
  })

  it('lists here now, took part and has access, each person once', () => {
    state.presence = [inSession('priya', 'Priya Shah')]
    render(<SessionPresenceRow {...props} />)
    fireEvent.click(row())
    const list = screen.getByTestId('presence-row-session-list')
    // The viewer is here by looking, whether or not the read names them yet.
    expect(within(within(list).getByRole('region', { name: 'Here now' })).getAllByRole('listitem').map(item => item.textContent)).toEqual([
      'MCMaya Chen (you)Last wrote 1m agoowner',
      'PSPriya ShahLast wrote 3h agouser',
    ])
    const tookPart = within(list).getByRole('region', { name: 'Took part' })
    expect(within(tookPart).getAllByRole('listitem').map(item => item.textContent)).toEqual([
      'SRSam RiveraLast wrote 5m agouser',
      'Support TriageLast wrote 2d agoAgent',
    ])
    const hasAccess = within(list).getByRole('region', { name: 'Has access' })
    expect(within(hasAccess).getAllByRole('listitem').map(item => item.textContent)).toEqual(['NPNora PatelHas not written hereviewer'])
  })

  it('reads the presence of this agent, and only when the row can show', () => {
    render(<SessionPresenceRow {...props} />)
    expect(state.presenceReads.at(-1)).toBe('revenue')
  })

  it('opens a list with who took part and who has access', () => {
    render(<SessionPresenceRow {...props} />)
    fireEvent.click(row())
    const list = screen.getByTestId('presence-row-session-list')
    const tookPart = within(list).getByRole('region', { name: 'Took part' })
    expect(within(tookPart).getAllByRole('listitem').map(item => item.textContent)).toEqual([
      'SRSam RiveraLast wrote 5m agouser',
      'PSPriya ShahLast wrote 3h agouser',
      'Support TriageLast wrote 2d agoAgent',
    ])
    const hasAccess = within(list).getByRole('region', { name: 'Has access' })
    expect(within(hasAccess).getAllByRole('listitem').map(item => item.textContent)).toEqual(['NPNora PatelHas not written hereviewer'])
  })

  it('goes to a person\'s last message, keeping the rest of the URL, and closes the list', () => {
    render(<SessionPresenceRow {...props} />)
    fireEvent.click(row())
    const sam = screen.getByRole('button', { name: 'Sam Rivera. Last wrote 5m ago. Go to their last message' })
    fireEvent.click(sam)

    expect(navigate).toHaveBeenCalledTimes(1)
    const { to, search } = navigate.mock.calls[0]![0] as { to: string; search: (prev: Record<string, unknown>) => unknown }
    // No history entry of its own: Back must not land on the same page.
    expect(navigate.mock.calls[0]![0]).toMatchObject({ replace: true })
    expect(to).toBe('.')
    expect(search({ tab: 'files' })).toEqual({ tab: 'files', message: 'm-sam' })
    expect(screen.queryByTestId('presence-row-session-list')).toBeNull()
  })

  it('goes to another agent\'s last message too', () => {
    render(<SessionPresenceRow {...props} />)
    fireEvent.click(row())
    fireEvent.click(screen.getByTestId('presence-row-session-jump-agent:triage'))
    const { search } = navigate.mock.calls[0]![0] as { search: (prev: Record<string, unknown>) => unknown }
    expect(search({})).toEqual({ message: 'm-triage' })
  })

  it('offers no jump for someone who has access and never wrote', () => {
    render(<SessionPresenceRow {...props} />)
    fireEvent.click(row())
    const hasAccess = screen.getByRole('region', { name: 'Has access' })
    expect(within(hasAccess).queryByRole('button', { name: /Go to their last message/ })).toBeNull()
  })

  it('lists an agent that has access and never wrote under has access', () => {
    state.memberAgents = [{ slug: 'scout', name: 'Scout', avatar: { color: 'tonal-red', shape: 'circle' }, role: 'viewer', readDecision: 'allow' }]
    render(<SessionPresenceRow {...props} />)
    fireEvent.click(row())
    expect(within(screen.getByRole('region', { name: 'Has access' })).getByText('Scout')).toBeVisible()
  })

  it('folds faces past the fifth circle into a count of the faces not drawn', () => {
    state.session!.participants = Array.from({ length: 8 }, (_, i) => profile(`p${i}`, `Person ${i}`))
    state.session!.agentParticipants = []
    render(<SessionPresenceRow {...props} />)
    expect(within(row()).getAllByRole('img', { hidden: true })).toHaveLength(4)
    expect(screen.getByTestId('presence-row-session-count')).toHaveTextContent('+4')
    expect(row()).toHaveAccessibleName('Nobody else is here. Took part: Person 0, Person 1, Person 2 and 5 more. Show everyone')
  })

  it.each([
    { name: 'owner', isAdmin: false, owns: true, canInvite: true },
    { name: 'admin', isAdmin: true, owns: false, canInvite: true },
    { name: 'member', isAdmin: false, owns: false, canInvite: false },
  ])('offers Invite to an $name: $canInvite', ({ isAdmin, owns, canInvite }) => {
    state.user = { ...state.user, isAdmin, canAdminAgent: () => owns }
    render(<SessionPresenceRow {...props} />)
    fireEvent.click(row())
    expect(!!screen.queryByTestId('presence-row-session-invite')).toBe(canInvite)
  })

  it('draws nothing when only the viewer has written', () => {
    state.session = { id: 's1', participants: [profile('maya', 'Maya Chen')], agentParticipants: [] }
    render(<SessionPresenceRow {...props} />)
    expect(screen.queryByTestId('presence-row-session')).toBeNull()
  })

  it.each([
    ['outside auth mode', { isAuthMode: false }],
    ['for an agent only one person can open', { agentMemberCount: () => 1 }],
  ])('draws nothing and reads nothing %s', (_name, change) => {
    state.user = { ...state.user, ...change }
    render(<SessionPresenceRow {...props} />)
    expect(screen.queryByTestId('presence-row-session')).toBeNull()
    // Not one hook that fetches or ticks is mounted: no session read, no
    // member-agents request (it has no `enabled` flag), no presence read, no
    // minute clock.
    expect(state.sessionReads).toEqual([])
    expect(state.memberAgentReads).toBe(0)
    expect(state.presenceReads).toEqual([])
    expect(state.clockSubscriptions).toBe(0)
  })

  it('reads where the row can show, and keeps time only while the list is open', () => {
    render(<SessionPresenceRow {...props} />)
    expect(state.sessionReads).toContain('s1')
    expect(state.memberAgentReads).toBeGreaterThan(0)
    expect(state.presenceReads).toContain('revenue')
    // "Last wrote 5m ago" is in the list only: a closed row does not re-render every minute.
    expect(state.clockSubscriptions).toBe(0)
    fireEvent.click(row())
    expect(state.clockSubscriptions).toBeGreaterThan(0)
  })
})

describe('DashboardPresenceRow', () => {
  const dashboard = { agentSlug: 'revenue', agentName: 'Revenue Analyst', dashboardSlug: 'q3' }
  const onDashboard = (id: string, name: string, dashboardSlug = 'q3'): PresentPerson => ({ ...profile(id, name), place: { kind: 'dashboard', dashboardSlug } })

  it('draws the other people who have this dashboard open, in full color', () => {
    state.presence = [onDashboard('sam', 'Sam Rivera'), onDashboard('nora', 'Nora Patel', 'another'), inSession('priya', 'Priya Shah'), onDashboard('maya', 'Maya Chen')]
    render(<DashboardPresenceRow {...dashboard} />)
    const trigger = screen.getByTestId('presence-row-dashboard')
    const faces = within(trigger).getAllByRole('img', { hidden: true })
    expect(faces.map(face => face.getAttribute('aria-label'))).toEqual(['Sam Rivera'])
    expect(faces[0]).not.toHaveClass(AVATAR_FACE_KIND_CLASS.away)
    expect(trigger).toHaveAccessibleName('Here now: Sam Rivera. Show everyone')
  })

  it('lists who is here and who has access, with no took part group and no last-wrote line', () => {
    state.presence = [onDashboard('sam', 'Sam Rivera')]
    render(<DashboardPresenceRow {...dashboard} />)
    fireEvent.click(screen.getByTestId('presence-row-dashboard'))
    const list = screen.getByTestId('presence-row-dashboard-list')
    expect(list).toHaveAccessibleName('People in this dashboard')
    expect(within(within(list).getByRole('region', { name: 'Here now' })).getAllByRole('listitem').map(item => item.textContent)).toEqual([
      'MCMaya Chen (you)maya@example.testowner',
      'SRSam Riverasam@example.testuser',
    ])
    expect(within(list).queryByRole('region', { name: 'Took part' })).toBeNull()
    expect(within(within(list).getByRole('region', { name: 'Has access' })).getAllByRole('listitem').map(item => item.textContent)).toEqual([
      'PSPriya Shahpriya@example.testuser',
      'NPNora Patelnora@example.testviewer',
    ])
    expect(within(list).queryByRole('button', { name: /Go to their last message/ })).toBeNull()
  })

  it('says what an agent with access is, not that it never wrote: a dashboard has no messages', () => {
    state.presence = [onDashboard('sam', 'Sam Rivera')]
    state.memberAgents = [{ slug: 'scout', name: 'Scout', avatar: { color: 'tonal-red', shape: 'circle' }, role: 'viewer', readDecision: 'allow' }]
    render(<DashboardPresenceRow {...dashboard} />)
    fireEvent.click(screen.getByTestId('presence-row-dashboard'))
    const hasAccess = within(screen.getByTestId('presence-row-dashboard-list')).getByRole('region', { name: 'Has access' })
    expect(within(hasAccess).getAllByRole('listitem').at(-1)?.textContent).toBe('ScoutHas access to this agentAgent')
  })

  it('draws nothing when nobody else has the dashboard open', () => {
    state.presence = [onDashboard('maya', 'Maya Chen'), inSession('sam', 'Sam Rivera')]
    render(<DashboardPresenceRow {...dashboard} />)
    expect(screen.queryByTestId('presence-row-dashboard')).toBeNull()
  })

  it('draws nothing and reads nothing for an agent only one person can open', () => {
    state.user = { ...state.user, agentMemberCount: () => 1 }
    state.presence = [onDashboard('sam', 'Sam Rivera')]
    render(<DashboardPresenceRow {...dashboard} />)
    expect(screen.queryByTestId('presence-row-dashboard')).toBeNull()
    expect(state.presenceReads).toEqual([])
    expect(state.memberAgentReads).toBe(0)
  })

  it('does not keep the minute clock, even with the list open: a dashboard has no "last wrote" line', () => {
    state.presence = [onDashboard('sam', 'Sam Rivera')]
    render(<DashboardPresenceRow {...dashboard} />)
    fireEvent.click(screen.getByTestId('presence-row-dashboard'))
    expect(screen.getByTestId('presence-row-dashboard-list')).toBeInTheDocument()
    expect(state.clockSubscriptions).toBe(0)
  })
})

describe('PresenceRow', () => {
  /** A row on agent home: the session's fields from the list, who is here from one read for the whole list. */
  const onAgentHome = (overrides: Partial<Parameters<typeof PresenceRow>[0]> = {}) => (
    <PresenceRow
      agentSlug="revenue" agentName="Revenue Analyst" place={{ kind: 'session', sessionId: 's1' }}
      here={[]} wrote={{ people: state.session!.participants!, agents: state.session!.agentParticipants! }}
      size="sm" onItsOwnPage={false} testId="presence-row-session-s1"
      {...overrides}
    />
  )
  const smallRow = () => screen.getByTestId('presence-row-session-s1')
  const faces = () => within(smallRow()).getAllByRole('img', { hidden: true })

  it.each([
    { size: 'md' as const, face: '24px' },
    { size: 'sm' as const, face: '18px' },
  ])('draws the same faces at $size, each $face wide', ({ size, face }) => {
    render(onAgentHome({ size, here: [profile('nora', 'Nora Patel')], wrote: { people: state.session!.participants!.slice(0, 2), agents: [] } }))
    expect(faces().map(element => element.getAttribute('aria-label'))).toEqual(['Nora Patel', 'Maya Chen', 'Sam Rivera'])
    expect(faces().map(element => (element as HTMLElement).style.width)).toEqual([face, face, face])
  })

  it.each(['md', 'sm'] as const)('opens the same list at %s', (size) => {
    render(onAgentHome({ size, here: [profile('nora', 'Nora Patel')] }))
    fireEvent.click(smallRow())
    const list = screen.getByTestId('presence-row-session-s1-list')
    expect(within(list).getAllByRole('region').map(region => region.getAttribute('aria-label'))).toEqual(['Here now', 'Took part'])
  })

  it('away from the place, draws the viewer like anyone else: faded when they are not here, and says nobody is here', () => {
    render(onAgentHome())
    expect(faces().map(element => [element.getAttribute('aria-label'), element.classList.contains(AVATAR_FACE_KIND_CLASS.away)])).toEqual([
      ['Maya Chen', true], ['Sam Rivera', true], ['Priya Shah', true],
    ])
    expect(smallRow()).toHaveAccessibleName('Nobody is here. Took part: Maya Chen, Sam Rivera, Priya Shah and 1 more. Show everyone')
  })

  it('away from the place, draws who is here first and in full color, the viewer too when another tab of theirs is there', () => {
    render(onAgentHome({ here: [profile('maya', 'Maya Chen'), profile('nora', 'Nora Patel')], wrote: { people: state.session!.participants!, agents: [] } }))
    expect(faces().map(element => [element.getAttribute('aria-label'), element.classList.contains(AVATAR_FACE_KIND_CLASS.away)])).toEqual([
      ['Maya Chen', false], ['Nora Patel', false], ['Sam Rivera', true], ['Priya Shah', true],
    ])
    expect(smallRow()).toHaveAccessibleName('Here now: Maya Chen, Nora Patel. Took part: Sam Rivera, Priya Shah. Show everyone')
  })

  it('leaves out an empty here now group away from the place', () => {
    render(onAgentHome())
    fireEvent.click(smallRow())
    expect(within(screen.getByTestId('presence-row-session-s1-list')).queryByRole('region', { name: 'Here now' })).toBeNull()
  })

  it('draws nothing for a session nobody wrote in and nobody is in', () => {
    render(onAgentHome({ wrote: { people: [], agents: [] } }))
    expect(screen.queryByTestId('presence-row-session-s1')).toBeNull()
  })

  it('reads neither the session nor presence: the caller hands both in', () => {
    render(onAgentHome())
    expect(state.sessionReads).toEqual([])
    expect(state.presenceReads).toEqual([])
  })

  it('keeps clicks and Enter on the faces and in the list from reaching what it stands in', () => {
    const outer = { click: vi.fn(), key: vi.fn(), menu: vi.fn() }
    render(
      // A clickable session row, as on agent home.
      <div role="button" tabIndex={0} onClick={outer.click} onKeyDown={outer.key} onContextMenu={outer.menu}>
        {onAgentHome()}
      </div>,
    )
    fireEvent.click(smallRow())
    fireEvent.keyDown(smallRow(), { key: 'Enter' })
    const list = screen.getByTestId('presence-row-session-s1-list')
    fireEvent.contextMenu(list)
    fireEvent.keyDown(within(list).getByTestId('presence-row-session-s1-jump-user:sam'), { key: ' ' })
    fireEvent.click(within(list).getByTestId('presence-row-session-s1-jump-user:sam'))
    expect(outer.click).not.toHaveBeenCalled()
    expect(outer.key).not.toHaveBeenCalled()
    expect(outer.menu).not.toHaveBeenCalled()
  })

  it('lets Escape through, so the list can close', () => {
    const key = vi.fn()
    render(<div role="button" tabIndex={0} onKeyDown={key}>{onAgentHome()}</div>)
    fireEvent.keyDown(smallRow(), { key: 'Escape' })
    expect(key).toHaveBeenCalled()
  })

  it('away from the place, a jump opens the session at that message, as a step of its own', () => {
    render(onAgentHome())
    fireEvent.click(smallRow())
    fireEvent.click(screen.getByTestId('presence-row-session-s1-jump-agent:triage'))
    expect(navigate).toHaveBeenCalledTimes(1)
    expect(navigate.mock.calls[0]![0]).toEqual({
      to: '/agents/$slug/sessions/$sessionId', params: { slug: 'revenue', sessionId: 's1' }, search: { message: 'm-triage' },
    })
  })
})
