// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import type { TypingUser } from '@renderer/lib/typing-users'
import { TypingAnnouncement, TypingBubble } from './typing-bubble'

const people: TypingUser[] = [
  { id: 'sam', name: 'Sam Rivera' },
  { id: 'leo', name: 'Leo Park' },
  { id: 'priya', name: 'Priya Shah' },
  { id: 'nora', name: 'Nora Patel' },
  { id: 'omar', name: 'Omar Haddad' },
]

const faces = () => screen.queryAllByRole('img', { hidden: true }).map((face) => face.getAttribute('aria-label'))

describe('TypingBubble', () => {
  it('draws nothing when nobody is typing', () => {
    const { container } = render(<TypingBubble typingUsers={[]} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('draws one bubble with three dots and the typist beside it', () => {
    render(<TypingBubble typingUsers={people.slice(0, 1)} />)
    expect(screen.getAllByTestId('typing-indicator')).toHaveLength(1)
    expect(screen.getAllByTestId('typing-dot')).toHaveLength(3)
    expect(faces()).toEqual(['Sam Rivera'])
    expect(screen.queryByTestId('typing-more')).not.toBeInTheDocument()
  })

  it('draws three typists as three faces, in the order they started, in one bubble', () => {
    render(<TypingBubble typingUsers={people.slice(0, 3)} />)
    expect(screen.getAllByTestId('typing-indicator')).toHaveLength(1)
    expect(faces()).toEqual(['Sam Rivera', 'Leo Park', 'Priya Shah'])
    expect(screen.queryByTestId('typing-more')).not.toBeInTheDocument()
  })

  it('draws five typists as two faces and the count of the people not drawn', () => {
    render(<TypingBubble typingUsers={people} />)
    expect(faces()).toEqual(['Sam Rivera', 'Leo Park'])
    // Three circles at most: "+3" is the three people with no face, never the total.
    expect(screen.getByTestId('typing-more')).toHaveTextContent(/^\+3$/)
  })

  it('names the typists in neutral text, never in a person\'s color', () => {
    render(<TypingBubble typingUsers={[{ id: 'sam', name: 'Sam Rivera', avatarColor: 'tonal-purple' }, people[1]]} />)
    const names = screen.getByTestId('typing-names')
    expect(names).toHaveTextContent('Sam Rivera and Leo Park are typing')
    expect(names).toHaveClass('text-muted-foreground')
    expect(names.getAttribute('style') ?? '').not.toContain('color')
  })

  it('is hidden from assistive technology: the status line speaks for it', () => {
    render(<TypingBubble typingUsers={people.slice(0, 2)} />)
    expect(screen.getByTestId('typing-indicator')).toHaveAttribute('aria-hidden', 'true')
  })
})

describe('TypingAnnouncement', () => {
  it('says who is typing in a status line', () => {
    render(<TypingAnnouncement typingUsers={people.slice(0, 2)} />)
    expect(screen.getByRole('status')).toHaveTextContent('Sam Rivera and Leo Park are typing')
  })

  it('stays mounted and empty when nobody is typing, so the next change is read', () => {
    const { rerender } = render(<TypingAnnouncement typingUsers={[]} />)
    const status = screen.getByRole('status')
    expect(status).toBeEmptyDOMElement()
    rerender(<TypingAnnouncement typingUsers={people.slice(0, 1)} />)
    expect(screen.getByRole('status')).toBe(status)
    expect(status).toHaveTextContent('Sam Rivera is typing')
  })
})
