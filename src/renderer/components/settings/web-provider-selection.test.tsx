// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { apiFetch } from '@renderer/lib/api'
import { WebTab } from './web-tab'

vi.mock('@renderer/context/user-context', () => ({ useUser: () => ({ isAuthMode: false }) }))
vi.mock('@renderer/hooks/use-platform-auth', () => ({ usePlatformAuthStatus: () => ({ data: { connected: false } }) }))
vi.mock('@renderer/lib/api', () => ({ apiFetch: vi.fn() }))

it('orders a later selection behind a pending setup save, even across a Web tab remount', async () => {
  const client = new QueryClient()
  const user = userEvent.setup()
  const save = Promise.withResolvers<void>()
  const writes: string[] = []
  let webProvider = 'native'
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (path === '/api/settings/validate-web-key') return Response.json({ valid: true })
    if (init?.method === 'PUT') {
      const patch = JSON.parse(String(init.body))
      writes.push(patch.webProvider)
      if (patch.apiKeys) await save.promise
      webProvider = patch.webProvider
    }
    return Response.json({ webProvider, apiKeyStatus: { context: { isConfigured: webProvider !== 'native' } } })
  })

  const mount = () => render(<QueryClientProvider client={client}><WebTab /></QueryClientProvider>)
  const tab = mount()
  const radio = (name: RegExp) => screen.getByRole('radio', { name })
  await waitFor(() => expect(radio(/^Context.dev/)).not.toHaveAttribute('aria-disabled'))
  await user.click(radio(/^Context.dev/))
  await user.type(screen.getByLabelText('Context.dev API Key'), 'fixture')
  await user.click(screen.getByRole('button', { name: 'Save and switch' }))
  await waitFor(() => expect(radio(/^Parallel/)).toHaveAttribute('aria-disabled', 'true'))
  tab.unmount()

  mount()
  await user.click(radio(/^Parallel/))
  await waitFor(() => expect(client.isMutating()).toBe(2))
  expect(writes).toEqual(['context'])
  await act(async () => { save.resolve() })
  await waitFor(() => expect(radio(/^Parallel/)).toBeChecked())
  expect(writes).toEqual(['context', 'parallel'])
  expect(webProvider).toBe('parallel')
})
