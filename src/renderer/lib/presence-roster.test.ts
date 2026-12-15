import { describe, expect, it } from 'vitest'
import type { AgentMember } from '@shared/lib/agent-members-schema'
import type { MemberAgent } from '@shared/lib/types/agent-sharing'
import { buildPresenceRoster, nameAFewAndCountTheRest, rosterEntryName, rosterRowEntries, rosterSentence } from './presence-roster'

const profile = (id: string, name: string) => ({ id, name, email: `${id}@example.test`, image: null, avatarColor: 'tonal-blue' as const })
const member = (id: string, name: string, role: AgentMember['role'], invited?: true): AgentMember => ({ ...profile(id, name), role, ...(invited ? { invited } : {}) })
const triage = { slug: 'triage', name: 'Support Triage', avatar: { color: 'tonal-brown', shape: 'triangle' } } as const
const scout: MemberAgent = { slug: 'scout', name: 'Scout', avatar: { color: 'tonal-red', shape: 'circle' }, role: 'viewer', readDecision: 'allow' }

const input = {
  selfId: 'maya',
  here: [] as ReturnType<typeof profile>[],
  participants: [profile('maya', 'Maya Chen'), { ...profile('sam', 'Sam Rivera'), lastWroteAt: '2026-12-07T10:00:00.000Z', lastMessageId: 'm-sam' }, profile('gone', 'Former Member')],
  agentParticipants: [{ ...triage, lastWroteAt: '2026-12-07T11:00:00.000Z', lastMessageId: 'm-triage' }],
  members: [member('maya', 'Maya Chen', 'owner'), member('sam', 'Sam Rivera', 'user'), member('nora', 'Nora Patel', 'viewer'), member('ivy', 'Ivy', 'user', true)],
  memberAgents: [scout, { ...triage, role: 'user' as const, readDecision: 'allow' as const }],
}

