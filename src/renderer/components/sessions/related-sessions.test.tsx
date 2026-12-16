// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AVATAR_FACE_KIND_CLASS } from '@renderer/components/ui/user-avatar-stack'
import { RelatedSessions, type SessionItem } from './related-sessions'

vi.mock('@renderer/router/use-route-location', () => ({ useRouteLocation: () => ({}) }))
const navigate = vi.hoisted(() => vi.fn())
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigate }))
vi.mock('./session-context-menu', () => ({ SessionContextMenu: ({ children }: { children: unknown }) => children }))
// The rows' presence rows: everything they need comes from the list, so a read
// of the session or of presence from a row is a request per row.
const reads = vi.hoisted(() => ({ session: 0, presence: 0 }))
vi.mock('@renderer/hooks/use-sessions', () => ({ useSession: () => { reads.session++; return { data: undefined } } }))
vi.mock('@renderer/hooks/use-presence', () => ({ useAgentPresence: () => { reads.presence++; return { data: [] } } }))
vi.mock('@renderer/context/user-context', () => ({
  useUser: () => ({ isAuthMode: true, isAdmin: false, user: { id: 'u9', name: 'Viewer', email: 'v@example.test' }, canAdminAgent: () => false, agentMemberCount: () => 3 }),
}))
vi.mock('@renderer/hooks/use-agent-members', () => ({ useAgentMembers: () => ({ data: [] }) }))
vi.mock('@renderer/hooks/use-agent-member-agents', () => ({ useAgentMemberAgents: () => [] }))
vi.mock('@renderer/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@renderer/lib/env', () => ({ getApiBaseUrl: () => '' }))

afterEach(cleanup)

const sessions: SessionItem[] = Array.from({ length: 11 }, (_, i) => ({
  id: `${i + 1}`, name: `Chat ${i + 1}`, createdAt: new Date(Date.UTC(2026, 9, 27, 12 - i)).toISOString(),
}))
const formatDate = (date: string) => date
const rows = () => screen.queryAllByText(/^(Chat|Waiting) /).map((row) => row.textContent)

