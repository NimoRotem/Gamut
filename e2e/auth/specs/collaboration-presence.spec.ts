import { test, expect, type BrowserContext, type Locator } from '@playwright/test'
import * as fs from 'fs'
import * as path from 'path'
import { stackFaces } from '../fixtures/big-team'

// Mirrors the `auth-collaboration` project's dataDir in playwright.auth.config.ts.
const DATA_DIR = path.join(path.resolve(process.env.SUPERAGENT_DATA_DIR ?? path.join(process.cwd(), '.e2e-data-auth')), 'collaboration')

/**
 * Appends `turns` user/assistant pairs to a session's transcript, so what was
 * written before them falls off the first page (300 items) and has to be
 * paged to. Written to the JSONL directly, as message-pagination.spec.ts does:
 * the point is a long transcript, not how it got that way.
 */
function appendHistory(agentSlug: string, sessionId: string, turns: number): void {
  const file = path.join(DATA_DIR, 'agents', agentSlug, 'workspace', '.claude', 'projects', '-workspace', `${sessionId}.jsonl`)
  const at = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString()
  const rows: string[] = []
  for (let i = 0; i < turns; i++) {
    rows.push(JSON.stringify({ type: 'user', uuid: `later-u-${i}`, timestamp: at(i * 2), sessionId, parentUuid: null, message: { role: 'user', content: `later turn ${i}` } }))
    rows.push(JSON.stringify({ type: 'assistant', uuid: `later-a-${i}`, timestamp: at(i * 2 + 1), sessionId, parentUuid: `later-u-${i}`, message: { role: 'assistant', content: [{ type: 'text', text: `later reply ${i}` }] } }))
  }
  fs.appendFileSync(file, `${rows.join('\n')}\n`)
}

/** Three accounts on one server: the page's own (the owner), a member who writes, a viewer who never does. */
async function signUpTeam(page: import('@playwright/test').Page, browser: import('@playwright/test').Browser, baseURL: string | undefined, label: string) {
  const stamp = Date.now()
  const extra: BrowserContext[] = []
  const users: { id: string; name: string; context: BrowserContext }[] = []
  for (const [index, name] of ['Olive Owner', 'Mark Member', 'Vera Viewer'].entries()) {
    const context = index === 0 ? page.context() : await browser.newContext({ baseURL })
    if (index > 0) extra.push(context)
    const response = await context.request.post('/api/auth/sign-up/email', {
      data: { name, email: `${label}-${stamp}-${index}@example.test`, password: 'CollaborationTesting123!' },
    })
    expect(response.ok()).toBeTruthy()
    const { user } = await response.json()
    users.push({ id: user.id, name, context })
    expect((await context.request.put('/api/user-settings', { data: { setupCompleted: true } })).ok()).toBeTruthy()
  }
  return { users, close: () => Promise.all(extra.map(context => context.close())) }
}

