/**
 * Exports of workspaces that are not tidy: names no archive can carry, files
 * the app may not read, files that change or fail under the export. One such
 * file used to end the whole download with a bare "network error".
 */
import { execFileSync } from 'child_process'
import { randomBytes } from 'crypto'
import * as fs from 'fs'
import * as net from 'net'
import * as os from 'os'
import * as path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openZipFromBuffer } from '@shared/lib/utils/zip'

vi.mock('@shared/lib/services/agent-service', () => ({
  adoptAgentIdentityFromWorkspace: vi.fn(),
  createAgentFromExistingWorkspace: vi.fn(),
  deleteAgent: vi.fn(),
  getAgentWithStatus: vi.fn(),
  listAgents: vi.fn(),
  updateAgentAvatar: vi.fn(),
  writeAgentIdentityProjection: vi.fn(),
}))
vi.mock('@shared/lib/agent-actor/db-session-index-storage', async () =>
  (await import('@shared/lib/agent-actor/testing/in-memory-session-index-storage')).inMemorySessionIndexModule())
vi.mock('@shared/lib/agent-actor/agent-catalog', async () => {
  const { agentFixture } = await import('@shared/lib/agent-actor/testing/agent-fixture')
  return {
    agents: { get: async (slug: string) => agentFixture(slug), require: async (slug: string) => agentFixture(slug) },
    identityFromInstructions: () => ({}),
  }
})
const captured = vi.hoisted(() => ({ exceptions: vi.fn(), messages: vi.fn() }))
vi.mock('@shared/lib/error-reporting', async (original) => ({
  ...(await original<typeof import('@shared/lib/error-reporting')>()),
  captureException: captured.exceptions,
  captureMessage: captured.messages,
}))

import { createAgentFromExistingWorkspace, getAgentWithStatus } from '@shared/lib/services/agent-service'
import { createLocalSessionStore } from '@shared/lib/agent-actor/local-session-store'
import { agentRegistry } from '@shared/lib/agent-actor/registry'
import { backgroundSettled } from '@shared/lib/background'
import { EXPORT_PROBLEMS_FILE, exportAgentFull, exportAgentTemplate, importAgentFromTemplate, isHostExportBusy, resetHostExportLockForTests } from './agent-template-service'

const onPosix = process.platform !== 'win32'
/** Permission bits stop neither root nor Windows. */
const permissionsApply = onPosix && process.getuid?.() !== 0

let dataDir: string
let workspace: string
let originalDataDir: string | undefined
// The registry keeps its actors, so each test gets an agent of its own.
let serial = 0
let slug: string

const put = (name: string, content: string | Buffer = `content of ${name}`) => {
  const file = path.join(workspace, name)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
  return file
}

/**
 * The workspace as it is, for a spy on the actor's files to fall back on. Not
 * the actor's own method: reached through a transport, that is looked up when
 * it is called, and would find the spy.
 */
const onDisk = () => createLocalSessionStore(slug).files

async function run(exporter = exportAgentFull): Promise<Buffer> {
  const chunks: Buffer[] = []
  try {
    for await (const chunk of await exporter(slug)) chunks.push(Buffer.from(chunk as Buffer))
    return Buffer.concat(chunks)
  } finally {
    await backgroundSettled()
    expect(isHostExportBusy()).toBe(false)
  }
}

/** The archive's files, and the lines of the one that lists what is missing (none when there is no such file). */
async function exported(exporter?: typeof exportAgentFull): Promise<{ files: Record<string, string>; problems: string[] }> {
  const reader = await openZipFromBuffer(await run(exporter))
  const files: Record<string, string> = {}
  for (const entry of reader.entries) files[entry.fileName] = (await reader.readEntry(entry.fileName)).toString('utf-8')
  reader.close()
  const { [EXPORT_PROBLEMS_FILE]: listed, ...rest } = files
  return { files: rest, problems: listed ? listed.trim().split('\n').slice(2).sort() : [] }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  originalDataDir = process.env.SUPERAGENT_DATA_DIR
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-export-edge-'))
  process.env.SUPERAGENT_DATA_DIR = dataDir
  slug = `edge-${++serial}`
  workspace = path.join(dataDir, 'agents', slug, 'workspace')
  put('AGENTS.md', '---\nname: Edge\n---\n\nInstructions')
  put('kept.txt', 'kept')
})

afterEach(() => {
  vi.restoreAllMocks()
  resetHostExportLockForTests()
  process.env.SUPERAGENT_DATA_DIR = originalDataDir
  if (onPosix) execFileSync('chmod', ['-R', 'u+rwx', dataDir])
  fs.rmSync(dataDir, { recursive: true, force: true })
})

