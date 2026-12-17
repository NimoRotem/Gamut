import { test, expect } from '@playwright/test'
import { seedBigTeam, stackFaces, type BigTeam, type BigTeamPerson } from '../fixtures/big-team'

/**
 * "Here now" in the session header with a big team: thirteen people can open
 * the agent, ten of them wrote in the session, and some of them have it open.
 */

/** What a visible tab of `person` posts when it shows the session, and when it leaves (docs/presence.md). */
async function report(team: BigTeam, person: BigTeamPerson, state: 'here' | 'left'): Promise<void> {
  const tabId = `big-team-tab-${person.id}`
  const response = await person.request.post('/api/presence', {
    data: state === 'here' ? { state, tabId, location: { kind: 'session', agentSlug: team.agentSlug, sessionId: team.sessionId } } : { state, tabId },
  })
  expect(response.ok()).toBeTruthy()
}

const names = (people: BigTeamPerson[]) => people.map(person => person.name)

test('a big team\'s session header puts whoever is here first among its four faces, with no reload', async ({ page, baseURL }) => {
  test.setTimeout(90_000)
  const team = await seedBigTeam(page, baseURL, 'big-team-here-now')
  try {
    const [ada, ben, cleo, dev, eli, fay, gus, hana, ivo, jun] = team.writers
    const [kit, lia] = team.readers
    await page.goto(team.sessionUrl)
    const row = page.getByTestId('presence-row-session')
    const count = page.getByTestId('presence-row-session-count')
    // Each group names three people and counts the rest of that group.
    await expect(row).toHaveAccessibleName(`Nobody else is here. Took part: ${names([ada, ben, cleo]).join(', ')} and 7 more. Show everyone`, { timeout: 20_000 })
    expect(await stackFaces(row)).toEqual(names([ada, ben, cleo, dev]).map(name => ({ name, faded: true })))
    // Ten in the row, four drawn: the circle counts the six who are not.
    await expect(count).toHaveText('+6')
    // Everything below happens in this one page load.
    await page.evaluate(() => { (window as Window & { bigTeamPageLoad?: true }).bigTeamPageLoad = true })

    // Three people open the session: the last to write (her face was not
    // drawn), someone in the middle, and a viewer who never wrote.
    for (const person of [jun, gus, lia]) await report(team, person, 'here')
    // They take the first three circles in full color, in the order they
    // arrived; the fourth is the first who wrote. The viewer is one more
    // person in the row, so one more is not drawn.
    await expect.poll(() => stackFaces(row), { timeout: 15_000 }).toEqual([
      { name: jun.name, faded: false }, { name: gus.name, faded: false }, { name: lia.name, faded: false },
      { name: ada.name, faded: true },
    ])
    await expect(count).toHaveText('+7')
    await expect(row).toHaveAccessibleName(
      `Here now: ${names([jun, gus, lia]).join(', ')}. Took part: ${names([ada, ben, cleo]).join(', ')} and 5 more. Show everyone`,
    )

    await row.click()
    const list = page.getByTestId('presence-row-session-list')
    await expect(list.getByRole('region', { name: 'Here now' }).getByRole('listitem')).toHaveText([/Olive Owner \(you\)/, /Jun Jeong/, /Gus Grant/, /Lia Lund/])
    await expect(list.getByRole('region', { name: 'Took part' }).getByRole('listitem')).toHaveText(names([ada, ben, cleo, dev, eli, fay, hana, ivo]).map(name => new RegExp(name)))
    await expect(list.getByRole('region', { name: 'Has access' }).getByRole('listitem')).toHaveText([/Kit Kovac/])
    await page.keyboard.press('Escape')
    await expect(list).toHaveCount(0)

    // Three more arrive: six are here and the row has four faces. All four are
    // people who are here; the other two who are here are in the "+8" with
    // the six who took part: the circle does not say how many of them are here.
    for (const person of [kit, hana, ben]) await report(team, person, 'here')
    await expect.poll(() => stackFaces(row), { timeout: 15_000 }).toEqual(names([jun, gus, lia, kit]).map(name => ({ name, faded: false })))
    await expect(count).toHaveText('+8')
    await expect(row).toHaveAccessibleName(
      `Here now: ${names([jun, gus, lia]).join(', ')} and 3 more. Took part: ${names([ada, cleo, dev]).join(', ')} and 3 more. Show everyone`,
    )

    // One of the four leaves: the next person who is here takes the free circle.
    await report(team, gus, 'left')
    await expect.poll(() => stackFaces(row), { timeout: 15_000 }).toEqual(names([jun, lia, kit, hana]).map(name => ({ name, faded: false })))
    await expect(count).toHaveText('+8')

    // One visible tab moves on this agent. Its profile is already in the
    // owner's snapshot, so even with batch reads blocked the row must change.
    await page.route('**/api/agents/presence/batch', route => route.abort())
    const moved = await lia.request.post('/api/presence', {
      data: { state: 'here', tabId: `big-team-tab-${lia.id}`, location: { kind: 'agent', agentSlug: team.agentSlug, page: 'home' } },
    })
    expect(moved.ok()).toBeTruthy()
    await expect.poll(() => stackFaces(row)).toEqual(names([jun, kit, hana, ben]).map(name => ({ name, faded: false })))
    await report(team, lia, 'here')
    await expect(row).toHaveAccessibleName(
      `Here now: ${names([jun, kit, hana]).join(', ')} and 2 more. Took part: ${names([ada, cleo, dev]).join(', ')} and 4 more. Show everyone`,
    )

    expect(await page.evaluate(() => (window as Window & { bigTeamPageLoad?: true }).bigTeamPageLoad)).toBe(true)
  } finally {
    await team.dispose()
  }
})