test('a shared session\'s header shows who took part, and lists who has access', async ({ browser, page, baseURL }) => {
  test.setTimeout(90_000)
  const team = await signUpTeam(page, browser, baseURL, 'presence-took-part')
  try {
    const [, member, viewer] = team.users
    const created = await page.request.post('/api/agents', { data: { name: 'Session Presence' } })
    expect(created.ok()).toBeTruthy()
    const { slug } = await created.json()
    const endpoint = `/api/agents/${slug}`

    // An agent only its owner can open: the header is as it was.
    const solo = await page.request.post(`${endpoint}/sessions`, { data: { message: 'Just me here' } })
    expect(solo.ok()).toBeTruthy()
    const soloId = (await solo.json()).id as string
    await page.goto(`/agents/${slug}/sessions/${soloId}`)
    await expect(page.getByTestId('message-list')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId('presence-row-session')).toHaveCount(0)

    expect((await page.request.post(`${endpoint}/access`, { data: { userId: member.id, role: 'user' } })).ok()).toBeTruthy()
    expect((await page.request.post(`${endpoint}/access`, { data: { userId: viewer.id, role: 'viewer' } })).ok()).toBeTruthy()

    // The member starts a session and the owner joins it.
    const joint = await member.context.request.post(`${endpoint}/sessions`, { data: { message: 'Mark starts this one' } })
    expect(joint.ok()).toBeTruthy()
    const jointId = (await joint.json()).id as string
    await expect.poll(async () => {
      const res = await page.request.post(`${endpoint}/sessions/${jointId}/messages`, { data: { content: 'Olive joins in' } })
      return res.status()
    }, { timeout: 30_000 }).toBeLessThan(300)

    const read = await (await page.request.get(`${endpoint}/sessions/${jointId}`)).json() as { participants?: { id: string }[]; agentParticipants?: unknown[] }
    expect(read.participants?.map(p => p.id)).toEqual([member.id, team.users[0].id])
    expect(read.agentParticipants).toEqual([])

    // Shared now, but in the solo session nobody else has written: still no row.
    await page.reload()
    await expect(page.getByTestId('message-list')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId('presence-row-session')).toHaveCount(0)

    await page.goto(`/agents/${slug}/sessions/${jointId}`)
    const row = page.getByTestId('presence-row-session')
    await expect(row).toHaveAccessibleName('Nobody else is here. Took part: Mark Member. Show everyone', { timeout: 15_000 })
    await expect(row.getByRole('img', { includeHidden: true })).toHaveCount(1)

    await row.click()
    const list = page.getByTestId('presence-row-session-list')
    await expect(list.getByRole('region', { name: 'Here now' }).getByRole('listitem')).toHaveText([/Olive Owner \(you\)/])
    await expect(list.getByRole('region', { name: 'Took part' }).getByRole('listitem')).toHaveText([/Mark Member/])
    await expect(list.getByRole('region', { name: 'Has access' }).getByRole('listitem')).toHaveText([/Vera Viewer.*Has not written here.*viewer/])

    // The member's row says when they last wrote, and takes the thread to that message.
    await expect(list.getByRole('button', { name: /^Mark Member\. Last wrote .*\. Go to their last message$/ })).toBeVisible()
    await page.getByTestId(`presence-row-session-jump-user:${member.id}`).click()
    await expect(list).toHaveCount(0)
    await expect(page.getByTestId('message-user').filter({ hasText: 'Mark starts this one' })).toBeInViewport()
    // The thread lands once, then the URL drops the target.
    await expect(page).not.toHaveURL(/message=/)

    // A viewer sees the same row: reading who took part needs only read access.
    const viewerPage = await viewer.context.newPage()
    await viewerPage.goto(`/agents/${slug}/sessions/${jointId}`)
    // The owner still has the session open in the other browser, so the viewer sees them here.
    await expect(viewerPage.getByTestId('presence-row-session')).toHaveAccessibleName('Here now: Olive Owner. Took part: Mark Member. Show everyone', { timeout: 15_000 })
  } finally {
    await team.close()
  }
})

test('the jump reaches a last message that is on an older page of a long thread', async ({ browser, page, baseURL }) => {
  test.setTimeout(120_000)
  const team = await signUpTeam(page, browser, baseURL, 'presence-jump')
  try {
    const [, member] = team.users
    const created = await page.request.post('/api/agents', { data: { name: 'Presence Jump' } })
    expect(created.ok()).toBeTruthy()
    const { slug } = await created.json()
    const endpoint = `/api/agents/${slug}`
    expect((await page.request.post(`${endpoint}/access`, { data: { userId: member.id, role: 'user' } })).ok()).toBeTruthy()

    const joint = await member.context.request.post(`${endpoint}/sessions`, { data: { message: 'Mark wrote this long ago' } })
    expect(joint.ok()).toBeTruthy()
    const sessionId = (await joint.json()).id as string
    // Wait for the mock agent's reply, so the appended rows follow a finished turn.
    await expect.poll(async () => {
      const body = await (await page.request.get(`${endpoint}/sessions/${sessionId}`)).json() as { isActive?: boolean }
      return body.isActive
    }, { timeout: 30_000 }).toBe(false)
    // 400 items after it: the first page holds the newest 300, so Mark's message is not on it.
    appendHistory(slug, sessionId, 200)

    await page.goto(`/agents/${slug}/sessions/${sessionId}`)
    await expect(page.getByText('later reply 199', { exact: true })).toBeVisible({ timeout: 20_000 })
    await expect(page.getByTestId('message-user').filter({ hasText: 'Mark wrote this long ago' })).toHaveCount(0)

    const olderPage = page.waitForResponse(response => /\/messages\?.*cursor=/.test(response.url()))
    await page.getByTestId('presence-row-session').click()
    await page.getByTestId(`presence-row-session-jump-user:${member.id}`).click()
    await olderPage
    await expect(page.getByTestId('message-user').filter({ hasText: 'Mark wrote this long ago' })).toBeInViewport({ timeout: 20_000 })
    await expect(page).not.toHaveURL(/message=/)
  } finally {
    await team.close()
  }
})

