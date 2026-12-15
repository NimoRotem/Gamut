import { test, expect, type Locator } from '@playwright/test'
import { boxOf, isInside, layoutSettled, overlaps, resizeWindow, seedBigTeam, stackFaces } from '../fixtures/big-team'

/**
 * The session header's row with a big team: thirteen people can open the
 * agent, and ten of them wrote in the session the owner is looking at.
 */

/** The box a row of the list scrolls in: its nearest ancestor that scrolls its content. */
async function scrollBoxOf(row: Locator) {
  return row.evaluate((element) => {
    let box = element.parentElement
    while (box && !['auto', 'scroll'].includes(getComputedStyle(box).overflowY)) box = box.parentElement
    if (!box) throw new Error('the row is not inside a box that scrolls')
    const { x, y, width, height } = box.getBoundingClientRect()
    return { x, y, width, height, scrollHeight: box.scrollHeight, clientHeight: box.clientHeight }
  })
}

test('a big team\'s session header shows four faces and how many more took part, and its list names everyone and scrolls', async ({ page, baseURL }) => {
  test.setTimeout(90_000)
  const team = await seedBigTeam(page, baseURL, 'big-team-took-part')
  try {
    await page.goto(team.sessionUrl)
    const row = page.getByTestId('presence-row-session')
    await expect(row).toBeVisible({ timeout: 20_000 })

    // Five circles whatever the team's size: the first four who wrote, faded
    // (nobody is here), then one circle for the six who are not drawn.
    expect(await stackFaces(row)).toEqual(team.writers.slice(0, 4).map(person => ({ name: person.name, faded: true })))
    await expect(page.getByTestId('presence-row-session-count')).toHaveText('+6')
    await expect(page.getByTestId('presence-row-session-count')).toHaveAttribute('title', '6 more')
    // A screen reader hears three of the ten names and a count of the rest.
    await expect(row).toHaveAccessibleName(`Nobody else is here. Took part: ${team.writers.slice(0, 3).map(person => person.name).join(', ')} and 7 more. Show everyone`)

    await row.click()
    const list = page.getByTestId('presence-row-session-list')
    await expect(list.getByRole('region', { name: 'Took part' }).getByRole('listitem')).toHaveText(team.writers.map(person => new RegExp(person.name)))
    // Everyone who can open the agent has a row, the two who never wrote included.
    const rows = list.getByRole('listitem')
    await expect(rows).toHaveCount(13)
    for (const person of [team.owner, ...team.writers, ...team.readers]) await expect(rows.filter({ hasText: person.name })).toHaveCount(1)

    // Thirteen rows are taller than the list's box (at most 420px): it scrolls, and the last row can be reached.
    const lastRow = rows.last()
    const before = await scrollBoxOf(lastRow)
    expect(before.clientHeight).toBeLessThanOrEqual(420)
    expect(before.scrollHeight).toBeGreaterThan(before.clientHeight)
    expect(isInside(await boxOf(lastRow), before)).toBe(false)
    await lastRow.scrollIntoViewIfNeeded()
    expect(isInside(await boxOf(lastRow), await scrollBoxOf(lastRow))).toBe(true)
    await expect(lastRow).toBeInViewport()
  } finally {
    await team.dispose()
  }
})

test('a big team\'s row fits a narrow window\'s and a phone\'s header beside the other controls', async ({ page, baseURL }) => {
  test.setTimeout(90_000)
  const team = await seedBigTeam(page, baseURL, 'big-team-narrow')
  try {
    await page.goto(team.sessionUrl)
    const row = page.getByTestId('presence-row-session')
    await expect(row).toBeVisible({ timeout: 20_000 })
    const header = page.locator('header').filter({ has: row })
    const sessionName = page.getByTestId('session-breadcrumb')

    for (const size of [
      { name: 'a small laptop', width: 1024, height: 768, phone: false },
      // 768px is the narrowest window that still has the desktop layout (use-mobile.ts).
      { name: 'the narrowest desktop window', width: 768, height: 720, phone: false },
      { name: 'a phone', width: 390, height: 844, phone: true },
    ]) {
      await test.step(`${size.name} (${size.width}px)`, async () => {
        await resizeWindow(page, size)
        // The phone layout swaps the agent's status chip for a menu button.
        const menu = page.getByTestId('agent-mobile-menu')
        await expect(menu).toBeVisible({ visible: size.phone })
        // The drawer's toggle is drawn into the header from the body, a moment
        // after the header itself, and moves the row over when it lands. Measured
        // before that, the row's box is stale and looks as if the toggle sat on it.
        await expect(page.getByTestId('header-tray-slot').getByRole('button')).toBeVisible()
        await layoutSettled(page)

        // The row is as wide as on a wide window: its size follows the cap, not the window.
        expect(await stackFaces(row)).toHaveLength(4)
        await expect(page.getByTestId('presence-row-session-count')).toHaveText('+6')

        // Nothing spills: no sideways scroll on the page or in the header, and the row is inside the header.
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
        expect(await header.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
        const headerBox = await boxOf(header)
        const rowBox = await boxOf(row)
        expect(isInside(rowBox, headerBox)).toBe(true)
        expect(isInside(await boxOf(page.getByTestId('presence-row-session-count')), rowBox)).toBe(true)

        // The header's other controls are still there, inside it, and clear of the row and of each other.
        const controls = [
          header.locator('[data-sidebar="trigger"]'),
          page.getByTestId('breadcrumb-trail'),
          page.getByTestId('header-tray-slot').getByRole('button'),
          ...(size.phone ? [menu] : []),
        ]
        const boxes = [rowBox]
        for (const control of controls) {
          await expect(control).toBeVisible()
          const box = await boxOf(control)
          expect(isInside(box, headerBox)).toBe(true)
          for (const other of boxes) expect(overlaps(box, other)).toBe(false)
          boxes.push(box)
        }
        // The breadcrumb gives up the room the row takes, and still shows the start of the session's name.
        const trailBox = await boxOf(page.getByTestId('breadcrumb-trail'))
        const nameBox = await boxOf(sessionName)
        expect(trailBox.x + trailBox.width - nameBox.x).toBeGreaterThanOrEqual(48)

        // The list opens inside the window at every size.
        await row.click()
        const list = page.getByTestId('presence-row-session-list')
        await expect(list).toBeVisible()
        expect(isInside(await boxOf(list), { x: 0, y: 0, width: size.width, height: size.height })).toBe(true)
        await page.keyboard.press('Escape')
        await expect(list).toHaveCount(0)
      })
    }
  } finally {
    await team.dispose()
  }
})