describe.runIf(onPosix)('names with a backslash', () => {
  it.each([['full', exportAgentFull], ['template', exportAgentTemplate]] as const)('are in a %s export under a name any reader keeps', async (_type, exporter) => {
    put('a\\b.txt', 'odd')
    put('dir\\x/inner.txt', 'in an odd folder')
    const { files, problems } = await exported(exporter)

    expect(files['a_b.txt']).toBe('odd')
    expect(files['dir_x/inner.txt']).toBe('in an odd folder')
    expect(files['kept.txt']).toBe('kept')
    expect(problems).toEqual([])
    expect(captured.messages).not.toHaveBeenCalled()
  })

  it('never take the place of another file', async () => {
    put('a_b.txt', 'the plain one')
    put('a\\b.txt', 'the odd one')
    put('x\\y_z', 'first')
    put('x_y\\z', 'second')
    put('a/b.txt', 'in a folder')
    put('d\\e/f.txt', 'odd folder')
    put('d_e/f.txt', 'plain folder')
    const { files } = await exported()

    expect(files['a_b.txt']).toBe('the plain one')
    expect(files['a_b-2.txt']).toBe('the odd one')
    expect(files['a/b.txt']).toBe('in a folder')
    expect([files['x_y_z'], files['x_y_z-2']].sort()).toEqual(['first', 'second'])
    expect(files['d_e/f.txt']).toBe('plain folder')
    expect(files['d_e-2/f.txt']).toBe('odd folder')
  })

  it('come back from an import', async () => {
    put('notes/a\\b.txt', 'odd')
    const bytes = await run()
    const copy = { slug: `${slug}-copy` }
    fs.mkdirSync(path.join(dataDir, 'agents', copy.slug, 'workspace'), { recursive: true })
    vi.mocked(createAgentFromExistingWorkspace).mockResolvedValue(copy as never)
    vi.mocked(getAgentWithStatus).mockResolvedValue(copy as never)

    await importAgentFromTemplate(bytes, undefined, 'full')
    expect(fs.readFileSync(path.join(dataDir, 'agents', copy.slug, 'workspace', 'notes', 'a_b.txt'), 'utf-8')).toBe('odd')
  })

  it('name the file itself in every file operation, not one in a folder', async () => {
    put('a\\b.txt', 'odd')
    put('a/b.txt', 'plain')
    const { files } = agentRegistry.get(slug)
    expect(Buffer.from((await files.getDoc('a\\b.txt'))!).toString()).toBe('odd')
    await files.delete('a\\b.txt')
    expect(fs.existsSync(path.join(workspace, 'a\\b.txt'))).toBe(false)
    expect(fs.readFileSync(path.join(workspace, 'a/b.txt'), 'utf-8')).toBe('plain')
  })
})

describe('names that are only unusual', () => {
  it.runIf(onPosix)('are exported as they are', async () => {
    const names = [
      ' leading and trailing ', 'trailing.', 'café-é-é.txt', 'screen shot.png', '東京.md', '🙂.txt',
      'new\nline.txt', 'quote"\'.txt', '-rf', '%2e%2e', 'con:aux?.txt', 'n'.repeat(255), '.hidden', 'workspace/inner.txt',
    ]
    for (const name of names) put(name)
    const { files, problems } = await exported()
    expect(problems).toEqual([])
    // A disk may store an accent its own way; every file is there once, with its bytes.
    expect(Object.keys(files)).toHaveLength(names.length + 3)
    for (const name of names) expect(Object.values(files)).toContain(`content of ${name}`)
  })

  it('include empty files and deep folders', async () => {
    put('empty', '')
    const deep = `${Array.from({ length: 12 }, (_, i) => `${i}${'d'.repeat(60)}`).join('/')}/f.txt`
    if (onPosix) put(deep, 'deep')
    const { files, problems } = await exported()
    expect(files['empty']).toBe('')
    if (onPosix) expect(files[deep]).toBe('deep')
    expect(problems).toEqual([])
  })
})

