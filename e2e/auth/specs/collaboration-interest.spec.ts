import { test, expect } from '@playwright/test'
import { seedBigTeam } from '../fixtures/big-team'

type ObservedWindow = Window & { notifications?: EventSource }

test('a lost heartbeat and repeated stream replacements still converge without a page reload', async ({ page, baseURL }) => {
  test.setTimeout(90_000)
  const team = await seedBigTeam(page, baseURL, 'interest-recovery')
  const person = team.readers[0]
  const move = async (here: boolean) => {
    const location = here ? { kind: 'session', agentSlug: team.agentSlug, sessionId: team.sessionId }
      : { kind: 'agent', agentSlug: team.agentSlug, page: 'home' }
    const response = await person.request.post('/api/presence', {
      data: { state: 'here', tabId: 'reporter-tab', location },
    })
    expect(response.ok()).toBeTruthy()
  }
  try {
    await page.addInitScript(() => {
      const Native = EventSource
      window.EventSource = class extends Native {
        constructor(url: string | URL, options?: EventSourceInit) {
          super(url, options)
          if (String(url).includes('/api/notifications/stream')) (window as ObservedWindow).notifications = this
        }
      }
    })
    let dropped = 0
    await page.route('**/api/presence', route => {
      dropped++
      return route.fulfill({ json: { ok: true } })
    })
    await move(true)
    await page.goto(team.sessionUrl)
    const row = page.getByTestId('presence-row-session')
    const present = /^Here now: Kit Kovac/
    const absent = /^Nobody else is here/
    await expect(row).toHaveAccessibleName(present, { timeout: 20_000 })
    expect(dropped).toBeGreaterThan(0)
    const batch = '**/api/agents/presence/batch'
    const fallback = page.waitForResponse(batch)
    await move(false)
    expect((await fallback).ok()).toBeTruthy()
    await expect(row).toHaveAccessibleName(absent)
    await page.unroute('**/api/presence')
    for (let attempt = 0; attempt < 3; attempt++) {
      const ready = page.waitForResponse('**/api/presence', { timeout: 10_000 })
      const snapshot = page.waitForResponse(batch, { timeout: 10_000 })
      await page.evaluate(() => {
        const stream = (window as ObservedWindow).notifications!
        stream.close()
        stream.dispatchEvent(new Event('error'))
      })
      await move(true)
      expect((await ready).ok()).toBeTruthy()
      expect((await snapshot).ok()).toBeTruthy()
      await expect(row).toHaveAccessibleName(present)
      await page.route(batch, route => route.abort())
      await move(false)
      await expect(row).toHaveAccessibleName(absent)
      await page.unroute(batch)
    }
  } finally { await team.dispose() }
})
