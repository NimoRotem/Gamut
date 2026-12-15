import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { copyHostDirIntoWorkspace, copyHostFileIntoWorkspace } from './copy-into-workspace'
import { LocalFileOps } from './local-file-ops'
import { agentRegistry } from './registry'
import { serializingActor } from './serializing-actor'
import { agentFixture } from './testing/agent-fixture'
import { createFakeRegistry } from './testing/fake-agent-actor'
import { InMemoryFileOps } from './testing/in-memory-file-ops'

describe('copyHostDirIntoWorkspace', () => {
  let parent: string
  let source: string

  beforeEach(async () => {
    parent = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'copy-into-workspace-'))
    source = path.join(parent, 'source')
    await fs.promises.mkdir(path.join(source, 'scripts'), { recursive: true })
    await fs.promises.mkdir(path.join(source, '.git'))
    await fs.promises.writeFile(path.join(source, 'SKILL.md'), '# skill\n')
    await fs.promises.writeFile(path.join(source, 'scripts', 'run.sh'), '#!/bin/sh\necho hi\n', { mode: 0o755 })
    await fs.promises.writeFile(path.join(source, '.git', 'HEAD'), 'ref\n')
  })

  afterEach(async () => {
    await fs.promises.rm(parent, { recursive: true, force: true })
  })

  it.each(['local', 'serializing'] as const)('uses the %s copy path through a catalog reference', async (transport) => {
    const root = path.join(parent, 'workspace')
    await fs.promises.mkdir(root)
    const files = new LocalFileOps(() => root)
    const localCopy = vi.spyOn(files, 'copyHostFile')
    const actor = { ...createFakeRegistry().get('demo'), files }
    const open = vi.spyOn(agentRegistry, 'get').mockReturnValue(transport === 'local' ? actor : serializingActor(actor))
    try {
      const destination = agentFixture('demo').files
      expect(open).not.toHaveBeenCalled()
      await copyHostFileIntoWorkspace(destination, path.join(source, 'SKILL.md'), 'SKILL.md')
      expect(localCopy).toHaveBeenCalledTimes(transport === 'local' ? 1 : 0)
      expect(await fs.promises.readFile(path.join(root, 'SKILL.md'), 'utf8')).toBe('# skill\n')
    } finally {
      open.mockRestore()
    }
  })

  it('keeps the executable bit on a script copied into a workspace on this machine', async () => {
    const root = path.join(parent, 'workspace')
    const files = new LocalFileOps(() => root)

    await copyHostDirIntoWorkspace(files, source, '.claude/skills/demo')

    const copied = path.join(root, '.claude', 'skills', 'demo', 'scripts', 'run.sh')
    expect((await fs.promises.stat(copied)).mode & 0o777).toBe(0o755)
    expect(await fs.promises.readFile(copied, 'utf-8')).toBe('#!/bin/sh\necho hi\n')
    expect(fs.existsSync(path.join(root, '.claude', 'skills', 'demo', '.git'))).toBe(false)
  })

  it('hands the source mode to a workspace that is not a directory on this machine', async () => {
    const files = new InMemoryFileOps()
    const write = vi.spyOn(files, 'write')

    await copyHostDirIntoWorkspace(files, source, 'skills/demo')

    expect(Object.keys(files.snapshot()).sort()).toEqual(['skills/demo/SKILL.md', 'skills/demo/scripts/run.sh'])
    const script = write.mock.calls.find(([dest]) => dest === 'skills/demo/scripts/run.sh')
    expect(script?.[2]).toEqual({ mode: 0o755 })
  })

  it('copies a directory reached through a link once, and does not loop on a link back into the tree', async () => {
    await fs.promises.symlink('.', path.join(source, 'loop'))
    await fs.promises.symlink(path.join(source, 'scripts'), path.join(source, 'scripts-again'))
    const files = new InMemoryFileOps()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await copyHostDirIntoWorkspace(files, source, 'demo', { followSymlinks: true })
    } finally {
      warn.mockRestore()
    }

    expect(Object.keys(files.snapshot()).sort()).toEqual(['demo/SKILL.md', 'demo/scripts/run.sh'])
  })

  it('skips links when not asked to follow them', async () => {
    await fs.promises.symlink(path.join(source, 'scripts'), path.join(source, 'scripts-again'))
    const files = new InMemoryFileOps()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await copyHostDirIntoWorkspace(files, source, 'demo')
    } finally {
      warn.mockRestore()
    }

    expect(Object.keys(files.snapshot()).sort()).toEqual(['demo/SKILL.md', 'demo/scripts/run.sh'])
  })

  describe('links that leave the source root', () => {
    let outside: string
    let warn: ReturnType<typeof vi.spyOn>

    beforeEach(async () => {
      outside = path.join(parent, 'outside')
      await fs.promises.mkdir(path.join(outside, 'dir'), { recursive: true })
      await fs.promises.writeFile(path.join(outside, 'secret.txt'), 'host secret\n')
      await fs.promises.writeFile(path.join(outside, 'dir', 'id_rsa'), 'private key\n')
      warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    })

    afterEach(() => {
      warn.mockRestore()
    })

    async function copiedPaths(options: Parameters<typeof copyHostDirIntoWorkspace>[3] = { followSymlinks: true }, src = source) {
      const files = new InMemoryFileOps()
      await copyHostDirIntoWorkspace(files, src, 'demo', options)
      return files.snapshot()
    }

    it('skips an absolute link to a host file', async () => {
      await fs.promises.symlink(path.join(outside, 'secret.txt'), path.join(source, 'secret.txt'))
      const snapshot = await copiedPaths()
      expect(Object.keys(snapshot).sort()).toEqual(['demo/SKILL.md', 'demo/scripts/run.sh'])
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('points outside'))
    })

    it('skips a relative ../ link to a host file, also from a nested directory', async () => {
      await fs.promises.symlink('../outside/secret.txt', path.join(source, 'secret.txt'))
      await fs.promises.symlink('../../outside/secret.txt', path.join(source, 'scripts', 'secret.txt'))
      expect(Object.keys(await copiedPaths()).sort()).toEqual(['demo/SKILL.md', 'demo/scripts/run.sh'])
    })

    it('skips a link to a host directory', async () => {
      await fs.promises.symlink(path.join(outside, 'dir'), path.join(source, 'ssh'))
      expect(Object.keys(await copiedPaths()).sort()).toEqual(['demo/SKILL.md', 'demo/scripts/run.sh'])
    })

    it('skips a chain of links that ends outside, even when it passes through the root', async () => {
      await fs.promises.symlink(path.join(outside, 'secret.txt'), path.join(source, 'hop2'))
      await fs.promises.symlink('hop2', path.join(source, 'hop1'))
      await fs.promises.symlink(path.join(parent, 'outside'), path.join(source, 'scripts', 'up'))
      expect(Object.keys(await copiedPaths()).sort()).toEqual(['demo/SKILL.md', 'demo/scripts/run.sh'])
    })

    it('skips a link to a sibling directory that shares the root name as a prefix', async () => {
      const sibling = path.join(parent, 'source-evil')
      await fs.promises.mkdir(sibling)
      await fs.promises.writeFile(path.join(sibling, 'x.txt'), 'x')
      await fs.promises.symlink(sibling, path.join(source, 'evil'))
      expect(Object.keys(await copiedPaths()).sort()).toEqual(['demo/SKILL.md', 'demo/scripts/run.sh'])
    })

    it('skips dangling links', async () => {
      await fs.promises.symlink(path.join(source, 'missing'), path.join(source, 'dangling'))
      await fs.promises.symlink('also-missing', path.join(source, 'scripts', 'dangling'))
      expect(Object.keys(await copiedPaths()).sort()).toEqual(['demo/SKILL.md', 'demo/scripts/run.sh'])
    })

    it('still copies relative and absolute links that stay inside the root', async () => {
      await fs.promises.symlink('../SKILL.md', path.join(source, 'scripts', 'SKILL-link.md'))
      await fs.promises.symlink(path.join(source, 'scripts', 'run.sh'), path.join(source, 'run-link.sh'))
      const snapshot = await copiedPaths()
      expect(Object.keys(snapshot).sort()).toEqual(['demo/SKILL.md', 'demo/run-link.sh', 'demo/scripts/SKILL-link.md', 'demo/scripts/run.sh'])
    })

    it('follows links to other directories of the repository when confined to the repository root', async () => {
      const repo = path.join(parent, 'repo')
      const skill = path.join(repo, 'skills', 'demo')
      await fs.promises.mkdir(path.join(repo, 'shared'), { recursive: true })
      await fs.promises.mkdir(skill, { recursive: true })
      await fs.promises.writeFile(path.join(skill, 'SKILL.md'), '# demo\n')
      await fs.promises.writeFile(path.join(repo, 'shared', 'lib.sh'), 'echo lib\n')
      await fs.promises.symlink('../../shared', path.join(skill, 'shared'))
      await fs.promises.symlink(path.join(outside, 'secret.txt'), path.join(skill, 'secret.txt'))

      expect(Object.keys(await copiedPaths({ followSymlinks: true }, skill)).sort()).toEqual(['demo/SKILL.md'])
      expect(Object.keys(await copiedPaths({ followSymlinks: true, confineTo: repo }, skill)).sort())
        .toEqual(['demo/SKILL.md', 'demo/shared/lib.sh'])
    })

    it('refuses a source root that is a link leaving the confinement root', async () => {
      const repo = path.join(parent, 'repo')
      await fs.promises.mkdir(repo)
      await fs.promises.symlink(path.join(outside, 'dir'), path.join(repo, 'skill'))
      await expect(copiedPaths({ followSymlinks: true, confineTo: repo }, path.join(repo, 'skill'))).rejects.toThrow(/resolves outside/)
    })

    it('still accepts a source root that is a link inside the confinement root', async () => {
      const repo = path.join(parent, 'repo')
      await fs.promises.mkdir(repo)
      await fs.promises.symlink(source, path.join(repo, 'skill'))
      expect(Object.keys(await copiedPaths({ followSymlinks: true, confineTo: parent }, path.join(repo, 'skill'))).sort())
        .toEqual(['demo/SKILL.md', 'demo/scripts/run.sh'])
    })
  })
})
