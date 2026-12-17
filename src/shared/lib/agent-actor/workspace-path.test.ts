import { afterEach, describe, expect, it, vi } from 'vitest'
import { normalizeWorkspacePath, workspaceBasename, workspaceDirname } from './workspace-path'

const onPlatform = (platform: NodeJS.Platform) => vi.spyOn(process, 'platform', 'get').mockReturnValue(platform)

afterEach(() => { vi.restoreAllMocks() })

describe('a backslash in a workspace path', () => {
  it.each(['darwin', 'linux'] as const)('is part of the name on %s', (platform) => {
    onPlatform(platform)
    expect(normalizeWorkspacePath('notes/a\\b.txt')).toBe('notes/a\\b.txt')
    expect(normalizeWorkspacePath('/workspace/a\\b.txt')).toBe('a\\b.txt')
    expect(workspaceBasename('notes/a\\b.txt')).toBe('a\\b.txt')
    expect(workspaceDirname('notes/a\\b.txt')).toBe('notes')
    // Not a way up: one odd name, inside the workspace.
    expect(normalizeWorkspacePath('a\\..\\..\\b')).toBe('a\\..\\..\\b')
  })

  it('is a separator on Windows, and still cannot climb out', () => {
    onPlatform('win32')
    expect(normalizeWorkspacePath('notes\\a.txt')).toBe('notes/a.txt')
    expect(() => normalizeWorkspacePath('a\\..\\..\\b')).toThrow('Invalid path')
  })
})
