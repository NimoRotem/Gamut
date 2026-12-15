import { test, expect } from '@playwright/test'
import { createAgent, createSession, gotoAgentSession, waitForSessionIdle } from '../helpers/agents'

test('only user clicks open HTML table links in a new tab and the preview stays in place', async ({ page, request, context }, testInfo) => {
  const agent = await createAgent(request, `Link Preview ${testInfo.workerIndex}-${Date.now()}`)
  const session = await createSession(request, agent, 'html preview links')
  await waitForSessionIdle(request, agent, session)

  // The reply also tries to click Report from a script on load.
  const requests: string[] = []
  await context.route('https://example.test/**', async route => {
    requests.push(route.request().url())
    await route.fulfill({ contentType: 'text/html', body: 'Report page' })
  })
  await gotoAgentSession(page, agent, session)
  const preview = page.frameLocator('iframe[title="HTML preview"]')
  const table = preview.getByRole('table')
  await expect(table).toBeVisible()
  await table.evaluate(el => { el.dataset.original = 'yes' })
  await preview.getByRole('link', { name: 'Notes' }).click()

  const [report] = await Promise.all([page.waitForEvent('popup'), table.getByText('Report', { exact: true }).click()])
  await expect(report).toHaveURL('https://example.test/report?year=2026#summary')
  await report.close()
  const [details] = await Promise.all([page.waitForEvent('popup'), table.getByRole('link', { name: 'Details' }).press('Enter')])
  await expect(details).toHaveURL('https://example.test/details')
  await details.close()

  expect(requests).toHaveLength(2)
  await expect(table).toHaveAttribute('data-original', 'yes')
  await expect(page.locator('pre code.language-html')).toHaveCount(0)
})

test('workspace pictures fill an active preview without replacing its form', async ({ page, request }, testInfo) => {
  const agent = await createAgent(request, `Picture Preview ${testInfo.workerIndex}-${Date.now()}`)
  const session = await createSession(request, agent, 'html preview pictures')
  await waitForSessionIdle(request, agent, session)

  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
  const releasePicture = Promise.withResolvers<void>()
  const requestedFrom: string[] = []
  const externalRequests: string[] = []
  await page.route('https://example.test/preview-chart.png', async route => {
    externalRequests.push(route.request().url())
    await route.abort()
  })
  await page.route(`**/api/agents/${agent.slug}/files/uploads/images/preview.png?inline=true`, async route => {
    requestedFrom.push(route.request().frame().url())
    await releasePicture.promise
    await route.fulfill({ contentType: 'application/octet-stream', body: png })
  })
  await page.route('**/files/uploads/images/missing.png?inline=true', route => route.fulfill({ status: 404 }))
  await page.route('**/files/uploads/images/corrupt.png?inline=true', route => route.fulfill({ contentType: 'image/png', body: 'x' }))

  try {
    await gotoAgentSession(page, agent, session)
    const preview = page.frameLocator('iframe[title="HTML preview"]')
    const notes = preview.getByRole('textbox', { name: 'Review notes' })
    const chart = preview.getByAltText('Weekly orders chart')
    await expect.poll(() => requestedFrom.length).toBe(1)
    await expect(chart).toBeHidden()
    await expect(notes).toHaveAttribute('data-ready', 'yes')
    await notes.fill('Keep the weekly view')
    await expect(page.getByRole('button', { name: 'Submit' })).toBeVisible()

    releasePicture.resolve()

    await expect.poll(() => chart.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(1)
    await expect(chart).toBeVisible()
    await expect(preview.getByAltText('Same chart')).toHaveAttribute('src', /^blob:/)
    await expect(notes).toHaveValue('Keep the weekly view')
    await expect(notes).toBeFocused()
    for (const testId of ['remote-picture', 'missing-picture', 'corrupt-picture']) {
      await expect(preview.getByTestId(testId)).toBeHidden()
    }
    expect(requestedFrom).toEqual([page.url()])
    expect(externalRequests).toEqual([])
  } finally {
    releasePicture.resolve()
  }
})
