import { test, expect, type Locator, type Page } from '@playwright/test'
import * as fs from 'fs'
import * as path from 'path'
import { boxOf, isInside, overlaps, resizeWindow, seedBigTeam, stackFaces, type BigTeam, type BigTeamPerson } from '../fixtures/big-team'

/**
 * The rows of faces outside a session's header with a big team (thirteen
 * people can open the agent): a session's row on the agent's home, and a
 * dashboard's header.
 */

// Mirrors the `auth-collaboration` project's dataDir in playwright.auth.config.ts.
const DATA_DIR = path.join(path.resolve(process.env.SUPERAGENT_DATA_DIR ?? path.join(process.cwd(), '.e2e-data-auth')), 'collaboration')
const DASHBOARD = 'revenue'

type Place = { kind: 'session'; sessionId: string } | { kind: 'dashboard'; dashboardSlug: string }

/** What a visible tab of `person` posts when it shows a place of the agent (docs/presence.md). */
async function reportHere(team: BigTeam, person: BigTeamPerson, place: Place): Promise<void> {
  const response = await person.request.post('/api/presence', { data: { state: 'here', tabId: `big-team-tab-${person.id}`, location: { ...place, agentSlug: team.agentSlug } } })
  expect(response.ok()).toBeTruthy()
}

/** A dashboard, written into the workspace as an agent would leave it. */
async function addDashboard(page: Page, team: BigTeam): Promise<void> {
  const dashboardDir = path.join(DATA_DIR, 'agents', team.agentSlug, 'workspace', 'artifacts', DASHBOARD)
  fs.mkdirSync(dashboardDir, { recursive: true })
  fs.writeFileSync(path.join(dashboardDir, 'package.json'), JSON.stringify({ name: 'Q3 Revenue', version: '1.0.0' }))
  fs.writeFileSync(path.join(dashboardDir, 'index.html'), '<!doctype html><title>Q3 Revenue</title><h1>Q3 revenue</h1>')
  expect((await page.request.post(`${team.endpoint}/start`)).ok()).toBeTruthy()
}

const names = (people: BigTeamPerson[]) => people.map(person => person.name)
const inFullColor = (people: BigTeamPerson[]) => people.map(person => ({ name: person.name, faded: false }))
const faded = (people: BigTeamPerson[]) => people.map(person => ({ name: person.name, faded: true }))
/** The circle after a stack's faces, which says how many the stack stands for and does not draw. */
const countCircle = (stack: Locator) => stack.locator('[aria-hidden="true"] > span:not([role="img"])')

test('a session a big team wrote in keeps four circles on the agent\'s home, with whoever is here first', async ({ page, baseURL }) => {
  test.setTimeout(90_000)
  const team = await seedBigTeam(page, baseURL, 'big-team-home')
  try {
    const { writers, agentSlug: slug } = team
    const [ada, ben, cleo, , , , gus, , , jun] = writers
    const [, lia] = team.readers
    await page.goto(`/agents/${slug}`)
    const rowFaces = page.getByTestId(`presence-row-session-${team.sessionId}`)

    // Nobody has the session open. Four circles: three faces and "+7" for the
    // rest of the ten who wrote. The words name three and count the rest.
    await expect(rowFaces).toHaveAccessibleName(`Nobody is here. Took part: ${names([ada, ben, cleo]).join(', ')} and 7 more. Show everyone`, { timeout: 20_000 })
    // Nobody is in it, so everyone is away.
    expect(await stackFaces(rowFaces)).toEqual(faded([ada, ben, cleo]))
    await expect(countCircle(rowFaces)).toHaveText('+7')
    await expect(countCircle(rowFaces)).toHaveAttribute('title', '7 more')

    // Three people open it, with no reload of this page. They take the three
    // faces. Lia never wrote, so the row now stands for eleven people.
    for (const person of [jun, gus, lia]) await reportHere(team, person, { kind: 'session', sessionId: team.sessionId })
    await expect(rowFaces).toHaveAccessibleName(`Here now: ${names([jun, gus, lia]).join(', ')}. Took part: ${names([ada, ben, cleo]).join(', ')} and 5 more. Show everyone`, { timeout: 15_000 })
    expect(await stackFaces(rowFaces)).toEqual(inFullColor([jun, gus, lia]))
    await expect(countCircle(rowFaces)).toHaveText('+8')

    const row = page.getByRole('button').filter({ has: rowFaces })
    for (const size of [
      { name: 'a wide window', width: 1280, height: 720 },
      // 768px is the narrowest window that still has the desktop layout (use-mobile.ts).
      { name: 'the narrowest desktop window', width: 768, height: 720 },
      { name: 'a phone', width: 390, height: 844 },
    ]) {
      await test.step(`${size.name} (${size.width}px)`, async () => {
        await resizeWindow(page, size)
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
        // The faces stay inside their row, with the count circle among them.
        const facesBox = await boxOf(rowFaces)
        expect(isInside(facesBox, await boxOf(row))).toBe(true)
        expect(isInside(await boxOf(countCircle(rowFaces)), facesBox)).toBe(true)
        expect(await stackFaces(rowFaces)).toHaveLength(3)
      })
    }
  } finally {
    await team.dispose()
  }
})

