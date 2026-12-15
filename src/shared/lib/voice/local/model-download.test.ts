import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerTasks } from '../../background-work/testing/register-tasks'
import type { LocalVoiceModel } from './catalog'

const ARCHIVE = Buffer.from('a model archive')
const fake = vi.hoisted(() => ({ model: null as LocalVoiceModel | null }))

vi.mock('./catalog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./catalog')>()
  return { ...actual, findLocalVoiceModel: (id: string) => (id === fake.model?.id ? fake.model : actual.findLocalVoiceModel(id)) }
})
const extracted = vi.hoisted(() => [] as string[])
vi.mock('./worker-host', () => ({
  voiceWorker: {
    async extract(archive: string, dest: string) {
      extracted.push(fs.readFileSync(archive, 'utf8'))
      await fs.promises.mkdir(path.join(dest, 'model'), { recursive: true })
      await fs.promises.writeFile(path.join(dest, 'model', 'tokens.txt'), 'tokens')
    },
    stop: async () => {},
  },
}))

import { LocalVoiceService } from './local-voice-service'
import { cancelLocalModelDownload, listLocalModelDownloads, startLocalModelDownload } from './model-download'
import { isLocalModelInstalled, modelDownloadPath, modelFilesDir } from './model-store'

function testModel(sha256: string, sizeBytes = ARCHIVE.length): LocalVoiceModel {
  return {
    id: 'test-stt', kind: 'stt', family: 'nemotron-streaming', label: 'Test', description: 'Test model', languageSummary: 'English',
    license: { name: 'MIT', url: 'https://example.com/license' }, installedBytes: 1,
    archive: { url: 'https://example.com/test.tar.bz2', sha256, sizeBytes, folder: 'model', format: 'tar.bz2' },
  }
}

describe('downloading a local voice model', () => {
  let dataDir: string
  beforeEach(async () => {
    extracted.length = 0
    dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'local-voice-download-'))
    vi.stubEnv('SUPERAGENT_DATA_DIR', dataDir)
    vi.stubGlobal('fetch', vi.fn(async () => new Response(ARCHIVE)))
    registerTasks(new LocalVoiceService())
  })
  afterEach(async () => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    await fs.promises.rm(dataDir, { recursive: true, force: true })
  })

  const settled = () => vi.waitFor(async () => {
    const downloads = await listLocalModelDownloads()
    expect(downloads.every((download) => download.state !== 'running')).toBe(true)
    return downloads
  })

  it('installs an archive that matches the catalog, marker last', async () => {
    const model = fake.model = testModel(createHash('sha256').update(ARCHIVE).digest('hex'))
    await startLocalModelDownload(model)
    expect(await settled()).toEqual([])
    expect(extracted).toEqual(['a model archive'])
    expect(isLocalModelInstalled(model)).toBe(true)
    expect(fs.existsSync(path.join(modelFilesDir(model), 'tokens.txt'))).toBe(true)
    expect(fs.existsSync(modelDownloadPath(model))).toBe(false)
  })

  it('refuses an archive that differs from the catalog in any byte', async () => {
    const model = fake.model = testModel('0'.repeat(64))
    await startLocalModelDownload(model)
    expect(await settled()).toEqual([expect.objectContaining({ model: 'test-stt', state: 'failed', error: expect.stringContaining('checksum') })])
    expect(extracted).toEqual([])
    expect(isLocalModelInstalled(model)).toBe(false)
    expect(fs.existsSync(modelDownloadPath(model))).toBe(false)

    // Cancel dismisses the failure.
    await cancelLocalModelDownload(model)
    expect(await listLocalModelDownloads()).toEqual([])
  })

  it('stops reading an archive larger than the catalog says', async () => {
    const model = fake.model = testModel(createHash('sha256').update(ARCHIVE).digest('hex'), ARCHIVE.length - 1)
    await startLocalModelDownload(model)
    expect(await settled()).toEqual([expect.objectContaining({ state: 'failed', error: 'The download is larger than expected' })])
    expect(isLocalModelInstalled(model)).toBe(false)
    expect(fs.existsSync(modelDownloadPath(model))).toBe(false)
  })
})