describe('a file that does not compress', () => {
  // Deflate saves nothing on it and costs about ten times the CPU of storing it,
  // which a Cloudflare Worker's CPU limit cut a 600 MB export off at.
  it('is stored as it is, while text is still compressed', async () => {
    const clip = randomBytes(256 * 1024)
    put('media/clip.bin', clip)
    put('notes/log.jsonl', '{"type":"assistant","text":"a line the agent wrote"}\n'.repeat(5_000))
    const reader = await openZipFromBuffer(await run())
    const entry = (name: string) => reader.entries.find((e) => e.fileName === name)
    expect(entry('media/clip.bin')).toMatchObject({ uncompressedSize: clip.byteLength, compressedSize: clip.byteLength })
    const log = entry('notes/log.jsonl')
    expect(log?.compressedSize).toBeLessThan((log?.uncompressedSize ?? 0) / 10)
    expect((await reader.readEntry('media/clip.bin')).equals(clip)).toBe(true)
    reader.close()
  })
})

describe.runIf(permissionsApply)('what the app may not read', () => {
  it.each([['full', exportAgentFull], ['template', exportAgentTemplate]] as const)('is left out of a %s export and reported', async (_type, exporter) => {
    fs.chmodSync(put('locked.pdf'), 0)
    put('closed/inside.txt')
    fs.chmodSync(path.join(workspace, 'closed'), 0)
    const { files, problems } = await exported(exporter)

    expect(files['kept.txt']).toBe('kept')
    expect(Object.keys(files).some((name) => /locked|closed/.test(name))).toBe(false)
    expect(problems).toEqual(['closed/: left out (File is not accessible)', 'locked.pdf: left out (File is not accessible)'])
  })

  it('goes to Sentry as one event, without the names', async () => {
    for (const name of ['merger-with-acme.pdf', 'layoffs.pdf', 'plain']) fs.chmodSync(put(name), 0)
    await exported()

    expect(captured.messages).toHaveBeenCalledOnce()
    const [message, context] = captured.messages.mock.calls[0]
    expect(context).toMatchObject({
      level: 'warning',
      tags: { area: 'agent-export', type: 'full' },
      extra: { count: 3, codes: { 'not-accessible': 3 } },
    })
    expect(JSON.stringify([message, context])).not.toMatch(/acme|layoffs/)
    expect(captured.exceptions).not.toHaveBeenCalled()
  })

  it('is not listed again by the next export of an imported copy', async () => {
    put(EXPORT_PROBLEMS_FILE, 'from the last export')
    const { files, problems } = await exported()
    expect(files['kept.txt']).toBe('kept')
    expect(problems).toEqual([])
  })

  it('ends the export when it is the instructions: no importer takes an archive without them', async () => {
    fs.chmodSync(path.join(workspace, 'AGENTS.md'), 0)
    await expect(run()).rejects.toThrow('The agent\'s instructions (AGENTS.md) could not be read.')
    expect(captured.exceptions).toHaveBeenCalledOnce()
  })

  it('may be a leftover session-metadata.json', async () => {
    fs.chmodSync(put('session-metadata.json', '{}'), 0)
    const { files, problems } = await exported()
    expect(files['kept.txt']).toBe('kept')
    expect(problems).toEqual(['session-metadata.json: left out (File is not accessible)'])
  })

  it('may be the transcripts', async () => {
    put('.claude/projects/-workspace/s1.jsonl', '{"type":"user"}\n')
    fs.chmodSync(path.join(workspace, '.claude/projects/-workspace'), 0)
    const { files, problems } = await exported()
    expect(files['kept.txt']).toBe('kept')
    expect(problems).toContain('.claude/projects/-workspace/: left out (File is not accessible)')
  })
})

