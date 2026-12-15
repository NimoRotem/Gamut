import { test, expect, type Locator, type Page } from '@playwright/test'
import { AppPage } from '../pages/app.page'
import { AgentPage } from '../pages/agent.page'
import { SessionPage } from '../pages/session.page'

/**
 * Allow/review/block launch policies for subagents (Task) and workflows.
 *
 * The mock scenarios stream a `Workflow` / `Task` tool_use through the real
 * agent's live sessions, which apply the real policy gate (defaults: subagents
 * allow, workflows review) and broadcasts `capability_review_request`. The
 * card's decisions hit the real /capability-review route, which resolves or
 * rejects the mock container's pending input — same wiring as production.
 *
 * Sequential (opts out of fullyParallel): the settings test temporarily
 * flips GLOBAL policies, which would race the review-card tests in sibling
 * workers.
 */
test.describe.configure({ mode: 'default' })
test.describe('Capability launch review', () => {
  let appPage: AppPage
  let agentPage: AgentPage
  let sessionPage: SessionPage
  let testAgentName: string

  const reviewCard = (page: import('@playwright/test').Page) =>
    page.locator('[data-testid="capability-review-request"]')

  test.beforeEach(async ({ page }, testInfo) => {
    appPage = new AppPage(page)
    agentPage = new AgentPage(page)
    sessionPage = new SessionPage(page)

    await appPage.goto()
    await appPage.waitForAgentsLoaded()

    testAgentName = `Capability Agent ${testInfo.workerIndex}-${Date.now()}`
    await agentPage.createAgent(testAgentName)
  })

  test('workflow launch under default settings shows the rich review card', async ({ page }) => {
    await sessionPage.sendMessage('launch workflow')

    const card = reviewCard(page)
    await expect(card).toBeVisible({ timeout: 15000 })

    // Rich pre-flight display parsed from the script meta
    await expect(card).toContainText('sample-audit')
    await expect(card).toContainText('Audit the sample data set')
    await expect(card).toContainText('2 phases')
    await expect(card).toContainText('Scan')
    await expect(card).toContainText('Verify')
  })

  test('Run approves the launch and the turn completes', async ({ page }) => {
    await sessionPage.sendMessage('launch workflow')
    await expect(reviewCard(page)).toBeVisible({ timeout: 15000 })

    await page.locator('[data-testid="capability-review-allow-once-btn"]').click()

    await expect(reviewCard(page)).toHaveCount(0, { timeout: 10000 })
    await sessionPage.waitForInputEnabled(15000)
  })

  test('Block declines the launch and the turn continues', async ({ page }) => {
    await sessionPage.sendMessage('launch workflow')
    await expect(reviewCard(page)).toBeVisible({ timeout: 15000 })

    await page.locator('[data-testid="capability-review-deny-btn"]').click()

    await expect(reviewCard(page)).toHaveCount(0, { timeout: 10000 })
    // The deny is a tool result the model adapts to — the session must settle,
    // not error out.
    await sessionPage.waitForInputEnabled(15000)
  })

  test('Allow for this session suppresses the next review prompt', async ({ page }) => {
    await sessionPage.sendMessage('launch workflow')
    await expect(reviewCard(page)).toBeVisible({ timeout: 15000 })

    // The agent's owner gets a menu: session grant or an agent-wide allow.
    await page.locator('[data-testid="capability-review-always-allow-btn"]').click()
    await page.locator('[data-testid="capability-review-allow-session"]').click()
    await expect(reviewCard(page)).toHaveCount(0, { timeout: 10000 })
    await sessionPage.waitForInputEnabled(15000)

    // Second launch in the same session: the host-side grant suppresses the
    // review broadcast entirely. Wait for the full turn to settle — an
    // unwanted card would still be showing (nothing ever resolves it).
    await sessionPage.sendMessage('launch workflow')
    await sessionPage.waitForInputEnabled(15000)
    await expect(reviewCard(page)).toHaveCount(0)
  })

  test('Always allow for this agent stops prompts in new sessions and shows on the agent home', async ({ page }) => {
    await sessionPage.sendMessage('launch workflow')
    await expect(reviewCard(page)).toBeVisible({ timeout: 15000 })

    await page.locator('[data-testid="capability-review-always-allow-btn"]').click()
    await page.locator('[data-testid="capability-review-always-allow-agent"]').click()
    await expect(reviewCard(page)).toHaveCount(0, { timeout: 10000 })
    await sessionPage.waitForInputEnabled(15000)

    // A fresh session of the same agent: the override is the policy now.
    const slug = new URL(page.url()).pathname.split('/')[2]
    await page.goto(`/agents/${slug}`)
    await sessionPage.sendMessage('launch workflow')
    await sessionPage.waitForInputEnabled(15000)
    await expect(reviewCard(page)).toHaveCount(0)

    await page.goto(`/agents/${slug}`)
    await page.locator('[data-testid="home-advanced-settings-toggle"]').click()
    await expect(page.locator('[data-testid="home-capability-workflows-trigger"]')).toHaveText('Allow')
  })

  test('subagent launches do not prompt under the default allow policy', async ({ page }) => {
    await sessionPage.sendMessage('launch subagent')

    // Wait for the whole turn (including the Task tool_use) to settle — an
    // unwanted card would still be showing (nothing ever resolves it).
    await sessionPage.waitForInputEnabled(15000)
    await expect(reviewCard(page)).toHaveCount(0)
  })
})

