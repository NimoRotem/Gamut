// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type { ApiAgent } from '@shared/lib/types/api'

const mutateAsync = vi.fn()
vi.mock('./use-agents', () => ({
  useAgents: () => ({
    data: [agent('a', 'running'), agent('brain', 'running', true), agent('c', 'stopped'), agent('d', 'running')],
  }),
  useStopAgent: () => ({ mutateAsync }),
}))

import { useStopRunningAgents } from './use-stop-running-agents'

function agent(slug: string, status: ApiAgent['status'], teamBrain?: boolean): ApiAgent {
  return {
    avatar: { color: 'tonal-blue', shape: 'circle' } as const,
    slug,
    displaySlug: slug,
    name: slug,
    createdAt: new Date(),
    status,
    containerPort: 4000,
    ...(teamBrain ? { teamBrain: { volumeId: 'brain-drive' } } : {}),
  }
}

describe('useStopRunningAgents', () => {
  it('stops every running agent, Team Brain included, then checks the lock again even when a stop fails', async () => {
    mutateAsync.mockImplementation(async (slug: string) => {
      if (slug === 'd') throw new Error('Failed to stop agent')
    })
    const queryClient = new QueryClient()
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    const { result } = renderHook(() => useStopRunningAgents(), { wrapper })

    await act(() => result.current.stopAll())

    expect(mutateAsync.mock.calls.map(([slug]) => slug)).toEqual(['a', 'brain', 'd'])
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['settings', 'running-agents'] })
    expect(result.current.isStopping).toBe(false)
  })
})