describe('RelatedSessions', () => {
  it('sorts before capping the preview and keeps waiting first when expanded', () => {
    const all = [...sessions, { id: 'waiting', name: 'Waiting run', createdAt: '2026-10-01', isAwaitingInput: true }]
    const { rerender } = render(<RelatedSessions sessions={all} formatDate={formatDate} awaitingFirst limit={3} pageSize={3} />)
    expect(rows()).toEqual(['Waiting run', 'Chat 1', 'Chat 2'])
    expect(screen.queryByText(/^Page /)).toBeNull()
    rerender(<RelatedSessions sessions={all} formatDate={formatDate} awaitingFirst pageSize={5} />)
    expect(rows()).toEqual(['Waiting run', 'Chat 1', 'Chat 2', 'Chat 3', 'Chat 4'])
    expect(screen.getByText('Page 1 of 3')).toBeInTheDocument()
  })

  it('clamps the page when the last page is removed and resets on a page-size change', async () => {
    const { rerender } = render(<RelatedSessions sessions={sessions} formatDate={formatDate} pageSize={5} />)
    await userEvent.click(screen.getByRole('button', { name: 'Next page' }))
    await userEvent.click(screen.getByRole('button', { name: 'Next page' }))
    expect(rows()).toEqual(['Chat 11'])
    rerender(<RelatedSessions sessions={sessions.slice(0, 10)} formatDate={formatDate} pageSize={5} />)
    expect(screen.getByText('Page 2 of 2')).toBeInTheDocument()
    expect(rows()).toEqual(['Chat 6', 'Chat 7', 'Chat 8', 'Chat 9', 'Chat 10'])
    rerender(<RelatedSessions sessions={sessions} formatDate={formatDate} pageSize={3} limit={3} />)
    expect(rows()).toEqual(['Chat 1', 'Chat 2', 'Chat 3'])
    expect(screen.queryByText(/^Page /)).toBeNull()
  })

  it('resets on external search or sort changes while retaining normal activity order by default', async () => {
    const all = sessions.map((session, index) => ({ ...session, isAwaitingInput: index === 10 }))
    const { rerender } = render(<RelatedSessions sessions={all} formatDate={formatDate} pageSize={5} />)
    expect(rows()).toEqual(['Chat 1', 'Chat 2', 'Chat 3', 'Chat 4', 'Chat 5'])
    await userEvent.click(screen.getByRole('button', { name: 'Next page' }))
    rerender(<RelatedSessions sessions={all} formatDate={formatDate} pageSize={5} sortOrder="oldest" />)
    expect(screen.getByText('Page 1 of 3')).toBeInTheDocument()
    expect(rows()[0]).toBe('Chat 11')
    await userEvent.click(screen.getByRole('button', { name: 'Next page' }))
    rerender(<RelatedSessions sessions={all} formatDate={formatDate} pageSize={5} searchQuery="Chat 1" />)
    // Search highlights split the name into spans; assert the accessible row names.
    expect(screen.getAllByRole('button', { name: /Chat / })).toHaveLength(3)
    expect(screen.queryByText(/^Page /)).toBeNull()
  })

  const ann = { id: 'u1', name: 'Ann Lee', email: 'ann@example.test' }
  const bob = { id: 'u2', name: 'Bob Roy', email: 'bob@example.test' }
  const cy = { id: 'u3', name: 'Cy Park', email: 'cy@example.test' }
  const triage = { slug: 'triage', name: 'Support Triage', avatar: { color: 'tonal-brown', shape: 'triangle' } } as const
  const shared: SessionItem[] = [
    { id: 'a', name: 'Chat A', createdAt: '2026-10-02', participants: [{ ...ann, lastWroteAt: '2026-10-02T10:00:00.000Z', lastMessageId: 'm-ann' }, bob], agentParticipants: [triage] },
    { id: 'b', name: 'Chat B', createdAt: '2026-10-01' },
  ]
  const presence = (here: [string, typeof ann[]][] = []) => ({ agentName: 'Agent A', peopleHereBySession: new Map(here) })
  /** A row's faces, in the order drawn, with whether each is faded. */
  const drawn = (sessionId: string) => [...screen.getByTestId(`presence-row-session-${sessionId}`).querySelectorAll('[role="img"], [data-agent-face]')]
    .map(face => [face.getAttribute('aria-label') ?? face.getAttribute('data-agent-face'), face.classList.contains(AVATAR_FACE_KIND_CLASS.away)])

  it('draws who took part only when asked, faded while nobody is here, and names them', () => {
    const { rerender } = render(<RelatedSessions sessions={shared} formatDate={formatDate} agentSlug="agent-a" />)
    expect(screen.queryByTestId('presence-row-session-a')).toBeNull()

    rerender(<RelatedSessions sessions={shared} formatDate={formatDate} agentSlug="agent-a" presence={presence()} />)
    // Nobody is in the session: everyone who wrote is away, as in the session's header. Other agents too.
    expect(drawn('a')).toEqual([['Ann Lee', true], ['triage', true], ['Bob Roy', true]])
    expect(screen.getByTestId('presence-row-session-a')).toHaveAccessibleName('Nobody is here. Took part: Ann Lee, Bob Roy, Support Triage. Show everyone')
    expect(screen.queryByTestId('presence-row-session-b')).toBeNull()
  })

  it('draws who has the session open now first and in full color, once, whether or not they wrote', () => {
    render(<RelatedSessions sessions={shared} formatDate={formatDate} agentSlug="agent-a" presence={presence([['a', [bob, cy]], ['b', [cy]], ['not-on-this-page', [ann]]])} />)
    // Bob wrote and is here: drawn once, as here. Cy never wrote.
    expect(drawn('a')).toEqual([['Bob Roy', false], ['Cy Park', false], ['triage', true], ['Ann Lee', true]])
    expect(screen.getByTestId('presence-row-session-a')).toHaveAccessibleName('Here now: Bob Roy, Cy Park. Took part: Ann Lee, Support Triage. Show everyone')
    // A session nobody wrote in still shows who is in it.
    expect(drawn('b')).toEqual([['Cy Park', false]])
  })

  it('draws the agents waiting on a session as here, after the people, as its header does', async () => {
    const scout = { slug: 'scout', name: 'Scout', avatar: { color: 'tonal-red', shape: 'circle' } } as const
    const waitedOn: SessionItem[] = [{ ...shared[0]!, agentsHere: [triage, scout] }, { ...shared[1]!, agentsHere: [scout] }]
    render(<RelatedSessions sessions={waitedOn} formatDate={formatDate} agentSlug="agent-a" presence={presence([['a', [bob, cy]]])} />)
    // Triage wrote and waits: drawn once, as here, after the people.
    expect(drawn('a')).toEqual([['Bob Roy', false], ['Cy Park', false], ['triage', false]])
    expect(screen.getByTestId('presence-row-session-a')).toHaveAccessibleName('Here now: Bob Roy, Cy Park, Support Triage and 1 more. Took part: Ann Lee. Show everyone')
    // A session only an agent waits on still shows the row.
    expect(drawn('b')).toEqual([['scout', false]])
    await userEvent.click(screen.getByTestId('presence-row-session-a'))
    const hereNow = within(screen.getByTestId('presence-row-session-a-list')).getByRole('region', { name: 'Here now' })
    expect(within(hereNow).getAllByRole('listitem').map(item => item.textContent)).toEqual(expect.arrayContaining([
      expect.stringContaining('Support TriageWaiting for an answer here'),
      expect.stringContaining('ScoutWaiting for an answer here'),
    ]))
  })

  it('opens the list from the faces without opening the session, and asks the server nothing per row', async () => {
    navigate.mockClear()
    render(<RelatedSessions sessions={shared} formatDate={formatDate} agentSlug="agent-a" presence={presence([['a', [cy]]])} />)
    await userEvent.click(screen.getByTestId('presence-row-session-a'))
    const list = screen.getByTestId('presence-row-session-a-list')
    expect(within(list).getByRole('region', { name: 'Here now' })).toHaveTextContent('Cy Park')
    expect(navigate).not.toHaveBeenCalled()
    // The row itself still opens the session.
    await userEvent.click(screen.getByText('Chat B'))
    expect(navigate).toHaveBeenCalledWith({ to: '/agents/$slug/sessions/$sessionId', params: { slug: 'agent-a', sessionId: 'b' } })
    expect(reads.session).toBe(0)
    expect(reads.presence).toBe(0)
  })

  it('goes from the list to someone\'s last message in that session, and only there', async () => {
    navigate.mockClear()
    render(<RelatedSessions sessions={shared} formatDate={formatDate} agentSlug="agent-a" presence={presence()} />)
    await userEvent.click(screen.getByTestId('presence-row-session-a'))
    await userEvent.click(screen.getByTestId('presence-row-session-a-jump-user:u1'))
    expect(navigate).toHaveBeenCalledTimes(1)
    expect(navigate).toHaveBeenCalledWith({ to: '/agents/$slug/sessions/$sessionId', params: { slug: 'agent-a', sessionId: 'a' }, search: { message: 'm-ann' } })
  })
})