/**
 * Picks a decision from a row's policy dropdown and waits for its menu to leave the page. The menu fades out, so a
 * second dropdown opened straight after would find two of each item.
 */
async function pickPolicy(page: Page, row: Locator, decision: 'allow' | 'review' | 'block') {
  await row.locator('[data-testid="policy-dropdown-trigger"]').click()
  const item = page.locator('[data-testid="policy-menu-' + decision + '"]')
  await item.click()
  await expect(item).toHaveCount(0)
}

test.describe('Capability policy settings', () => {
  test('three-way controls persist and blocking subagents warns first', async ({ page }) => {
    const appPage = new AppPage(page)
    await appPage.goto()
    await appPage.waitForAgentsLoaded()

    await page.locator('[data-testid="settings-button"]').click()
    await expect(page.locator('[data-testid="global-settings-page"]')).toBeVisible()
    await page.locator('[data-testid="settings-nav-capabilities"]').click()

    const subagentsToggle = page.locator('[data-testid="capability-policy-subagents"]')
    const workflowsToggle = page.locator('[data-testid="capability-policy-workflows"]')

    // Defaults: subagents allow, workflows review
    await expect(subagentsToggle.locator('[data-testid="policy-dropdown-trigger"]')).toHaveAttribute('data-decision', 'allow')
    await expect(workflowsToggle.locator('[data-testid="policy-dropdown-trigger"]')).toHaveAttribute('data-decision', 'review')

    // Selecting block for subagents opens the warning instead of applying
    await pickPolicy(page, subagentsToggle, 'block')
    await expect(page.locator('[data-testid="block-subagents-use-review"]')).toBeVisible()

    // Cancel applies nothing
    await page.locator('[data-testid="block-subagents-cancel"]').click()
    await expect(page.locator('[data-testid="block-subagents-use-review"]')).toHaveCount(0)
    await expect(subagentsToggle.locator('[data-testid="policy-dropdown-trigger"]')).toHaveAttribute('data-decision', 'allow')

    // Take the recommended path — review is applied, not block
    await pickPolicy(page, subagentsToggle, 'block')
    await expect(page.locator('[data-testid="block-subagents-use-review"]')).toBeVisible()
    await page.locator('[data-testid="block-subagents-use-review"]').click()
    await expect(subagentsToggle.locator('[data-testid="policy-dropdown-trigger"]')).toHaveAttribute('data-decision', 'review', { timeout: 10000 })
    await expect(subagentsToggle.locator('[data-testid="policy-dropdown-trigger"]')).not.toHaveAttribute('data-decision', 'block')

    // Workflows -> allow persists across reload
    await pickPolicy(page, workflowsToggle, 'allow')
    await expect(workflowsToggle.locator('[data-testid="policy-dropdown-trigger"]')).toHaveAttribute('data-decision', 'allow', { timeout: 10000 })

    await page.reload()
    await expect(page.locator('[data-testid="global-settings-page"]')).toBeVisible()
    await expect(page.locator('[data-testid="capability-policy-workflows"] [data-testid="policy-dropdown-trigger"]')).toHaveAttribute('data-decision', 'allow', { timeout: 10000 })

    // Restore defaults so other specs see the stock policy
    await pickPolicy(page, page.locator('[data-testid="capability-policy-workflows"]'), 'review')
    await expect(page.locator('[data-testid="capability-policy-workflows"] [data-testid="policy-dropdown-trigger"]')).toHaveAttribute('data-decision', 'review', { timeout: 10000 })
    const subagents = page.locator('[data-testid="capability-policy-subagents"]')
    await pickPolicy(page, subagents, 'allow')
    await expect(subagents.locator('[data-testid="policy-dropdown-trigger"]')).toHaveAttribute('data-decision', 'allow', { timeout: 10000 })
  })
})
