import { expect, request as apiRequest, type APIRequestContext, type Locator, type Page } from '@playwright/test'

/** Twelve teammates of the owner, named so their order reads at a glance. */
const TEAMMATE_NAMES = [
  'Ada Abara', 'Ben Brandt', 'Cleo Castro', 'Dev Desai', 'Eli Egan', 'Fay Fontaine',
  'Gus Grant', 'Hana Hirano', 'Ivo Ilves', 'Jun Jeong', 'Kit Kovac', 'Lia Lund',
] as const
/** How many of the teammates write in the session; the rest only have access. */
const WRITER_COUNT = 10

export interface BigTeamPerson {
  id: string
  name: string
  /** Signed in as this person: what they post goes out under their name. */
  request: APIRequestContext
}

export interface BigTeam {
  agentName: string
  agentSlug: string
  /** `/api/agents/<slug>` */
  endpoint: string
  sessionId: string
  sessionUrl: string
  /** The account `page` is signed in as. Wrote nothing in the session. */
  owner: BigTeamPerson
  /** Ten teammates who each wrote once in the session, in the order they wrote. */
  writers: BigTeamPerson[]
  /** Two teammates (viewers) who can open the agent and never wrote. */
  readers: BigTeamPerson[]
  dispose: () => Promise<void>
}

/**
 * A shared agent with thirteen people and one session ten of them wrote in,
 * seeded through the API so a spec spends its time on what it checks. `page`
 * becomes the owner, who writes nothing: the session's header leaves the
 * viewer out of its row, so every writer is someone the owner sees there.
 */
export async function seedBigTeam(page: Page, baseURL: string | undefined, label: string): Promise<BigTeam> {
  const stamp = Date.now()
  // Thirteen people sign up from thirteen machines. Sent without an address,
  // they would all count as one client against the limit on auth requests
  // (100 per client in 15 minutes, src/api/middleware/rate-limit.ts), which
  // the other specs on this server share. 198.51.100.0/24 is reserved for tests.
  const addressOf = (index: number) => ({ 'x-forwarded-for': `198.51.100.${index + 1}` })
  const signUp = async (request: APIRequestContext, name: string, index: number): Promise<BigTeamPerson> => {
    const response = await request.post('/api/auth/sign-up/email', {
      headers: addressOf(index),
      data: { name, email: `${label}-${stamp}-${index}@example.test`, password: 'CollaborationTesting123!' },
    })
    expect(response.ok()).toBeTruthy()
    const { user } = await response.json() as { user: { id: string } }
    expect((await request.put('/api/user-settings', { data: { setupCompleted: true } })).ok()).toBeTruthy()
    return { id: user.id, name, request }
  }

  const owner = await signUp(page.request, 'Olive Owner', 0)
  const teammates: BigTeamPerson[] = []
  for (const [index, name] of TEAMMATE_NAMES.entries()) {
    // A cookie jar of their own, with no browser window behind it.
    teammates.push(await signUp(await apiRequest.newContext({ baseURL }), name, index + 1))
  }
  const writers = teammates.slice(0, WRITER_COUNT)
  const readers = teammates.slice(WRITER_COUNT)

  const agentName = 'Big Team'
  const created = await page.request.post('/api/agents', { data: { name: agentName } })
  expect(created.ok()).toBeTruthy()
  const { slug } = await created.json() as { slug: string }
  const endpoint = `/api/agents/${slug}`
  for (const person of writers) expect((await page.request.post(`${endpoint}/access`, { data: { userId: person.id, role: 'user' } })).ok()).toBeTruthy()
  for (const person of readers) expect((await page.request.post(`${endpoint}/access`, { data: { userId: person.id, role: 'viewer' } })).ok()).toBeTruthy()

  // The first writer starts the session, which runs one turn of the mock agent.
  const started = await writers[0].request.post(`${endpoint}/sessions`, { data: { message: `${writers[0].name} starts this one` } })
  expect(started.ok()).toBeTruthy()
  const sessionId = (await started.json() as { id: string }).id
  // A message posted while the mock agent is mid-turn loses its sender.
  await expect.poll(async () => {
    const body = await (await page.request.get(`${endpoint}/sessions/${sessionId}`)).json() as { isActive?: boolean }
    return body.isActive
  }, { timeout: 30_000 }).toBe(false)
  // The others append without starting a turn (`shouldQuery: false`), one
  // after another so the order they first wrote in is the order of `writers`.
  for (const person of writers.slice(1)) {
    const posted = await person.request.post(`${endpoint}/sessions/${sessionId}/messages`, { data: { content: `${person.name} adds a note`, shouldQuery: false } })
    expect(posted.ok()).toBeTruthy()
  }
  const read = await (await page.request.get(`${endpoint}/sessions/${sessionId}`)).json() as { participants?: { id: string }[] }
  expect(read.participants?.map(person => person.id)).toEqual(writers.map(person => person.id))

  return {
    agentName, agentSlug: slug, endpoint, sessionId, sessionUrl: `/agents/${slug}/sessions/${sessionId}`,
    owner, writers, readers,
    dispose: async () => { await Promise.all(teammates.map(person => person.request.dispose())) },
  }
}

/**
 * A stack's faces, left to right: whose each is, and whether it is drawn faded
 * (took part, not here now). The stack is decoration, so its faces are hidden
 * from the accessibility tree.
 */
export async function stackFaces(stack: Locator): Promise<{ name: string; faded: boolean }[]> {
  return stack.getByRole('img', { includeHidden: true }).evaluateAll(faces => faces.map(face => ({
    name: face.getAttribute('aria-label') ?? '',
    faded: getComputedStyle(face).opacity !== '1',
  })))
}

/**
 * Resolves once nothing on the page has moved for 100ms. A resized window, or
 * a drawer that slides in, takes a few frames to come to rest, and a box
 * measured before then says nothing about the layout.
 */
export async function layoutSettled(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const boxes = () => JSON.stringify([...document.querySelectorAll('[data-testid]')].map(element => {
      const { x, y, width, height } = element.getBoundingClientRect()
      return [x, y, width, height]
    }))
    let before = boxes()
    for (;;) {
      await new Promise(resolve => setTimeout(resolve, 100))
      const now = boxes()
      if (now === before) return
      before = now
    }
  })
}

/** Resizes the window and waits for the layout to come to rest. */
export async function resizeWindow(page: Page, size: { width: number; height: number }): Promise<void> {
  await page.setViewportSize(size)
  await layoutSettled(page)
}

interface Box { x: number; y: number; width: number; height: number }

/** An element's box on the page. Fails when it has none, which is what "not visible" measures as. */
export async function boxOf(locator: Locator): Promise<Box> {
  const box = await locator.boundingBox()
  expect(box, 'the element has a box').not.toBeNull()
  return box!
}

/** Whether `inner` lies wholly inside `outer`, to the half pixel layout rounds by. */
export function isInside(inner: Box, outer: Box): boolean {
  return inner.x >= outer.x - 0.5 && inner.y >= outer.y - 0.5
    && inner.x + inner.width <= outer.x + outer.width + 0.5
    && inner.y + inner.height <= outer.y + outer.height + 0.5
}

/** Whether two boxes share any area. Boxes that only touch along an edge do not. */
export function overlaps(a: Box, b: Box): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
}