describe('a workspace the agent is working in', () => {
  /** Run `change` just before the export first looks at `name`. */
  function whenReached(name: string, change: () => void) {
    const { files } = agentRegistry.get(slug)
    const disk = onDisk()
    vi.spyOn(files, 'stat').mockImplementation(async (file) => {
      if (file === name) change()
      return disk.stat(file)
    })
  }

  it('may delete a file before the export reaches it', async () => {
    const file = put('temp.lock')
    whenReached('temp.lock', () => fs.rmSync(file, { force: true }))
    const { files, problems } = await exported()
    expect(files['kept.txt']).toBe('kept')
    expect(problems).toEqual(['temp.lock: left out (File not found)'])
  })

  it('may put a folder in a file\'s place', async () => {
    const file = put('thing')
    whenReached('thing', () => { fs.rmSync(file, { force: true }); fs.mkdirSync(file, { recursive: true }) })
    expect((await exported()).problems).toEqual(['thing: left out (Not a file)'])
  })

  it('may grow or shrink a file while it is read', async () => {
    const growing = put('growing.log', Buffer.alloc(512 * 1024, 'a'))
    const shrinking = put('shrinking.log', Buffer.alloc(512 * 1024, 'b'))
    const { files: ops } = agentRegistry.get(slug)
    const disk = onDisk()
    vi.spyOn(ops, 'read').mockImplementation(async (file, range) => {
      const stream = await disk.read(file, range)
      if (file === 'growing.log') fs.appendFileSync(growing, 'more')
      if (file === 'shrinking.log') fs.truncateSync(shrinking, 10)
      return stream
    })
    const { files, problems } = await exported()
    expect(files['growing.log'].length).toBeGreaterThanOrEqual(512 * 1024)
    expect(files['shrinking.log']).toMatch(/^b+$/)
    expect(problems).toEqual([])
  })

  it('does not pass for an export when all of it is gone', async () => {
    whenReached('kept.txt', () => fs.rmSync(workspace, { recursive: true, force: true }))
    await expect(run()).rejects.toThrow(/unavailable during the export|instructions/)
  })

  it.runIf(onPosix)('may hold pipes, sockets and links, which are no files to export', async () => {
    execFileSync('mkfifo', [path.join(workspace, 'pipe')])
    fs.symlinkSync('/nowhere', path.join(workspace, 'broken'))
    fs.symlinkSync('.', path.join(workspace, 'loop'))
    const server = net.createServer()
    const cwd = process.cwd()
    // A socket's path has a length limit the temp folder may exceed.
    process.chdir(workspace)
    await new Promise<void>((resolve) => server.listen('sock', resolve)).finally(() => process.chdir(cwd))
    try {
      const { files, problems } = await exported()
      expect(Object.keys(files).sort()).toEqual(['AGENTS.md', 'kept.txt', 'session-metadata.json'])
      expect(problems).toEqual([])
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })
})

describe('storage that fails', () => {
  const failingAfter = (chunks: string[]) => {
    const left = [...chunks]
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = left.shift()
        if (next === undefined) controller.error(Object.assign(new Error('i/o error'), { code: 'EIO' }))
        else controller.enqueue(new TextEncoder().encode(next))
      },
    })
  }
  function readsAs(name: string, body: () => ReadableStream<Uint8Array>) {
    const { files } = agentRegistry.get(slug)
    const disk = onDisk()
    vi.spyOn(files, 'read').mockImplementation(async (file, range) => (file === name ? body() : disk.read(file, range)))
  }

  it('at the first byte leaves the file out', async () => {
    put('bad.bin')
    put('zzz.txt', 'after it')
    readsAs('bad.bin', () => failingAfter([]))
    const { files, problems } = await exported()
    expect(files).not.toHaveProperty('bad.bin')
    expect(files['zzz.txt']).toBe('after it')
    expect(problems).toEqual(['bad.bin: left out (i/o error)'])
    expect(captured.messages.mock.calls[0][1].extra.codes).toEqual({ EIO: 1 })
  })

  it('part-way keeps what was read and says so, and the archive stays valid', async () => {
    put('bad.bin')
    put('zzz.txt', 'after it')
    readsAs('bad.bin', () => failingAfter(['first ', 'second']))
    const { files, problems } = await exported()
    expect(files['bad.bin']).toBe('first second')
    expect(files['zzz.txt']).toBe('after it')
    expect(problems).toEqual(['bad.bin: only partly included (i/o error)'])
  })

  it('part-way through the last file is still listed', async () => {
    for (const name of fs.readdirSync(workspace)) if (name !== 'AGENTS.md') fs.rmSync(path.join(workspace, name))
    put('only.bin')
    readsAs('only.bin', () => failingAfter(['a', 'b', 'c']))
    expect((await exported()).problems).toEqual(['only.bin: only partly included (i/o error)'])
  })

  it('part-way through the instructions ends the export', async () => {
    readsAs('AGENTS.md', () => failingAfter(['---\nname: Ed']))
    await expect(run()).rejects.toThrow('The agent\'s instructions (AGENTS.md) could not be read.')
  })
})

it('a client that leaves is not a failure to report', async () => {
  for (let i = 0; i < 30; i++) put(`blob-${i}`, Buffer.alloc(256 * 1024, i))
  const abort = new AbortController()
  const stream = await exportAgentFull(slug, abort.signal)
  stream.on('error', () => {})
  await new Promise((resolve) => stream.once('data', resolve))
  abort.abort()
  stream.destroy(new Error('client left'))
  await backgroundSettled()
  await vi.waitFor(() => expect(isHostExportBusy()).toBe(false))
  expect(captured.exceptions).not.toHaveBeenCalled()
  expect(captured.messages).not.toHaveBeenCalled()
})
