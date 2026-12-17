import { test, expect, type APIRequestContext, type Locator, type Route } from '@playwright/test'
import fs from 'node:fs'
import { z } from 'zod'
import { agentAvatarSchema, type AgentAvatar } from '@shared/lib/types/agent-avatar'
import { createAgent, createSession, uniqueName } from '../helpers/agents'
import { buildAgentTemplateZip } from '../helpers/agent-template-zip'

async function readAvatar(request: APIRequestContext, slug: string): Promise<AgentAvatar> {
  const response = await request.get(`/api/agents/${slug}`)
  expect(response.ok()).toBeTruthy()
  return agentAvatarSchema.parse((await response.json()).avatar)
}

async function expectAvatar(picker: Locator, avatar: AgentAvatar) {
  await expect(picker).toBeVisible({ timeout: 15000 })
  const orb = picker.locator('[data-avatar-orb]')
  await expect(orb).toHaveAttribute('data-avatar-orb', avatar.color)
  await expect(orb).toHaveAttribute('data-avatar-shape', avatar.shape)
}

test('seasonal decorations follow the agent, the calendar and the viewer’s preference', async ({ page, request }, testInfo) => {
  const agent = await createAgent(request, uniqueName(testInfo, 'Seasonal agent'))
  try {
    // Scope this switch to our page. Other parallel tests share the same user.
    let enabled = true
    let failNextSave = true
    await page.route('**/api/user-settings', async route => {
      if (route.request().method() === 'PUT') {
        const patch = z.object({ avatarAddonsEnabled: z.boolean().optional() }).parse(route.request().postDataJSON())
        if (patch.avatarAddonsEnabled === undefined) return route.continue()
        if (failNextSave) {
          failNextSave = false
          return route.fulfill({ status: 500, json: { error: 'Could not save' } })
        }
        enabled = patch.avatarAddonsEnabled
      }
      const response = await route.fetch({ method: 'GET' })
      await route.fulfill({ response, json: { ...await response.json(), avatarAddonsEnabled: enabled } })
    })
    await page.clock.setFixedTime(new Date(2026, 11, 24, 12))
    await page.goto(`/agents/${agent.slug}`)
    const home = page.getByTestId('agent-identity-trigger')
    const accessory = home.locator('[data-avatar-addon]')
    await expect(accessory).toBeVisible({ timeout: 15_000 })
    const item = (await accessory.getAttribute('data-avatar-addon'))!
    expect(['santa', 'beanie', 'carrot', 'antlers']).toContain(item)
    if ((page.viewportSize()?.width ?? 1280) >= 768) {
      const row = page.locator('[data-sidebar="menu-button"]').filter({ has: page.getByTestId(`agent-item-${agent.slug}`) })
      await expect(row.locator('[data-avatar-addon]')).toHaveAttribute('data-avatar-addon', item)
    }

    const toggle = page.getByRole('switch', { name: 'Seasonal avatar decorations' })
    await page.goto('/settings/general')
    await expect(toggle).toBeChecked()
    await toggle.click()
    await expect(page.getByText('Could not save seasonal avatar decorations')).toBeVisible()
    await expect(toggle).toBeChecked()
    await toggle.click()
    await expect(toggle).not.toBeChecked()
    await page.goto(`/agents/${agent.slug}`)
    await expect(home).toBeVisible()
    await expect(accessory).toHaveCount(0)

    await page.clock.setFixedTime(new Date(2027, 0, 1, 12))
    await page.goto('/settings/general')
    await expect(toggle).not.toBeChecked()
    await toggle.click()
    await expect(toggle).toBeChecked()
    await page.goto(`/agents/${agent.slug}`)
    await expect(accessory).toHaveAttribute('data-avatar-addon', /^(year2027|party|crown|topHat)$/)

    await page.clock.setFixedTime(new Date(2027, 0, 3, 12))
    await page.goto('/settings/general')
    await expect(page.getByLabel('Appearance')).toBeVisible()
    await expect(toggle).toHaveCount(0)
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' })
    await request.delete(`/api/agents/${agent.slug}`)
  }
})

