import { test, expect, type APIRequestContext, type TestInfo } from '@playwright/test'
import { createAgent, createSession, uniqueName, waitForSessionIdle, type TestAgent } from '../helpers/agents'

// One more session than the six-row slice so expansion needs the full list.
async function seedSessions(request: APIRequestContext, agent: TestAgent, testInfo: TestInfo) {
  const sessions = []
  for (let i = 0; i < 7; i += 1) {
    const session = await createSession(request, agent, `Message ${i} ${uniqueName(testInfo, 'bounded')}`)
    await waitForSessionIdle(request, agent, session)
    sessions.push(session)
  }
  return sessions
}

/**
 * A session page shows five of the agent's sessions (its sidebar row) and two
 * activity flags (the header), so it must not read the agent's whole session
 * list: that answers every session and, in auth mode, looks up the
 * participants of each. The whole list is read when "Show all" asks for it.
 */
test.describe('Session list requests', () => {
  test('a session page reads only bounded session lists until "Show all"', async ({ page, request }, testInfo) => {
    test.setTimeout(90_000)
    const agent = await createAgent(request, uniqueName(testInfo, 'Bounded Lists'))
    const sessions = await seedSessions(request, agent, testInfo)
    const opened = sessions[sessions.length - 1]

    // GET /api/agents/<agent>/sessions[?query]: the list route, not a session's own.
    const listPath = `/api/agents/${agent.slug}/sessions`
    const listReads: string[] = []
    page.on('request', (req) => {
      if (req.method() !== 'GET') return
      const [path, search = ''] = req.url().replace(/^https?:\/\/[^/]+/, '').split('?')
      if (path === listPath) listReads.push(search)
    })

    await page.goto(`/agents/${agent.slug}/sessions/${opened.id}`)
    await expect(page.locator('[data-testid="message-list"]')).toBeVisible()

    // The row shows the five newest, the open one among them, and the count.
    const rows = page.locator('[data-testid^="session-item-"]')
    await expect(rows).toHaveCount(5)
    await expect(page.locator(`[data-testid="session-item-${opened.id}"]`)).toBeVisible()
    const showAll = page.getByRole('button', { name: 'Show all (7)', exact: true })
    await expect(showAll).toBeVisible()

    expect(listReads.length).toBeGreaterThan(0)
    expect(listReads.filter((search) => !new URLSearchParams(search).has('limit'))).toEqual([])

    await showAll.press('Enter')
    await expect(rows).toHaveCount(7)
    expect(listReads.some((search) => !new URLSearchParams(search).has('limit'))).toBe(true)
    const showLess = page.getByRole('button', { name: 'Show less', exact: true })
    await expect(showLess).toBeFocused()
    const overlay = page.locator('[data-sidebar="menu-sub"] > li').filter({ has: showLess })
    await expect(overlay).toHaveCSS('position', 'sticky')
    expect(await overlay.evaluate(row => getComputedStyle(row, '::before').backgroundImage)).toContain('linear-gradient')
    await page.keyboard.press('Space')
    await expect(rows).toHaveCount(5)
  })

  test('Agent Home shares recent sessions until expanded, then keeps the sidebar current when leaving', async ({ page, request }, testInfo) => {
    test.setTimeout(90_000)
    const agent = await createAgent(request, uniqueName(testInfo, 'Live Full List'))
    const sessions = await seedSessions(request, agent, testInfo)
    const newest = sessions[sessions.length - 1]

    const listPath = `/api/agents/${agent.slug}/sessions`
    const isRecentRead = (url: URL) => url.pathname === listPath && url.searchParams.get('with_total') === 'true'
    const isFullRead = (url: URL) => url.pathname === listPath && !url.searchParams.has('limit')
    let recentReads = 0
    let fullReads = 0
    page.on('request', (req) => {
      if (req.method() !== 'GET') return
      const url = URL.parse(req.url())!
      if (isFullRead(url)) fullReads++
      if (isRecentRead(url)) recentReads++
    })

    await page.goto(`/agents/${agent.slug}`)
    const sidebarRow = (id: string) => page.locator(`[data-testid="session-item-${id}"]`)
    await expect(sidebarRow(newest.id)).toBeVisible()
    const expand = page.getByTestId('home-see-all-sessions')
    await expect(expand).toBeVisible()
    expect(recentReads).toBeGreaterThan(0)
    expect(fullReads).toBe(0)

    const fullList = page.waitForResponse(response => isFullRead(URL.parse(response.url())!) && response.ok())
    await expand.click()
    await (await fullList).finished()
    const readsOnExpansion = recentReads

    // While expanded, the full list supplies the sidebar without a second read.
    const fresh = await createSession(request, agent, `Fresh ${uniqueName(testInfo, 'live')}`)
    await expect(sidebarRow(fresh.id)).toBeVisible()
    await waitForSessionIdle(request, agent, fresh)
    await expect(sidebarRow(fresh.id)).toBeVisible()
    expect(recentReads).toBe(readsOnExpansion)

    // Leave the home with the slice's own read held: the row keeps the session
    // the home's read brought in, before and after that read lands.
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    let heldReads = 0
    await page.route(isRecentRead, async (route) => {
      heldReads += 1
      await held
      await route.continue()
    })
    await sidebarRow(newest.id).click()
    await expect(page.locator('[data-testid="message-list"]')).toBeVisible()
    await expect(sidebarRow(fresh.id)).toBeVisible()
    await expect(sidebarRow(newest.id)).toBeVisible()
    // The slice may still be fresh from the home's last read, and then reads nothing.
    const landed = heldReads > 0 ? page.waitForResponse((res) => isRecentRead(URL.parse(res.url())!)) : Promise.resolve(null)
    release()
    await landed
    await expect(sidebarRow(fresh.id)).toBeVisible()
  })
})