describe('buildPresenceRoster', () => {
  const roster = buildPresenceRoster(input)

  it('lists who wrote under took part, people then agents, in the order given', () => {
    expect(roster.tookPart.map(rosterEntryName)).toEqual(['Maya Chen', 'Sam Rivera', 'Former Member', 'Support Triage'])
  })

  it('lists members who never wrote under has access, without invited people', () => {
    expect(roster.hasAccess.map(rosterEntryName)).toEqual(['Nora Patel', 'Scout'])
  })

  it('names each person and agent in exactly one group', () => {
    const keys = [...roster.tookPart, ...roster.hasAccess].map(entry => entry.key)
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('gives a member their role, and none to someone who wrote and lost access', () => {
    const roles = Object.fromEntries(roster.tookPart.flatMap(entry => entry.type === 'person' ? [[entry.person.id, entry.role]] : []))
    expect(roles).toEqual({ maya: 'owner', sam: 'user', gone: null })
  })

  it('marks the viewer, and leaves them out of the row but not the list', () => {
    expect(roster.tookPart.find(entry => entry.type === 'person' && entry.isSelf)?.key).toBe('user:maya')
    expect(rosterRowEntries(roster).map(rosterEntryName)).toEqual(['Sam Rivera', 'Former Member', 'Support Triage'])
  })

  it('carries each writer\'s last message, and none for someone who never wrote', () => {
    const last = Object.fromEntries([...roster.tookPart, ...roster.hasAccess].map(entry => [entry.key, entry.lastWrote]))
    expect(last['user:sam']).toEqual({ at: '2026-12-07T10:00:00.000Z', messageId: 'm-sam' })
    expect(last['agent:triage']).toEqual({ at: '2026-12-07T11:00:00.000Z', messageId: 'm-triage' })
    expect(last['user:nora']).toBeNull()
    expect(last['agent:scout']).toBeNull()
  })

  it('keeps each person\'s stored color, for a writer and for a member who never wrote', () => {
    const colored = buildPresenceRoster({
      ...input,
      participants: [{ ...profile('sam', 'Sam Rivera'), avatarColor: 'tonal-pink' }],
      members: [{ ...member('nora', 'Nora Patel', 'viewer'), avatarColor: 'tonal-teal' }],
    })
    const colors = Object.fromEntries([...colored.tookPart, ...colored.hasAccess].flatMap(entry => entry.type === 'person' ? [[entry.person.id, entry.person.avatarColor]] : []))
    expect(colors).toEqual({ sam: 'tonal-pink', nora: 'tonal-teal' })
  })

  it('puts agents waiting on the session under here now, after the people, keeping when they last wrote', () => {
    const waiting = buildPresenceRoster({ ...input, here: [profile('sam', 'Sam Rivera')], agentsHere: [{ slug: triage.slug, name: triage.name, avatar: triage.avatar }, { slug: scout.slug, name: scout.name, avatar: scout.avatar }] })
    expect(waiting.here.map(entry => [entry.key, entry.group])).toEqual([['user:sam', 'here'], ['agent:triage', 'here'], ['agent:scout', 'here']])
    expect(waiting.here.find(entry => entry.key === 'agent:triage')?.lastWrote).toEqual({ at: '2026-12-07T11:00:00.000Z', messageId: 'm-triage' })
    expect(waiting.here.flatMap(entry => entry.type === 'agent' ? [[entry.key, entry.waiting]] : [])).toEqual([['agent:triage', true], ['agent:scout', true]])
    // Each in one group only: here, not also under took part or has access.
    expect([...waiting.tookPart, ...waiting.hasAccess].map(entry => entry.key)).not.toContain('agent:triage')
    expect([...waiting.tookPart, ...waiting.hasAccess].map(entry => entry.key)).not.toContain('agent:scout')
    expect(rosterSentence(waiting)).toBe('Here now: Sam Rivera, Support Triage, Scout. Took part: Former Member. Show everyone')
  })

  it('marks only waiting agents as waiting', () => {
    expect([...roster.here, ...roster.tookPart, ...roster.hasAccess].some(entry => entry.type === 'agent' && entry.waiting)).toBe(false)
  })

  it('says the row in words', () => {
    expect(rosterSentence(roster)).toBe('Nobody else is here. Took part: Sam Rivera, Former Member, Support Triage. Show everyone')
  })

  it('draws and names the viewer like anyone else where asked: a row away from the place', () => {
    expect(rosterRowEntries(roster, { withViewer: true }).map(rosterEntryName)).toEqual(['Maya Chen', 'Sam Rivera', 'Former Member', 'Support Triage'])
    expect(rosterSentence(roster, { withViewer: true })).toBe('Nobody is here. Took part: Maya Chen, Sam Rivera, Former Member and 1 more. Show everyone')
  })

  it('names three of a big team and counts the rest', () => {
    const team = ['Ada Abara', 'Ben Brandt', 'Cleo Castro', 'Dev Desai', 'Eli Egan', 'Fay Fontaine', 'Gus Grant', 'Hana Hirano', 'Ivo Ilves', 'Jun Jeong', 'Kit Kovac', 'Lia Lund']
      .map(name => profile(name.toLowerCase().replace(' ', '-'), name))
    const big = buildPresenceRoster({ ...input, participants: [profile('maya', 'Maya Chen'), ...team], agentParticipants: [] })
    expect(rosterRowEntries(big)).toHaveLength(12)
    // What a screen reader hears on the row's button: three names, not twelve, before "Show everyone".
    expect(rosterSentence(big)).toBe('Nobody else is here. Took part: Ada Abara, Ben Brandt, Cleo Castro and 9 more. Show everyone')
  })

  it('falls back to the email of a person with no name', () => {
    const unnamed = buildPresenceRoster({ ...input, participants: [profile('x', '')], agentParticipants: [] })
    expect(unnamed.tookPart.map(rosterEntryName)).toEqual(['x@example.test'])
  })

  describe('with people here now', () => {
    // Sam wrote and is here; Nora never wrote and is here (a viewer looking); Maya is the viewer.
    const withHere = buildPresenceRoster({ ...input, here: [profile('nora', 'Nora Patel'), profile('sam', 'Sam Rivera'), profile('maya', 'Maya Chen')] })

    it('lists who is here first, the viewer at the top, and takes them out of the other groups', () => {
      expect(withHere.here.map(rosterEntryName)).toEqual(['Maya Chen', 'Nora Patel', 'Sam Rivera'])
      expect(withHere.tookPart.map(rosterEntryName)).toEqual(['Former Member', 'Support Triage'])
      expect(withHere.hasAccess.map(rosterEntryName)).toEqual(['Scout'])
    })

    it('marks every entry with its group', () => {
      const groups = [...withHere.here, ...withHere.tookPart, ...withHere.hasAccess].map(entry => entry.group)
      expect(groups).toEqual(['here', 'here', 'here', 'tookPart', 'tookPart', 'hasAccess'])
    })

    it('keeps the last message of someone who is here and wrote, and the role of a viewer who is here', () => {
      const byKey = Object.fromEntries(withHere.here.map(entry => [entry.key, entry]))
      expect(byKey['user:sam']?.lastWrote).toEqual({ at: '2026-12-07T10:00:00.000Z', messageId: 'm-sam' })
      expect(byKey['user:nora']).toMatchObject({ lastWrote: null, role: 'viewer' })
    })

    it('draws who is here before who took part, without the viewer', () => {
      expect(rosterRowEntries(withHere).map(entry => `${entry.group}:${rosterEntryName(entry)}`)).toEqual([
        'here:Nora Patel', 'here:Sam Rivera', 'tookPart:Former Member', 'tookPart:Support Triage',
      ])
    })

    it('says who is here and who took part', () => {
      expect(rosterSentence(withHere)).toBe('Here now: Nora Patel, Sam Rivera. Took part: Former Member, Support Triage. Show everyone')
    })

    it('names three of each group of a big team and counts the rest of that group', () => {
      const team = ['Ada Abara', 'Ben Brandt', 'Cleo Castro', 'Dev Desai', 'Eli Egan', 'Fay Fontaine', 'Gus Grant', 'Hana Hirano', 'Ivo Ilves', 'Jun Jeong', 'Kit Kovac', 'Lia Lund']
        .map(name => profile(name.toLowerCase().replace(' ', '-'), name))
      // Twelve teammates wrote; six of them have the session open, with the viewer.
      const big = buildPresenceRoster({ ...input, participants: team, agentParticipants: [], here: [profile('maya', 'Maya Chen'), ...team.slice(0, 6)] })
      expect(rosterRowEntries(big)).toHaveLength(12)
      // What a screen reader hears on the row's button: six names, not twelve, before "Show everyone".
      expect(rosterSentence(big)).toBe(
        'Here now: Ada Abara, Ben Brandt, Cleo Castro and 3 more. Took part: Gus Grant, Hana Hirano, Ivo Ilves and 3 more. Show everyone',
      )
    })

    it('names all of a group of three, with no count', () => {
      const team = ['Ada Abara', 'Ben Brandt', 'Cleo Castro', 'Dev Desai', 'Eli Egan', 'Fay Fontaine', 'Gus Grant'].map(name => profile(name.toLowerCase().replace(' ', '-'), name))
      const big = buildPresenceRoster({ ...input, participants: team, agentParticipants: [], here: team.slice(0, 3) })
      expect(rosterSentence(big)).toBe('Here now: Ada Abara, Ben Brandt, Cleo Castro. Took part: Dev Desai, Eli Egan, Fay Fontaine and 1 more. Show everyone')
    })

    it('shows someone who is here without being a member, with no role', () => {
      const admin = buildPresenceRoster({ ...input, here: [profile('root', 'Root Admin')] })
      expect(admin.here[0]).toMatchObject({ key: 'user:root', role: null })
    })

    it('counts a person once when the read names them twice', () => {
      const twice = buildPresenceRoster({ ...input, here: [profile('sam', 'Sam Rivera'), profile('sam', 'Sam Rivera')] })
      expect(twice.here.map(rosterEntryName)).toEqual(['Sam Rivera'])
    })
  })
})

describe('nameAFewAndCountTheRest', () => {
  it.each([
    { names: ['Ada'], said: 'Ada' },
    { names: ['Ada', 'Ben'], said: 'Ada, Ben' },
    // Three are all named: there is no "and 0 more".
    { names: ['Ada', 'Ben', 'Cleo'], said: 'Ada, Ben, Cleo' },
    { names: ['Ada', 'Ben', 'Cleo', 'Dev'], said: 'Ada, Ben, Cleo and 1 more' },
    { names: ['Ada', 'Ben', 'Cleo', 'Dev', 'Eli', 'Fay', 'Gus'], said: 'Ada, Ben, Cleo and 4 more' },
  ])('says $names.length as "$said"', ({ names, said }) => {
    expect(nameAFewAndCountTheRest(names)).toBe(said)
  })
})