test('older deployments without avatar metadata remain navigable', async ({ page, request }, testInfo) => {
  const agent = await createAgent(request, uniqueName(testInfo, 'Legacy cloud agent'))
  try {
    const session = await createSession(request, agent, 'Existing session')
    const wireAgent = z.object({ avatar: z.unknown().optional() }).passthrough()
    const withoutAvatar = (value: unknown) => {
      const legacy = wireAgent.parse(value)
      delete legacy.avatar
      return legacy
    }
    const legacyResponse = async (route: Route) => {
      const response = await route.fetch()
      const body: unknown = await response.json()
      await route.fulfill({ response, json: Array.isArray(body) ? body.map(withoutAvatar) : withoutAvatar(body) })
    }
    await page.route(/\/api\/agents(?:\/[^/?]+)?(?:\?.*)?$/, legacyResponse)
    const errors: string[] = []
    const avatarWrites: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    page.on('request', req => {
      if (req.method() === 'PUT' && req.url().endsWith('/avatar')) avatarWrites.push(req.url())
    })

    await page.goto('/')
    const card = page.locator(`[data-widget-id="${agent.slug}"]`)
    await expect(card).toBeVisible({ timeout: 15000 })
    await expect(card.locator('[data-avatar-orb]')).toHaveCount(0)
    const link = page.getByTestId(`agent-item-${agent.slug}`)
    const row = link.locator('xpath=ancestor::li[1]')
    await expect(row.locator('[data-avatar-orb]')).toHaveCount(0)
    await row.getByRole('button', { name: 'Expand', exact: true }).click()
    await expect(page.getByTestId(`session-item-${session.id}`)).toBeVisible()

    await link.click()
    await expect(page.getByTestId('home-message-input')).toBeVisible({ timeout: 15000 })
    await expect(page.getByTestId('agent-identity-trigger').locator('[data-avatar-orb]')).toHaveCount(0)
    await expect(page.getByTestId('agent-home-layout').locator('[data-avatar-orb]')).toHaveCount(0)
    await page.reload()
    await expect(page.getByTestId('home-message-input')).toBeVisible({ timeout: 15000 })
    await expect(page.getByTestId('agent-identity-trigger').locator('[data-avatar-orb]')).toHaveCount(0)
    await expect(page.getByText('Something went wrong', { exact: true })).toHaveCount(0)
    expect(errors).toEqual([])
    expect(avatarWrites).toEqual([])
  } finally {
    // The app keeps polling the agent; a refetch still in flight when the page
    // closes would fail the test from inside the route handler.
    await page.unrouteAll({ behavior: 'ignoreErrors' })
    await request.delete(`/api/agents/${agent.slug}`)
  }
})

test('avatar changes persist across reloads and reach another browser', async ({ page, request, browser, baseURL }, testInfo) => {
  const agent = await createAgent(request, uniqueName(testInfo, 'Persistent avatar'))
  const otherBrowser = await browser.newContext({ baseURL })
  try {
    const initial = await readAvatar(request, agent.slug)
    await page.goto(`/agents/${agent.slug}`)
    const picker = page.getByTestId('agent-identity-trigger')
    await expectAvatar(picker, initial)

    // A fresh browser has no local storage or shared query cache.
    const otherPage = await otherBrowser.newPage()
    const streamReady = otherPage.waitForResponse(response => new URL(response.url()).pathname === '/api/notifications/stream')
    await otherPage.goto(`/agents/${agent.slug}`)
    await streamReady
    const otherPicker = otherPage.getByTestId('agent-identity-trigger')
    await expectAvatar(otherPicker, initial)

    await picker.click()
    await page.getByRole('button', { name: 'Bloom', exact: true }).click()
    await page.getByRole('button', { name: 'Red / Amber', exact: true }).click()
    const saved = { color: 'duo-red-amber', shape: 'bloom' } as const
    const saving = page.waitForResponse(response => response.url().endsWith(`/api/agents/${agent.slug}/avatar`) && response.request().method() === 'PUT')
    await page.keyboard.press('Escape')
    expect((await saving).ok()).toBeTruthy()
    expect(await readAvatar(request, agent.slug)).toEqual(saved)
    await expectAvatar(otherPicker, saved)

    await page.reload()
    await expectAvatar(picker, saved)
    await picker.click()
    await expect(page.getByRole('button', { name: 'Bloom', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByRole('button', { name: 'Red / Amber', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await page.keyboard.press('Escape')
  } finally {
    await otherBrowser.close()
    await request.delete(`/api/agents/${agent.slug}`)
  }
})

for (const mode of ['template', 'full']) {
  test(`${mode} imports receive a stored avatar at creation`, async ({ request }, testInfo) => {
    const filePath = await buildAgentTemplateZip(testInfo.outputPath('avatar-import.zip'), {
      name: uniqueName(testInfo, `Avatar ${mode} import`),
    })
    const response = await request.post('/api/agents/import-template', {
      multipart: { file: fs.createReadStream(filePath), mode },
    })
    expect(response.status()).toBe(201)
    const agent = await response.json()
    try {
      const avatar = agentAvatarSchema.parse(agent.avatar)
      expect(await readAvatar(request, agent.slug)).toEqual(avatar)
      const renamed = await request.put(`/api/agents/${agent.slug}`, { data: { name: `${agent.name} renamed` } })
      expect(renamed.ok()).toBeTruthy()
      expect(await readAvatar(request, agent.slug)).toEqual(avatar)
    } finally {
      await request.delete(`/api/agents/${agent.slug}`)
    }
  })
}
