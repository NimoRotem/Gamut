// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn(), downloadBlob: vi.fn() }))
vi.mock('@renderer/lib/api', () => ({ apiFetch: mocks.apiFetch }))
vi.mock('@renderer/lib/download', () => ({ downloadBlob: mocks.downloadBlob }))

import { downloadAgentExport } from './agent-export'

const COMPLETE = { status: 'complete', problems: [{ path: 'a', reason: 'missing' }], problemCount: 1, renamed: [], renamedCount: 0 }

function answer(options: { post?: () => Response | Promise<Response>; report?: () => Response | Promise<Response> }) {
  mocks.apiFetch.mockImplementation(async (_url: string, init?: RequestInit) =>
    init?.method === 'POST'
      ? (options.post?.() ?? new Response('zip'))
      : (options.report?.() ?? Response.json({ error: 'Export report not found' }, { status: 404 })))
}

const run = () => downloadAgentExport({ agentSlug: 'amina', type: 'full', fallbackFilename: 'Amina-full.agent' })

beforeEach(() => {
  vi.clearAllMocks()
  mocks.downloadBlob.mockResolvedValue(undefined)
})

describe('downloadAgentExport', () => {
  it('asks for the report of the export it started', async () => {
    answer({ report: () => Response.json(COMPLETE) })
    expect(await run()).toEqual(COMPLETE)
    const [started, report] = mocks.apiFetch.mock.calls.map(([url]) => url as string)
    const exportId = new URL(started, 'http://x').searchParams.get('exportId')
    expect(started).toMatch(/^\/api\/agents\/amina\/export-full\?exportId=/)
    expect(report).toBe(`/api/agents/amina/export-report/${exportId}`)
  })

  it('says why the server broke the download off, not "network error"', async () => {
    const cause = new TypeError('network error')
    mocks.downloadBlob.mockRejectedValue(cause)
    answer({ report: () => Response.json({ status: 'failed', error: 'The agent\'s instructions (AGENTS.md) could not be read.' }) })
    await expect(run()).rejects.toMatchObject({
      message: 'Export failed: The agent\'s instructions (AGENTS.md) could not be read.',
      cause,
    })
  })

  it('looks again for a report that is a moment late', async () => {
    mocks.downloadBlob.mockRejectedValue(new TypeError('network error'))
    const report = vi.fn()
      .mockReturnValueOnce(Response.json({}, { status: 404 }))
      .mockReturnValueOnce(Response.json({ status: 'failed', error: 'Disk full.' }))
    answer({ report })
    await expect(run()).rejects.toThrow('Export failed: Disk full.')
  })

  it('calls it an interruption when the server has no failure on record', async () => {
    mocks.downloadBlob.mockRejectedValue(new TypeError('network error'))
    answer({ report: () => Promise.reject(new TypeError('Failed to fetch')) })
    await expect(run()).rejects.toThrow('the download was interrupted before it finished')
  })

  it('passes on what the server says when it refuses, whatever the body', async () => {
    answer({ post: () => Response.json({ error: 'An export is already in progress' }, { status: 409 }) })
    await expect(run()).rejects.toThrow('Export failed: An export is already in progress')
    answer({ post: () => new Response('<html>', { status: 502 }) })
    await expect(run()).rejects.toThrow('Export failed: The server answered 502.')
  })

  it('names an unreachable server, and leaves other errors as they are', async () => {
    answer({ post: () => Promise.reject(new TypeError('Failed to fetch')) })
    await expect(run()).rejects.toThrow('could not reach the server')
    const asleep = new Error('Workspace is waking up')
    answer({ post: () => Promise.reject(asleep) })
    await expect(run()).rejects.toBe(asleep)
  })

  it('still counts as exported when the server keeps no reports', async () => {
    answer({})
    expect(await run()).toBeNull()
  })
})
