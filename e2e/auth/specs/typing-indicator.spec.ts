import { test, expect, type Browser, type BrowserContext, type BrowserContextOptions, type Locator, type Page } from '@playwright/test'
import { AuthPage } from '../pages/auth.page'
import { AppPage } from '../../pages/app.page'
import { SessionPage } from '../../pages/session.page'

/**
 * Regression test for SUP-158:
 * "Auth mode — sometimes will show own user's typing indicator while they type
 *  (should not show self)".
 *
 * The typing indicator is a shared-session (auth mode) feature: when a peer is
 * typing in the same session, the others see a bubble with three dots. The server
 * broadcasts the `user_typing` event to EVERY SSE client of the session —
 * including the user who triggered it — so the sender's own browser receives an
 * echo of its own typing event. Peer *messages* are self-filtered on the client
 * (sender.id === user.id), but the typing indicator is not, so the sender ends
 * up rendering a typing bubble for themselves.
 *
 * This test runs with a single user: they type into their own session composer
 * and must NOT see a typing indicator. With the bug present, the self-echo makes
 * the indicator appear; with the fix, it stays hidden.
 *
 * Uses a fresh isolated context (base `test`, not the multi-user fixture) so it
 * doesn't couple to the serial auth-flow / auth-settings narratives. The auth
 * suite leaves signup in "open" mode, and a fresh DB makes the first signup an
 * admin — either way a unique-email signup lands in the app.
 */
test('auth mode: a user does not see their own typing indicator', async ({ page }) => {
  const authPage = new AuthPage(page)
  const appPage = new AppPage(page)
  const sessionPage = new SessionPage(page)

  const unique = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const user = {
    name: 'Typing Tester',
    email: `typing-${unique}@test.com`,
    password: 'password123',
  }

  // Sign up a fresh user and land in the app.
  await page.goto('/')
  await authPage.expectVisible()
  await authPage.signUp(user.name, user.email, user.password)
  await appPage.waitForAppLoaded()
  await appPage.dismissWizardIfVisible()

  // Create an agent and open its first session (the typing indicator only
  // renders inside the session chat view, and the typing POST only fires once a
  // sessionId exists). The create page (name, job, add-ons, teammates)
  // creates the agent and its first session and navigates to it.
  await page.locator('[data-testid="new-agent-button"]').click()
  await expect(page.locator('[data-testid="new-agent-page"]')).toBeVisible({ timeout: 10000 })
  await page.locator('[data-testid="agent-identity-name"]').fill('Typing Test Agent')
  await page.locator('[data-testid="agent-identity-continue"]').click()
  await page.locator('[data-testid="create-agent-prompt"]').fill('Hello from the typing test')
  await page.locator('[data-testid="create-agent-continue"]').click()
  await page.locator('[data-testid="create-agent-addons-continue"]').click()
  await expect(page.locator('[data-testid="agent-teammates-step"]')).toBeVisible()
  await page.locator('[data-testid="create-agent-finish"]').click()

  // We're now in the session chat view: wait for it to settle.
  await expect(page.locator('[data-testid="message-list"]')).toBeVisible({ timeout: 15000 })
  await sessionPage.waitForUserMessageCount(1)
  await sessionPage.waitForResponse(15000)

  // Type into the per-session composer WITHOUT sending. The first keystroke fires
  // the debounced typing notification, which the server echoes back to us over SSE.
  const composer = page.locator('[data-testid="message-input"]')
  await expect(composer).toBeVisible()

  const typingPosted = page.waitForResponse(
    (res) => res.url().includes('/typing') && res.request().method() === 'POST',
    { timeout: 10000 }
  )
  await composer.click()
  // Typing spans ~0.5s; the first keystroke fires the (debounced) typing POST
  // immediately, so the server's self-echo round-trips and is processed before
  // pressSequentially even returns.
  await composer.pressSequentially('typing a message…', { delay: 30 })

  // Confirm the typing event reached the server and broadcast (proves the
  // pipeline ran — otherwise the assertion below could pass vacuously).
  await typingPosted

  // The bug: the self-echo renders the user's OWN typing indicator. With the bug
  // present it is already visible by now and stays up for a 5s auto-clear window;
  // toBeHidden therefore keeps failing until it gives up. The 3s timeout is
  // deliberately shorter than that 5s auto-clear, so the auto-clear cannot turn
  // this into a false pass. With the fix, the indicator is never rendered.
  const indicator = page.locator('[data-testid="typing-indicator"]')
  await expect(indicator, 'a user must never see their OWN typing indicator').toBeHidden({ timeout: 3000 })
})

