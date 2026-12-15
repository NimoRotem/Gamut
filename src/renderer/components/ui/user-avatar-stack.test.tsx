// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { render } from '@testing-library/react'
import type { MemberAgent } from '@shared/lib/types/agent-sharing'
import { AVATAR_FACE_KIND_CLASS, UserAvatarStack, type AvatarFaceKind } from './user-avatar-stack'

const person = { id: 'u1', name: 'Ada Lovelace', email: 'ada@example.com' }
const agent = (slug: string, color: MemberAgent['avatar']['color'], shape: MemberAgent['avatar']['shape']): MemberAgent => (
  { slug, name: slug, avatar: { color, shape }, role: 'user', readDecision: 'allow' }
)

describe('UserAvatarStack', () => {
  it('shows an agent as its orb on a round ground of its own rim colour', () => {
    const { container } = render(<UserAvatarStack users={[person]} agents={[agent('scout', 'tonal-cobalt', 'diamond')]} />)
    const face = container.querySelector<HTMLElement>('[data-agent-face="scout"]')!
    expect(face).toHaveClass('rounded-full')
    // Cobalt's rim (#1834DE) at 50%, so the sidebar shows through.
    expect(face.style.background).toBe('rgba(24, 52, 222, 0.5)')
    expect(face.style.width).toBe('18px')
    // The orb keeps its own colour and shape, smaller so its corners stay inside the circle.
    const orb = face.querySelector<HTMLElement>('[data-avatar-orb]')!
    expect(orb.dataset.avatarOrb).toBe('tonal-cobalt')
    expect(orb.dataset.avatarShape).toBe('diamond')
    expect(orb.style.width).toBe('13px')
  })

  it('leaves people as they are, ahead of the agents', () => {
    const { container } = render(<UserAvatarStack users={[person]} agents={[agent('scout', 'tonal-red', 'hexagon')]} />)
    const faces = [...container.firstElementChild!.children]
    expect(faces[0]).toHaveAttribute('aria-label', 'Ada Lovelace')
    expect(faces[0]).not.toHaveAttribute('data-agent-face')
    expect(faces[1]).toHaveAttribute('data-agent-face', 'scout')
  })

  it('keeps present people ahead of waiting agents when presence faces overflow', () => {
    const people = ['Ann', 'Bob', 'Cal', 'Dee'].map(name => ({ id: name, name }))
    const { container } = render(<UserAvatarStack users={people} agents={[agent('scout', 'tonal-red', 'circle')]} presentPeopleFirst kindOf={() => 'here'} maxFaces={4} />)
    expect([...container.firstElementChild!.children].slice(0, 3).map(face => face.getAttribute('aria-label'))).toEqual(['Ann', 'Bob', 'Cal'])
  })

  it('cuts the next face out of an agent\'s ground, as it does a person\'s', () => {
    const { container } = render(<UserAvatarStack users={[]} agents={[agent('a', 'tonal-red', 'circle'), agent('b', 'tonal-black', 'arch')]} />)
    const [first, last] = [...container.querySelectorAll<HTMLElement>('[data-agent-face]')]
    expect(first.style.maskImage).toContain('radial-gradient')
    expect(last.style.maskImage).toBe('')
  })

  describe('the count circle', () => {
    const people = Array.from({ length: 8 }, (_, i) => ({ id: `u${i}`, name: `Person ${i}` }))
    const circle = (container: HTMLElement) => container.querySelector('[data-testid="more"]')

    it('says how many are not drawn, with a plus sign, and in words for a tooltip', () => {
      const { container, getAllByRole } = render(<UserAvatarStack users={people} maxFaces={5} overflowTestId="more" />)
      // Eight people at five circles: four faces and "+4", never the total.
      expect(getAllByRole('img', { hidden: true })).toHaveLength(4)
      expect(circle(container)).toHaveTextContent(/^\+4$/)
      expect(circle(container)).toHaveAttribute('title', '4 more')
      expect(circle(container)).toHaveAttribute('aria-label', '4 more')
    })

    it('counts people the stack stands for and was not handed', () => {
      const { container } = render(<UserAvatarStack users={people.slice(0, 4)} count={13} maxFaces={4} overflowTestId="more" />)
      expect(circle(container)).toHaveTextContent(/^\+10$/)
    })

    it('is the bare count, with no "more", when no face is drawn', () => {
      // A caller that knows the count before it has the people (members still
      // loading, or the read failed): "+3" would be three more than nobody.
      const { container, queryAllByRole } = render(<UserAvatarStack users={[]} count={3} overflowTestId="more" />)
      expect(queryAllByRole('img', { hidden: true })).toHaveLength(0)
      expect(circle(container)).toHaveTextContent(/^3$/)
      expect(circle(container)).not.toHaveAttribute('title')
      expect(circle(container)).not.toHaveAttribute('aria-label')
    })

    it('is the bare count when one circle is all the room there is', () => {
      const { container } = render(<UserAvatarStack users={people} maxFaces={1} overflowTestId="more" />)
      expect(circle(container)).toHaveTextContent(/^8$/)
      expect(circle(container)).not.toHaveAttribute('title')
    })

    it('is not drawn when everyone fits', () => {
      const { container, getAllByRole } = render(<UserAvatarStack users={people.slice(0, 5)} maxFaces={5} overflowTestId="more" />)
      expect(getAllByRole('img', { hidden: true })).toHaveLength(5)
      expect(circle(container)).toBeNull()
    })
  })

  describe('face kinds', () => {
    const people = [{ id: 'u1', name: 'Ada' }, { id: 'u2', name: 'Bo' }, { id: 'u3', name: 'Cy' }]
    const kinds = (here: string[]) => (face: { userId: string } | { agentSlug: string }): AvatarFaceKind =>
      here.includes('userId' in face ? face.userId : face.agentSlug) ? 'here' : 'away'
    const faded = AVATAR_FACE_KIND_CLASS.away

    it('fades a face that is away and leaves one that is here in full color', () => {
      const { getByLabelText } = render(<UserAvatarStack users={people} kindOf={kinds(['u2'])} />)
      expect(getByLabelText('Bo')).not.toHaveClass(faded)
      expect(getByLabelText('Ada')).toHaveClass(faded)
    })

    it('puts the faces that are here first, keeping the given order within each kind', () => {
      const { container } = render(<UserAvatarStack users={people} agents={[agent('scout', 'tonal-red', 'circle')]} kindOf={kinds(['u3', 'scout'])} />)
      const order = [...container.firstElementChild!.children].map(face => face.getAttribute('aria-label') ?? face.getAttribute('data-agent-face'))
      // People and agents alternate (Ada, scout, Bo, Cy) before the here-first cut.
      expect(order).toEqual(['scout', 'Cy', 'Ada', 'Bo'])
    })

    it('fades an agent that is away like a person', () => {
      const { container } = render(<UserAvatarStack users={[]} agents={[agent('scout', 'tonal-red', 'circle')]} kindOf={kinds([])} />)
      expect(container.querySelector('[data-agent-face="scout"]')).toHaveClass(faded)
    })

    it('keeps someone who is here out of the overflow circle', () => {
      const { container, queryByLabelText } = render(<UserAvatarStack users={people} maxFaces={2} kindOf={kinds(['u3'])} overflowTestId="more" />)
      expect(queryByLabelText('Cy')).toBeInTheDocument()
      expect(queryByLabelText('Ada')).not.toBeInTheDocument()
      // Three people, one face drawn: the circle counts the two that are not.
      expect(container.querySelector('[data-testid="more"]')).toHaveTextContent('+2')
    })

    it('draws every face plain when no kind is given', () => {
      const { getByLabelText } = render(<UserAvatarStack users={people} />)
      expect(getByLabelText('Ada').className).not.toContain('opacity-')
    })
  })
})
