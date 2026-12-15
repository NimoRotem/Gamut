import { describe, expect, it } from 'vitest'
import { describeTypingUsers, withTypingUser, withoutTypingUser, type TypingUser } from './typing-users'

const sam: TypingUser = { id: 'sam', name: 'Sam Rivera' }
const leo: TypingUser = { id: 'leo', name: 'Leo Park' }
const priya: TypingUser = { id: 'priya', name: 'Priya Shah' }
const nora: TypingUser = { id: 'nora', name: 'Nora Patel' }
const omar: TypingUser = { id: 'omar', name: 'Omar Haddad' }

describe('withTypingUser', () => {
  it('keeps people in the order they started typing', () => {
    expect(withTypingUser(withTypingUser([], sam), leo)).toEqual([sam, leo])
  })

  it('refreshes a person in place instead of moving or doubling them', () => {
    const renamed = { ...sam, name: 'Samuel Rivera' }
    expect(withTypingUser([sam, leo], renamed)).toEqual([renamed, leo])
  })

  it('returns the same list for a report that changes nothing, so nothing re-renders', () => {
    const typingUsers = [sam, leo]
    expect(withTypingUser(typingUsers, { ...leo })).toBe(typingUsers)
  })
})

describe('withoutTypingUser', () => {
  it('removes one person and leaves the others', () => {
    expect(withoutTypingUser([sam, leo, priya], 'leo')).toEqual([sam, priya])
  })

  it('returns the same list when the person is not in it, so nothing re-renders', () => {
    const typingUsers = [sam]
    expect(withoutTypingUser(typingUsers, 'leo')).toBe(typingUsers)
    expect(withoutTypingUser(typingUsers, undefined)).toBe(typingUsers)
  })
})

describe('describeTypingUsers', () => {
  it.each([
    [[], ''],
    [[sam], 'Sam Rivera is typing'],
    [[sam, leo], 'Sam Rivera and Leo Park are typing'],
    [[sam, leo, priya], 'Sam Rivera, Leo Park and Priya Shah are typing'],
    [[sam, leo, priya, nora, omar], 'Sam Rivera, Leo Park and 3 others are typing'],
  ])('names up to three people, then two and a count', (typingUsers, sentence) => {
    expect(describeTypingUsers(typingUsers)).toBe(sentence)
  })

  it('says "Someone" for a person with no name', () => {
    expect(describeTypingUsers([{ id: 'x' }])).toBe('Someone is typing')
  })
})
