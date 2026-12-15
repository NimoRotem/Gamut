// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, it, vi } from 'vitest'
import { Dialog, DialogContent } from '@renderer/components/ui/dialog'
import { ChatIntegrationSetupForm } from './chat-integration-setup-form'

const create = vi.hoisted(() => vi.fn())
vi.mock('@renderer/hooks/use-agents', () => ({ useAgent: () => ({ data: { name: 'Support Agent' } }) }))
vi.mock('@renderer/hooks/use-agent-integrations', () => ({
  useCreateAgentIntegration: () => ({ mutateAsync: create, isPending: false }),
  useTestAgentIntegrationCredentials: () => ({ isPending: false }),
}))
beforeEach(() => { create.mockClear() })

it('lets someone replace a suggested iMessage integration name before connecting', async () => {
  const close = vi.fn()
  render(<Dialog open><DialogContent><ChatIntegrationSetupForm provider="imessage" agentSlug="a" onClose={close} initial={{ name: 'Personal phone' }} /></DialogContent></Dialog>)
  fireEvent.click(screen.getByRole('button', { name: 'Enter the code' }))
  expect(screen.getByRole('button', { name: 'Country code, United States +1' })).toBeInTheDocument()
  fireEvent.change(screen.getByLabelText('Your phone number'), { target: { value: '+15555550100' } })
  expect(screen.getByLabelText('Your phone number')).toHaveValue('5555550100')
  fireEvent.change(screen.getByLabelText('Setup code'), { target: { value: '123456' } })
  fireEvent.click(screen.getByRole('button', { name: 'Next' }))
  const name = screen.getByLabelText('Integration name')
  expect(name).toHaveValue('Personal phone')
  fireEvent.change(name, { target: { value: 'Work phone' } })
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
  await waitFor(() => expect(close).toHaveBeenCalledOnce())
  expect(create).toHaveBeenCalledWith(expect.objectContaining({
    provider: 'imessage', name: 'Work phone', config: expect.objectContaining({ phoneNumber: '+15555550100' }),
  }))
})

it('searches calling codes and connects with the selected country and local number', async () => {
  const user = userEvent.setup()
  const close = vi.fn()
  render(<Dialog open><DialogContent><ChatIntegrationSetupForm provider="imessage" agentSlug="a" onClose={close} /></DialogContent></Dialog>)
  await user.click(screen.getByRole('button', { name: 'Next' }))
  await user.click(screen.getByRole('button', { name: 'Country code, United States +1' }))
  const search = screen.getByRole('combobox', { name: 'Search countries' })
  await user.type(search, '+33')
  expect(screen.getByRole('option', { name: 'France +33' })).toBeInTheDocument()
  expect(screen.queryByRole('option', { name: 'United States +1' })).toBeNull()
  await user.keyboard('{Enter}')
  expect(screen.getByRole('button', { name: 'Country code, France +33' })).toBeInTheDocument()
  await user.type(screen.getByLabelText('Your phone number'), '06 12 34 56 78')
  await user.type(screen.getByLabelText('Setup code'), '123456')
  await user.click(screen.getByRole('button', { name: 'Next' }))
  await user.click(screen.getByRole('button', { name: 'Connect' }))
  await waitFor(() => expect(close).toHaveBeenCalledOnce())
  expect(create).toHaveBeenCalledWith(expect.objectContaining({
    config: expect.objectContaining({ phoneNumber: '+33612345678', code: '123456' }),
  }))
})