test('the header shows who has the session open now, and moves them to took part when they leave', async ({ browser, page, baseURL }) => {
  test.setTimeout(120_000)
  const team = await signUpTeam(page, browser, baseURL, 'presence-here')
  try {
    const [, member, viewer] = team.users
    const created = await page.request.post('/api/agents', { data: { name: 'Presence Here' } })
    expect(created.ok()).toBeTruthy()
    const { slug } = await created.json()
    const endpoint = `/api/agents/${slug}`
    expect((await page.request.post(`${endpoint}/access`, { data: { userId: member.id, role: 'user' } })).ok()).toBeTruthy()
    expect((await page.request.post(`${endpoint}/access`, { data: { userId: viewer.id, role: 'viewer' } })).ok()).toBeTruthy()
    const joint = await member.context.request.post(`${endpoint}/sessions`, { data: { message: 'Mark starts this one' } })
    expect(joint.ok()).toBeTruthy()
    const sessionUrl = `/agents/${slug}/sessions/${(await joint.json()).id as string}`

    // The owner is alone in the session: the member took part and is away.
    await page.goto(sessionUrl)
    const row = page.getByTestId('presence-row-session')
    await expect(row).toHaveAccessibleName('Nobody else is here. Took part: Mark Member. Show everyone', { timeout: 15_000 })

    // The member opens it: the owner's header shows them here, with no reload.
    const memberPage = await member.context.newPage()
    await memberPage.goto(sessionUrl)
    await expect(row).toHaveAccessibleName('Here now: Mark Member. Show everyone', { timeout: 15_000 })
    await expect(memberPage.getByTestId('presence-row-session')).toHaveAccessibleName('Here now: Olive Owner. Show everyone', { timeout: 15_000 })
    await row.click()
    const list = page.getByTestId('presence-row-session-list')
    await expect(list.getByRole('region', { name: 'Here now' }).getByRole('listitem')).toHaveText([/Olive Owner \(you\)/, /Mark Member/])
    await expect(list.getByRole('region', { name: 'Took part' })).toHaveCount(0)
    await page.keyboard.press('Escape')

    // The member goes to the agent's home: they are no longer in this session.
    await memberPage.goto(`/agents/${slug}`)
    await expect(row).toHaveAccessibleName('Nobody else is here. Took part: Mark Member. Show everyone', { timeout: 15_000 })

    // A viewer who only looks is shown as here like anyone else, and sees the same.
    const viewerPage = await viewer.context.newPage()
    await viewerPage.goto(sessionUrl)
    await expect(row).toHaveAccessibleName('Here now: Vera Viewer. Took part: Mark Member. Show everyone', { timeout: 15_000 })
    await expect(viewerPage.getByTestId('presence-row-session')).toHaveAccessibleName('Here now: Olive Owner. Took part: Mark Member. Show everyone', { timeout: 15_000 })

    // Closing the tab is a clean leave: noticed at once, not after the entry runs out.
    await viewerPage.close({ runBeforeUnload: true })
    await expect(row).toHaveAccessibleName('Nobody else is here. Took part: Mark Member. Show everyone', { timeout: 15_000 })

    // Someone who cannot open the agent cannot report into it or read it.
    const outsider = await browser.newContext({ baseURL })
    try {
      expect((await outsider.request.post('/api/auth/sign-up/email', { data: { name: 'Otto Outsider', email: `presence-outsider-${Date.now()}@example.test`, password: 'CollaborationTesting123!' } })).ok()).toBeTruthy()
      const report = await outsider.request.post('/api/presence', { data: { state: 'here', tabId: 'outsider-tab-0001', location: { kind: 'session', agentSlug: slug, sessionId: sessionUrl.split('/').pop() } } })
      expect(report.status()).toBe(403)
      const read = await (await outsider.request.post('/api/agents/presence/batch', { data: { agentSlugs: [slug] } })).json() as Record<string, { status: number }>
      expect(read[slug]).toEqual({ status: 403 })
    } finally {
      await outsider.close()
    }
  } finally {
    await team.close()
  }
})

