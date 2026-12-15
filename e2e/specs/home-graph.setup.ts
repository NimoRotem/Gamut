/**
 * Opens every page the graph suite opens, once, before its tests start.
 *
 * The dev server compiles a page's modules when a browser first asks for them:
 * about 500 for the agent page, which takes seconds on a busy CI machine.
 * Whichever test opened a page first paid for that inside a 5-second
 * assertion, and the suite runs without retries. Here the wait has room.
 */
import { expect, test as setup, type Locator, type Page } from '@playwright/test'
import { createAgent } from '../helpers/agents'

/** Opens the page again if it does not show: one that lost a module request never recovers by waiting. */
async function open(page: Page, route: string, landmark: Locator) {
  await expect(async () => {
    await page.goto(route)
    await expect(landmark).toBeVisible({ timeout: 20_000 })
  }).toPass({ timeout: 80_000 })
}

setup('compile the pages the graph suite opens', async ({ page, request }) => {
  setup.setTimeout(270_000)
  const agent = await createAgent(request, 'Graph Warm-up')

  await open(page, '/?view=graph', page.getByTestId(`graph-node-agent-${agent.slug}`))
  await open(page, `/agents/${agent.slug}`, page.getByTestId('agent-breadcrumb'))
  await open(page, '/', page.getByTestId('home-view-graph'))

  // The tests expect a board that holds only their own agents.
  const deleted = await request.delete(`/api/agents/${agent.slug}`)
  expect(deleted.ok()).toBe(true)
})
