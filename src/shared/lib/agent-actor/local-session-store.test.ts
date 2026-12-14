import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { releaseAllHeldRootsForTests } from '@shared/lib/workspace-confinement/held-roots'
import { workspaceConfinement } from '@shared/lib/workspace-confinement'
import { createLocalSessionStore } from './local-session-store'
import { CLI_TRANSCRIPTS_DIR } from './session-store'
import { createInMemorySessionIndexStorage } from './testing/in-memory-session-index-storage'

describe.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')('local transcripts on storage with unknown entry types', () => {
  let root: string
  let dir: string
  let storage: ReturnType<typeof createInMemorySessionIndexStorage>
  const restart = () => createLocalSessionStore('example', {
    getAgentWorkspaceDir: () => root,
    sessionIndexStorage: () => storage,
  }).index

  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'session-list-')))
    dir = path.join(root, CLI_TRANSCRIPTS_DIR)
    fs.mkdirSync(dir, { recursive: true })
    storage = createInMemorySessionIndexStorage()
    const { calls } = await workspaceConfinement()
    const list = calls!.listFolder.bind(calls)
    vi.spyOn(calls!, 'listFolder').mockImplementation(async (fd) =>
      (await list(fd)).map((entry) => ({ ...entry, kind: 'unknown' as const })))
  })

  afterEach(() => {
    vi.restoreAllMocks()
    releaseAllHeldRootsForTests()
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('keeps metadata until a real transcript confirms that the directory is populated', async () => {
    const index = restart()
    const meta = { name: 'Named', starred: true }
    fs.writeFileSync(path.join(dir, 's1.jsonl'), '{}')
    await index.update('s1', () => meta)
    await index.entries()
    fs.rmSync(path.join(dir, 's1.jsonl'))
    fs.mkdirSync(path.join(dir, 'folder.jsonl'))

    const empty = restart()
    expect(await empty.canConfirmGone()).toBe(false)
    await empty.entries()
    expect(await storage.get('s1')).toMatchObject({ meta })

    fs.writeFileSync(path.join(dir, 's2.jsonl'), '{}')
    const populated = restart()
    expect(await populated.canConfirmGone()).toBe(true)
    expect((await populated.entries()).map((entry) => entry.sessionId)).toEqual(['s2'])
  })

  it('does not treat a previously indexed name as proof that a real transcript remains', async () => {
    for (const id of ['s1', 's2']) fs.writeFileSync(path.join(dir, id + '.jsonl'), '{}')
    await restart().entries()
    for (const id of ['s1', 's2']) fs.rmSync(path.join(dir, id + '.jsonl'))
    fs.mkdirSync(path.join(dir, 's1.jsonl'))
    await restart().entries()
    expect(await storage.get('s2')).not.toBeNull()
  })
})