interface SharedSession {
  /** The reader's page and each typist's page, all open on the same session. */
  reader: Page
  typists: { name: string; page: Page }[]
  close: () => Promise<void>
}

/**
 * One shared agent with one session, open in a browser per person. The reader
 * owns the agent; the others are members who may write in it. People are made
 * through the API (the sign-up form is the first test's business), and each
 * gets a context of their own, so nothing is shared with another spec.
 */
async function openSharedSession(browser: Browser, baseURL: string | undefined, typistNames: string[], readerOptions: BrowserContextOptions = {}): Promise<SharedSession> {
  const stamp = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const contexts: BrowserContext[] = []
  const people: { id: string; name: string; context: BrowserContext }[] = []
  for (const [index, name] of ['Maya Reader', ...typistNames].entries()) {
    const context = await browser.newContext({ baseURL, ...(index === 0 ? readerOptions : {}) })
    contexts.push(context)
    const response = await context.request.post('/api/auth/sign-up/email', {
      data: { name, email: `typing-${stamp}-${index}@example.test`, password: 'TypingTogether123!' },
    })
    expect(response.ok()).toBeTruthy()
    const { user } = await response.json()
    people.push({ id: user.id, name, context })
    expect((await context.request.put('/api/user-settings', { data: { setupCompleted: true } })).ok()).toBeTruthy()
  }
  const [reader, ...typists] = people

  const created = await reader.context.request.post('/api/agents', { data: { name: `Typing Together ${stamp}` } })
  expect(created.ok()).toBeTruthy()
  const { slug } = await created.json()
  for (const typist of typists) {
    expect((await reader.context.request.post(`/api/agents/${slug}/access`, { data: { userId: typist.id, role: 'user' } })).ok()).toBeTruthy()
  }
  const session = await reader.context.request.post(`/api/agents/${slug}/sessions`, { data: { message: 'Shall we plan the launch?' } })
  expect(session.ok()).toBeTruthy()
  const sessionId = (await session.json()).id as string

  const pages = await Promise.all(people.map(async (person) => {
    const page = await person.context.newPage()
    await page.goto(`/agents/${slug}/sessions/${sessionId}`)
    await expect(page.locator('[data-testid="message-list"]')).toBeVisible({ timeout: 30_000 })
    // The mock agent's reply: the turn is over and every composer is free.
    await new SessionPage(page).waitForResponse(30_000)
    return page
  }))
  return {
    reader: pages[0],
    typists: typists.map((typist, index) => ({ name: typist.name, page: pages[index + 1] })),
    close: async () => { await Promise.all(contexts.map((context) => context.close())) },
  }
}

/** The names on the avatars beside the typing bubble, in the order drawn. */
async function typingFaces(indicator: Locator): Promise<(string | null)[]> {
  return indicator.getByRole('img', { includeHidden: true }).evaluateAll((faces) => faces.map((face) => face.getAttribute('aria-label')))
}

/** The dots' running animations: the names of the keyframes each dot is playing. */
async function runningDotAnimations(indicator: Locator): Promise<string[]> {
  return indicator.getByTestId('typing-dot').evaluateAll((dots) => dots.flatMap((dot) =>
    dot.getAnimations().filter((animation) => animation.playState === 'running').map((animation) => (animation as CSSAnimation).animationName)))
}