test('a dashboard a big team has open shows four faces and how many more in its header', async ({ page, baseURL }) => {
  test.setTimeout(90_000)
  const team = await seedBigTeam(page, baseURL, 'big-team-dashboard')
  try {
    const here = team.writers.slice(0, 6)
    await addDashboard(page, team)
    for (const person of here) await reportHere(team, person, { kind: 'dashboard', dashboardSlug: DASHBOARD })

    await page.goto(`/agents/${team.agentSlug}/dashboards/${DASHBOARD}`)
    const row = page.getByTestId('presence-row-dashboard')
    await expect(row).toHaveAccessibleName(`Here now: ${names(here.slice(0, 3)).join(', ')} and 3 more. Show everyone`, { timeout: 20_000 })
    expect(await stackFaces(row)).toEqual(inFullColor(here.slice(0, 4)))
    // Six are here, four are drawn.
    await expect(page.getByTestId('presence-row-dashboard-count')).toHaveText('+2')

    await row.click()
    const list = page.getByTestId('presence-row-dashboard-list')
    await expect(list.getByRole('region', { name: 'Here now' }).getByRole('listitem')).toHaveText([/Olive Owner \(you\)/, ...names(here).map(name => new RegExp(name))])
    await expect(list.getByRole('region', { name: 'Has access' }).getByRole('listitem')).toHaveCount(6)
    await page.keyboard.press('Escape')
    await expect(list).toHaveCount(0)

    const header = page.locator('header').filter({ has: row })
    for (const size of [
      { name: 'a small laptop', width: 1024, height: 768, phone: false },
      { name: 'the narrowest desktop window', width: 768, height: 720, phone: false },
      { name: 'a phone', width: 390, height: 844, phone: true },
    ]) {
      await test.step(`${size.name} (${size.width}px)`, async () => {
        await resizeWindow(page, size)
        const menu = page.getByTestId('agent-mobile-menu')
        await expect(menu).toBeVisible({ visible: size.phone })
        expect(await stackFaces(row)).toHaveLength(4)

        // Nothing spills, and the row is inside the header.
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
        expect(await header.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
        const headerBox = await boxOf(header)
        const rowBox = await boxOf(row)
        expect(isInside(rowBox, headerBox)).toBe(true)

        // The dashboard's buttons and the agent's controls are still there, clear of the row and of each other.
        const controls = [
          header.locator('[data-sidebar="trigger"]'),
          page.getByTestId('breadcrumb-trail'),
          page.getByTestId('dashboard-header-actions'),
          size.phone ? menu : page.getByTestId('agent-power-controls'),
        ]
        const boxes = [rowBox]
        for (const control of controls) {
          await expect(control).toBeVisible()
          const box = await boxOf(control)
          expect(isInside(box, headerBox)).toBe(true)
          for (const other of boxes) expect(overlaps(box, other)).toBe(false)
          boxes.push(box)
        }
      })
    }
  } finally {
    await team.dispose()
  }
})

/**
 * In a narrow header the agent's crumb is still the way back to the agent: a
 * link the pointer can reach, that reads as the agent's name and lands on its
 * home, with the page's own name still showing after it. Clicked last: it
 * leaves the page.
 */
async function expectAgentCrumbLeadsHome(page: Page, team: BigTeam, pageCrumb: Locator, width: number): Promise<void> {
  const agentCrumb = page.getByTestId('agent-breadcrumb')
  await expect(agentCrumb, `the agent's crumb at ${width}px`).toBeVisible()
  // The link's text and tooltip are the agent's whole name, however little of it is drawn.
  await expect(agentCrumb).toHaveText(team.agentName)
  await expect(agentCrumb).toHaveAttribute('title', team.agentName)
  // Its avatar is part of the link, and the link is never smaller than it (20px).
  const crumbBox = await boxOf(agentCrumb)
  const avatarBox = await boxOf(agentCrumb.locator('[data-avatar-orb]'))
  expect(crumbBox.width, `the agent's link at ${width}px`).toBeGreaterThanOrEqual(20)
  expect(isInside(avatarBox, crumbBox)).toBe(true)

  // At least the start of the page's name (48px, about six letters) shows inside the breadcrumb, clear of the agent's crumb.
  const trailBox = await boxOf(page.getByTestId('breadcrumb-trail'))
  const nameBox = await boxOf(pageCrumb)
  expect(trailBox.x + trailBox.width - nameBox.x, `the page's name at ${width}px`).toBeGreaterThanOrEqual(48)
  expect(overlaps(nameBox, crumbBox)).toBe(false)

  // A click needs the link itself under the pointer; one with no width has nothing there.
  await agentCrumb.click()
  await expect(page).toHaveURL(new RegExp(`/agents/${team.agentSlug}/?$`))
  await expect(page.getByTestId('agent-home')).toBeVisible()
}

test('a narrow header keeps the agent\'s crumb a working link and the page\'s name showing, on a dashboard and on a session with a long name', async ({ page, baseURL }) => {
  // The row (88px) and the dashboard's own buttons leave the breadcrumb under 100px at these widths:
  // less than the agent's crumb alone, so a trail cut from its end lost the dashboard's name whole.
  // Giving way from the agent's name instead once left its link 0px wide: nothing to click.
  test.setTimeout(120_000)
  const team = await seedBigTeam(page, baseURL, 'big-team-narrow-header')
  try {
    await addDashboard(page, team)
    const sessionName = 'Quarterly revenue review with the whole finance team, second pass'
    expect((await page.request.patch(`${team.endpoint}/sessions/${team.sessionId}`, { data: { name: sessionName } })).ok()).toBeTruthy()

    for (const width of [768, 390]) {
      await test.step(`a dashboard at ${width}px`, async () => {
        // Each step starts wide, with the pointer off the header: the click
        // that ends the one before leaves the page and the pointer on the trail.
        await page.mouse.move(640, 400)
        await resizeWindow(page, { width: 1280, height: 720 })
        for (const person of team.writers.slice(0, 6)) await reportHere(team, person, { kind: 'dashboard', dashboardSlug: DASHBOARD })
        await page.goto(`/agents/${team.agentSlug}/dashboards/${DASHBOARD}`)
        await expect(page.getByTestId('presence-row-dashboard')).toBeVisible({ timeout: 20_000 })
        await resizeWindow(page, { width, height: 720 })
        await expectAgentCrumbLeadsHome(page, team, page.getByTestId('dashboard-breadcrumb'), width)
      })
      await test.step(`a session with a long name at ${width}px`, async () => {
        // Hovering the trail pans the crumbs after the agent's, which would move the name measured below.
        await page.mouse.move(640, 400)
        await resizeWindow(page, { width: 1280, height: 720 })
        await page.goto(team.sessionUrl)
        await expect(page.getByTestId('session-breadcrumb')).toHaveText(sessionName, { timeout: 20_000 })
        await expect(page.getByTestId('presence-row-session')).toBeVisible({ timeout: 20_000 })
        await resizeWindow(page, { width, height: 720 })
        await expectAgentCrumbLeadsHome(page, team, page.getByTestId('session-breadcrumb'), width)
      })
    }
  } finally {
    await team.dispose()
  }
})
