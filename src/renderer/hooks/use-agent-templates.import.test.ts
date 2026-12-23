// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { createElement } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

vi.mock('@renderer/lib/env', () => ({ getApiBaseUrl: () => '' }))
vi.mock('@renderer/lib/upload', () => ({ uploadFileChunked: vi.fn() }))
vi.mock('@renderer/context/analytics-context', () => ({ useAnalyticsTracking: () => ({ track: vi.fn() }) }))
vi.mock('@renderer/hooks/use-skillsets', () => ({ useSkillsets: () => ({ data: [] }) }))

import { HttpError } from '@renderer/lib/http-error'
import { uploadFileChunked } from '@renderer/lib/upload'
import { useImportAgentTemplate, waitForImport } from './use-agent-templates'

const AGENT = { slug: 'imported-agent', name: 'Imported Agent' }
const IMPORT_ID = '22222222-2222-4222-8222-222222222222'
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })
const running = () => json(202, { status: 'importing', importId: IMPORT_ID })
const unreachable = () => json(502, { error: 'cloud_workspace_unreachable' })

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('waitForImport', () => {
  beforeEach(() => { vi.useFakeTimers() })

  async function pollThrough(answers: Response[]) {
    const fetchMock = vi.fn(async () => answers.shift()!)
    vi.stubGlobal('fetch', fetchMock)
    const outcome = waitForImport(IMPORT_ID).then((agent) => ({ agent }), (error: Error) => ({ error: error.message }))
    await vi.advanceTimersByTimeAsync(30_000)
    return { ...await outcome, polls: fetchMock.mock.calls.length }
  }

  it('goes on after the desktop proxy could not reach the workspace', async () => {
    await expect(pollThrough([running(), unreachable(), json(201, AGENT)])).resolves.toEqual({ agent: AGENT, polls: 3 })
  })

  it('reads the result again when its body was cut off', async () => {
    const cutOff = new Response('{"slug":"impor', { status: 201 })
    await expect(pollThrough([cutOff, json(201, AGENT)])).resolves.toEqual({ agent: AGENT, polls: 2 })
  })

  it('gives up after five failed polls in a row, counted again after a valid one', async () => {
    const answers = [unreachable(), unreachable(), unreachable(), unreachable(), running(), ...Array.from({ length: 5 }, unreachable)]
    await expect(pollThrough(answers)).resolves.toEqual({ error: 'cloud_workspace_unreachable', polls: 10 })
  })

  it.each([
    [500, 'The ZIP is damaged'],
    [404, 'This import is no longer known.'],
  ])('stops at the import\'s own %i', async (status, error) => {
    await expect(pollThrough([json(status, { error }), json(201, AGENT)])).resolves.toEqual({ error, polls: 1 })
  })
})

describe('useImportAgentTemplate', () => {
  beforeEach(() => { vi.mocked(uploadFileChunked).mockReset() })

  function setup() {
    const queryClient = new QueryClient()
    const wrapper = ({ children }: { children: React.ReactNode }) => createElement(QueryClientProvider, { client: queryClient }, children)
    const { result } = renderHook(() => useImportAgentTemplate(), { wrapper })
    return async (name?: string) => {
      const file = new File(['zip'], 'agent.zip')
      await act(async () => { await result.current.mutateAsync({ file, mode: 'full', name }).catch(() => undefined) })
    }
  }
  const sentIds = () => vi.mocked(uploadFileChunked).mock.calls.map(([options]) => options.fields?.importId)

  it('sends the same id again when the answer was lost, and a new one after an answer', async () => {
    const importAgent = setup()
    vi.mocked(uploadFileChunked)
      .mockRejectedValueOnce(new Error('Upload failed. Please try again.'))
      .mockRejectedValueOnce(new HttpError(504))
      .mockResolvedValue(AGENT)
    for (let i = 0; i < 4; i++) await importAgent()

    const [first, second, third, fourth] = sentIds()
    expect([second, third]).toEqual([first, first])
    expect(fourth).not.toBe(first)
  })

  it('sends a new id after the import failed, or for another import', async () => {
    const importAgent = setup()
    vi.mocked(uploadFileChunked)
      .mockRejectedValueOnce(new HttpError(500, 'The ZIP is damaged'))
      .mockRejectedValue(new Error('Upload failed. Please try again.'))
    await importAgent()
    await importAgent()
    await importAgent('Another name')

    expect(new Set(sentIds()).size).toBe(3)
  })
})