test('auth mode: two people typing at once are both shown, and one sending leaves the other', async ({ browser, baseURL }) => {
  test.setTimeout(120_000)
  const shared = await openSharedSession(browser, baseURL, ['Sam Rivera', 'Leo Park'])
  let leoIsTyping = true
  let leoTyping: Promise<void> | undefined
  try {
    const [sam, leo] = shared.typists
    const indicator = shared.reader.locator('[data-testid="typing-indicator"]')

    const samComposer = sam.page.locator('[data-testid="message-input"]')
    await samComposer.click()
    await samComposer.pressSequentially('Sam is writing', { delay: 30 })
    await expect.poll(() => typingFaces(indicator), { timeout: 10_000 }).toEqual(['Sam Rivera'])

    // Leo types without stopping until the test ends, as someone composing a
    // long message does: the composer reports again every three seconds, so
    // Leo stays in the list for as long as this runs.
    const leoComposer = leo.page.locator('[data-testid="message-input"]')
    await leoComposer.click()
    leoTyping = (async () => {
      while (leoIsTyping) await leoComposer.pressSequentially('Leo is writing ', { delay: 60 })
    })().catch(() => { /* the page closed under a keystroke at the end of the test */ })

    // One bubble for both, each with a face, in the order they started; the
    // dots move, and the status line names them for a screen reader.
    await expect.poll(() => typingFaces(indicator), { timeout: 10_000 }).toEqual(['Sam Rivera', 'Leo Park'])
    await expect(indicator).toHaveCount(1)
    await expect(indicator.getByRole('img', { includeHidden: true })).toHaveCount(2)
    for (const face of await indicator.getByRole('img', { includeHidden: true }).all()) await expect(face).toBeVisible()
    expect(await runningDotAnimations(indicator)).toEqual(['typing-dot', 'typing-dot', 'typing-dot'])
    await expect(shared.reader.locator('[data-testid="typing-announcement"]')).toHaveText('Sam Rivera and Leo Park are typing')

    // Sam sends. Sam's message arrives and Sam leaves the bubble; Leo, still
    // typing, stays in it without a break.
    await samComposer.press('Enter')
    await expect(shared.reader.getByText('Sam is writing', { exact: true })).toBeVisible({ timeout: 15_000 })
    expect(await typingFaces(indicator)).toEqual(['Leo Park'])

    // From here on, note every set of faces the bubble ever shows, the empty
    // set included: a bubble that blinks out and back would be caught.
    await shared.reader.evaluate(() => {
      const seen = new Set<string>()
      const read = () => seen.add(
        [...document.querySelectorAll('[data-testid="typing-indicator"] [role="img"]')].map((face) => face.getAttribute('aria-label')).join(', '))
      read()
      new MutationObserver(read).observe(document.querySelector('[data-testid="message-list"]')!, { childList: true, subtree: true, attributes: true })
      ;(window as unknown as { typingFacesSeen: Set<string> }).typingFacesSeen = seen
    })
    // The agent's turn on Sam's message starts and ends, which used to clear
    // the bubble; and Leo's composer reports three more times, three seconds
    // apart, so more than the five seconds an entry lives without one go by.
    const leoReports = () => leo.page.waitForResponse((res) => res.url().includes('/typing') && res.request().method() === 'POST', { timeout: 15_000 })
    for (let report = 0; report < 3; report++) await leoReports()
    await new SessionPage(shared.reader).waitForAssistantMessageCount(2, 30_000)
    expect(await shared.reader.evaluate(() => [...(window as unknown as { typingFacesSeen: Set<string> }).typingFacesSeen])).toEqual(['Leo Park'])
  } finally {
    leoIsTyping = false
    await shared.close()
    await leoTyping
  }
})

test('auth mode: with reduced motion the typing dots stand still', async ({ browser, baseURL }) => {
  test.setTimeout(90_000)
  const shared = await openSharedSession(browser, baseURL, ['Sam Rivera'], { reducedMotion: 'reduce' })
  try {
    const indicator = shared.reader.locator('[data-testid="typing-indicator"]')
    const samComposer = shared.typists[0].page.locator('[data-testid="message-input"]')
    await samComposer.click()
    await samComposer.pressSequentially('Sam is writing', { delay: 30 })

    await expect.poll(() => typingFaces(indicator), { timeout: 10_000 }).toEqual(['Sam Rivera'])
    const dots = indicator.getByTestId('typing-dot')
    await expect(dots).toHaveCount(3)
    // Still and at full strength: no animation is running or even assigned.
    expect(await runningDotAnimations(indicator)).toEqual([])
    expect(await dots.evaluateAll((all) => all.map((dot) => getComputedStyle(dot).animationName))).toEqual(['none', 'none', 'none'])
    expect(await indicator.evaluate((row) => row.getAnimations({ subtree: true }).length)).toBe(0)
  } finally {
    await shared.close()
  }
})