test('agent home\'s session rows and a dashboard\'s header show who is where, and the sidebar is as it was', async ({ browser, page, baseURL }) => {
  test.setTimeout(120_000)
  const team = await signUpTeam(page, browser, baseURL, 'presence-rows')
  try {
    const [, member, viewer] = team.users
    const created = await page.request.post('/api/agents', { data: { name: 'Presence Rows' } })
    expect(created.ok()).toBeTruthy()
    const { slug } = await created.json()
    const endpoint = `/api/agents/${slug}`
    expect((await page.request.post(`${endpoint}/access`, { data: { userId: member.id, role: 'user' } })).ok()).toBeTruthy()
    expect((await page.request.post(`${endpoint}/access`, { data: { userId: viewer.id, role: 'viewer' } })).ok()).toBeTruthy()
    const joint = await member.context.request.post(`${endpoint}/sessions`, { data: { message: 'Mark starts this one' } })
    expect(joint.ok()).toBeTruthy()
    const sessionId = (await joint.json()).id as string
    // A dashboard, written into the workspace as an agent would leave it.
    const dashboardDir = path.join(DATA_DIR, 'agents', slug, 'workspace', 'artifacts', 'revenue')
    fs.mkdirSync(dashboardDir, { recursive: true })
    fs.writeFileSync(path.join(dashboardDir, 'package.json'), JSON.stringify({ name: 'Q3 Revenue', version: '1.0.0' }))
    fs.writeFileSync(path.join(dashboardDir, 'index.html'), '<!doctype html><title>Q3 Revenue</title><h1>Q3 revenue</h1>')
    await page.request.post(`${endpoint}/start`)

    // Observe the whole page so another component cannot silently reintroduce
    // a full history read or an off-agent heartbeat.
    const asked = { reads: 0, reportedIn: new Set<string>(), sessionLimits: new Set<string | null>() }
    page.on('request', request => {
      const { pathname, searchParams } = new URL(request.url())
      if (pathname === `${endpoint}/sessions` && !searchParams.has('notable')) {
        asked.sessionLimits.add(searchParams.get('limit'))
      }
      if (pathname === '/api/agents/presence/batch') asked.reads++
      else if (pathname === '/api/presence') {
        const location = (request.postDataJSON() as { location?: { kind: string } }).location
        if (location) asked.reportedIn.add(location.kind)
      }
    })

    // The app's home, with the shared agent in the sidebar: nothing shows presence, so nothing is asked.
    // The sidebar's read of the agent's members has come back by then: a
    // read of presence for its row would have gone out beside it.
    const membersRead = page.waitForResponse(response => new URL(response.url()).pathname === '/api/agents/members/batch')
    await page.goto('/')
    const sidebar = page.getByTestId('app-sidebar')
    await expect(sidebar.getByTestId(`agent-item-${slug}`)).toBeVisible({ timeout: 20_000 })
    await membersRead
    await expect(page.getByTestId(`sidebar-members-${slug}`)).toBeVisible()
    expect(asked.reads).toBe(0)
    expect([...asked.reportedIn]).toEqual([])

    // The agent's home. Its row for the session: the member wrote and is away.
    await page.goto(`/agents/${slug}`)
    const rowFaces = page.getByTestId(`presence-row-session-${sessionId}`)
    await expect(rowFaces).toHaveAccessibleName('Nobody is here. Took part: Mark Member. Show everyone', { timeout: 20_000 })
    expect(await stackFaces(rowFaces)).toEqual([{ name: 'Mark Member', faded: true }])
    expect([...asked.sessionLimits]).toEqual(['6'])
    // One read for the whole list. The page reports it is on the agent, in no session or dashboard.
    await expect.poll(() => asked.reads).toBe(1)
    await expect.poll(() => [...asked.reportedIn]).toEqual(['agent'])

    // The sidebar is as it was: no faces on the session's row or the
    // dashboard's, and the agent's member faces say who has access and nothing more.
    const sidebarSession = sidebar.getByTestId(`session-item-${sessionId}`)
    const sidebarDashboard = sidebar.getByRole('link', { name: 'Q3 Revenue' })
    const sidebarMembers = page.getByTestId(`sidebar-members-${slug}`)
    const homeMembers = page.getByTestId(`agent-members-${slug}`)
    const expectSidebarAsItWas = async () => {
      // A person's face is an element with role="img" (UserAvatar); the dashboard's own icon is an svg without one.
      await expect(sidebarSession).toBeVisible()
      await expect(sidebarSession.locator('[role="img"]')).toHaveCount(0)
      await expect(sidebarDashboard).toBeVisible()
      await expect(sidebarDashboard.locator('[role="img"]')).toHaveCount(0)
      await expect(sidebar.getByText(/here now/i)).toHaveCount(0)
      await expectMembersAsTheyWere(sidebarMembers)
    }
    /** An agent's member faces: who has access, all drawn alike, with nothing said about who is here. */
    const expectMembersAsTheyWere = async (members: Locator) => {
      await expect(members).toHaveAccessibleName('3 members of Presence Rows')
      expect((await stackFaces(members)).map(face => face.faded)).toEqual([false, false, false])
    }
    await expectSidebarAsItWas()
    await expectMembersAsTheyWere(homeMembers)

    // The member opens the session: the owner's row shows him here, with no reload.
    const memberPage = await member.context.newPage()
    await memberPage.goto(`/agents/${slug}/sessions/${sessionId}`)
    await expect(rowFaces).toHaveAccessibleName('Here now: Mark Member. Show everyone', { timeout: 15_000 })
    expect(await stackFaces(rowFaces)).toEqual([{ name: 'Mark Member', faded: false }])
    // The viewer opens it too. She never wrote, and is drawn as here after him.
    const viewerPage = await viewer.context.newPage()
    await viewerPage.goto(`/agents/${slug}/sessions/${sessionId}`)
    await expect(rowFaces).toHaveAccessibleName('Here now: Mark Member, Vera Viewer. Show everyone', { timeout: 15_000 })
    // The viewer of a row is drawn like anyone else: in a second tab on the
    // agent's home, the member sees himself here, by name.
    const memberHome = await member.context.newPage()
    await memberHome.goto(`/agents/${slug}`)
    await expect(memberHome.getByTestId(`presence-row-session-${sessionId}`)).toHaveAccessibleName('Here now: Mark Member, Vera Viewer. Show everyone', { timeout: 15_000 })
    await memberHome.close()
    // None of it reaches the sidebar or the member faces, and the owner's page is still in no session or dashboard.
    await expectSidebarAsItWas()
    await expectMembersAsTheyWere(homeMembers)
    expect([...asked.reportedIn]).toEqual(['agent'])
    // One read on arrival and one per announced change since: two people came
    // into the session, and the member's second tab came to the agent's home
    // and went (a place on the agent now, so announced; two changes that land
    // in one tick are read once). Never a read per row, and no polling here.
    expect(asked.reads).toBeGreaterThanOrEqual(3)
    expect(asked.reads).toBeLessThanOrEqual(5)

    // The viewer moves to the dashboard: she is no longer in the session.
    await viewerPage.goto(`/agents/${slug}/dashboards/revenue`)
    await expect(rowFaces).toHaveAccessibleName('Here now: Mark Member. Show everyone', { timeout: 15_000 })
    await expectSidebarAsItWas()

    // The dashboard's own header, for the owner once they open it.
    await page.goto(`/agents/${slug}/dashboards/revenue`)
    const header = page.getByTestId('presence-row-dashboard')
    await expect(header).toHaveAccessibleName('Here now: Vera Viewer. Show everyone', { timeout: 15_000 })
    await expect(viewerPage.getByTestId('presence-row-dashboard')).toHaveAccessibleName('Here now: Olive Owner. Show everyone', { timeout: 15_000 })
    await header.click()
    const list = page.getByTestId('presence-row-dashboard-list')
    await expect(list.getByRole('region', { name: 'Here now' }).getByRole('listitem')).toHaveText([/Olive Owner \(you\)/, /Vera Viewer/])
    await expect(list.getByRole('region', { name: 'Has access' }).getByRole('listitem')).toHaveText([/Mark Member/])
    await page.keyboard.press('Escape')
    await expectSidebarAsItWas()

    // Everyone else leaves: the header's row goes, and the session's row is back to who wrote.
    await memberPage.close({ runBeforeUnload: true })
    await viewerPage.close({ runBeforeUnload: true })
    await expect(header).toHaveCount(0, { timeout: 15_000 })
    await page.goto(`/agents/${slug}`)
    await expect(rowFaces).toHaveAccessibleName('Nobody is here. Took part: Mark Member. Show everyone', { timeout: 15_000 })
  } finally {
    await team.close()
  }
})
