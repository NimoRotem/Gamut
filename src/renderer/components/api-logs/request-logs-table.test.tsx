// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { RequestLogsTable } from './request-logs-table'
import type { RequestLogEntry } from '@shared/lib/types/request-log'

const entry: RequestLogEntry = {
  id: 'request-1',
  source: 'proxy',
  agentSlug: 'agent-1',
  label: 'github',
  targetUrl: '/repos/openai/codex',
  method: 'GET',
  statusCode: 200,
  errorMessage: null,
  durationMs: 35,
  policyDecision: 'allow',
  matchedScopes: '["repo.read"]',
  createdAt: '2026-07-20T12:00:00.000Z',
}

describe('RequestLogsTable', () => {
  it('uses the connection column set and paginates', async () => {
    const onPageChange = vi.fn()
    render(
      <RequestLogsTable
        entries={[entry]}
        total={16}
        page={0}
        onPageChange={onPageChange}
        isLoading={false}
        columns={{ agent: true }}
        agentLabel={() => 'Research Agent'}
      />,
    )

    expect(screen.getByRole('columnheader', { name: 'Agent' })).toBeInTheDocument()
    expect(screen.queryByRole('columnheader', { name: 'Source' })).not.toBeInTheDocument()
    expect(screen.queryByRole('columnheader', { name: 'Toolkit' })).not.toBeInTheDocument()
    expect(screen.getByText('Research Agent')).toBeInTheDocument()
    expect(screen.getByText('1 / 2')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Next page' }))
    expect(onPageChange).toHaveBeenCalledWith(1)
  })

  it('expands a row with request details', async () => {
    render(
      <RequestLogsTable
        entries={[entry]}
        total={1}
        page={0}
        onPageChange={vi.fn()}
        isLoading={false}
        columns={{ source: true, toolkit: true }}
      />,
    )

    await userEvent.click(screen.getByText('/repos/openai/codex'))

    expect(screen.getByText('Full path')).toBeInTheDocument()
    expect(screen.getByText('API Proxy')).toBeInTheDocument()
    expect(screen.getByText('repo.read')).toBeInTheDocument()
  })

  it('names who approved a request, in its row and its details', async () => {
    render(
      <RequestLogsTable
        entries={[
          { ...entry, policyDecision: 'approved_by_user', decidedBy: { id: 'user-9', name: 'Dana Reviewer', email: 'dana@example.com' } },
          { ...entry, id: 'request-2', targetUrl: '/user', policyDecision: 'denied_by_user', decidedBy: { id: 'user-gone' } },
        ]}
        total={2}
        page={0}
        onPageChange={vi.fn()}
        isLoading={false}
        columns={{}}
      />,
    )

    expect(screen.getAllByTestId('request-log-decider').map((el) => el.textContent)).toEqual(['by Dana Reviewer', 'by Removed user'])

    await userEvent.click(screen.getByText('/repos/openai/codex'))
    expect(screen.getByTestId('request-log-decided-by')).toHaveTextContent('Dana Reviewer (dana@example.com)')
  })

  it('says what made an MCP call in its details, when that was recorded', async () => {
    render(
      <RequestLogsTable
        entries={[
          { ...entry, source: 'mcp', targetUrl: 'tools/call: list_issues', calledFrom: 'artifact' },
          { ...entry, id: 'request-2', source: 'mcp', targetUrl: 'tools/call: old_call' },
        ]}
        total={2}
        page={0}
        onPageChange={vi.fn()}
        isLoading={false}
        columns={{}}
      />,
    )

    await userEvent.click(screen.getByText('tools/call: old_call'))
    expect(screen.queryByText('Called from')).not.toBeInTheDocument()
    await userEvent.click(screen.getByText('tools/call: list_issues'))
    expect(screen.getByText('Called from')).toBeInTheDocument()
    expect(screen.getByText('Dashboard or widget')).toBeInTheDocument()
  })
})
