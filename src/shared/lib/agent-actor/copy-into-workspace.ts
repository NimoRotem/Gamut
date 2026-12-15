/**
 * Bringing files from this machine into an agent's workspace through the
 * agent's `FileOps`: one file or a whole directory.
 *
 * The source is a host path — a skillset cache clone, a template checkout, a
 * folder chosen in the desktop file picker — that lives outside any workspace
 * and is walked with `fs`. The
 * destination is a workspace path, so where it lands and whether it stays
 * inside the workspace is the actor's business, not the caller's. A
 * workspace on this machine takes a file in one filesystem operation, which
 * keeps its mode and costs a fraction of streaming it; any other workspace
 * takes it as a stream. That choice is made here, once.
 *
 * The rules are those of `copyDirectoryFiltered` in `file-storage`, which
 * this replaces for workspace destinations:
 *
 * - `.git`, `.skillset-metadata.json` and `.skillset-original.md` are never
 *   copied; `exclude` names more entries to skip, at any depth.
 * - With `followSymlinks`, a link is copied as what it points at (a file's
 *   bytes, a directory's tree) and the source root may itself be a link to a
 *   directory. A directory reached twice through links is copied once.
 *   Without it, a link is skipped with a warning, and a source root that is
 *   not a real directory is skipped whole.
 * - A followed link must resolve inside `confineTo` (by default the source
 *   directory itself). Sources are often third-party git clones, and git keeps
 *   symlinks, so a link to `/etc/passwd` or `../../.ssh` would otherwise copy
 *   host files into the workspace. A link that leaves the root is skipped with
 *   a warning, like a dangling one; a source root that leaves it is an error.
 * - An empty directory is created as such. A file keeps its mode, so a
 *   script that was executable in the source is executable in the workspace.
 * - Nothing at the destination is removed first: files with the same name are
 *   replaced, others are left in place.
 *
 * The files of one directory are copied concurrently, as the plain copy was.
 * A workspace on this machine takes each file in one filesystem copy; any
 * other workspace has each file streamed through `write`.
 */
import fs from 'fs'
import path from 'path'
import { Readable } from 'stream'
import pLimit from 'p-limit'
import { LocalFileOps } from './local-file-ops'
import { filesForHostCopy } from './agent-reference'
import type { FileOps } from './types'
import { joinWorkspacePath } from './workspace-path'
import { isPathWithinDir } from '../utils/path-safety'

const ALWAYS_EXCLUDED = ['.git', '.skillset-metadata.json', '.skillset-original.md']

/** Files of one directory in flight at once. */
const FILE_CONCURRENCY = 8

export interface CopyIntoWorkspaceOptions {
  /** Entry names to skip anywhere in the tree, in addition to the built-in ones. */
  exclude?: readonly string[]
  /** Copy a link's target instead of skipping the link. Applies to the source root too. */
  followSymlinks?: boolean
  /**
   * With `followSymlinks`, the host directory every followed link (and the
   * source root) must resolve inside, by real path. Defaults to the source
   * directory. Pass the repository clone root when links between directories
   * of the same repository should keep working.
   */
  confineTo?: string
}

export async function copyHostDirIntoWorkspace(
  destination: FileOps,
  hostDir: string,
  workspaceDir: string,
  options: CopyIntoWorkspaceOptions = {},
): Promise<void> {
  const followSymlinks = options.followSymlinks === true
  const rootStat = followSymlinks ? await fs.promises.stat(hostDir) : await fs.promises.lstat(hostDir)
  if (!rootStat.isDirectory()) {
    console.warn(`copyHostDirIntoWorkspace: skipped non-directory source ${hostDir}`)
    return
  }
  let confineRoot: string | null = null
  let realRoot: string | null = null
  if (followSymlinks) {
    realRoot = await fs.promises.realpath(hostDir)
    confineRoot = options.confineTo === undefined ? realRoot : await fs.promises.realpath(options.confineTo)
    if (!isPathWithinDir(confineRoot, realRoot)) {
      throw new Error(`copyHostDirIntoWorkspace: source ${hostDir} resolves outside ${options.confineTo ?? hostDir}`)
    }
  }
  const files = filesForHostCopy(destination)
  const walk: Walk = {
    files,
    copyFile: files instanceof LocalFileOps ? (src, dest) => files.copyHostFile(src, dest) : streamFile(files),
    copyFiles: files instanceof LocalFileOps ? (destDir, entries) => files.copyHostFiles(destDir, entries, { concurrency: FILE_CONCURRENCY }) : undefined,
    excluded: new Set([...ALWAYS_EXCLUDED, ...(options.exclude ?? [])]),
    followSymlinks,
    confineRoot,
    // Directories already copied, by real location, so a link back into the
    // tree does not recurse until the path is too long.
    visited: new Set(realRoot ? [realRoot] : []),
  }
  await copyTree(walk, hostDir, joinWorkspacePath(workspaceDir))
}

interface Walk {
  files: FileOps
  copyFile: (srcPath: string, destPath: string) => Promise<void>
  /** Make a directory and copy files into it in one go, where the workspace can: the directory is found once for all of them. */
  copyFiles?: (destDir: string, entries: Array<{ hostPath: string; name: string }>) => Promise<void>
  excluded: Set<string>
  followSymlinks: boolean
  /** Real path every followed link must stay inside; null when links are not followed. */
  confineRoot: string | null
  visited: Set<string>
}

/** One file through `write`, with the source's mode. */
async function streamHostFile(files: FileOps, srcPath: string, destPath: string): Promise<{ size: number }> {
  const stat = await fs.promises.stat(srcPath)
  return files.write(destPath, Readable.toWeb(fs.createReadStream(srcPath)) as ReadableStream<Uint8Array>, {
    mode: stat.mode & 0o777,
  })
}

function streamFile(files: FileOps): Walk['copyFile'] {
  return async (srcPath, destPath) => {
    await streamHostFile(files, srcPath, destPath)
  }
}

type EntryKind = 'file' | 'directory' | null

/** What a directory entry is, through a link when asked; null for anything that cannot be copied. */
async function kindOf(entry: fs.Dirent, hostPath: string, walk: Walk): Promise<EntryKind> {
  if (entry.isDirectory()) return 'directory'
  if (entry.isFile()) return 'file'
  if (!entry.isSymbolicLink() || !walk.followSymlinks || !walk.confineRoot) return null
  let real: string
  try {
    real = await fs.promises.realpath(hostPath)
  } catch {
    // A dangling link (or a loop of links) has nothing to copy.
    return null
  }
  if (!isPathWithinDir(walk.confineRoot, real)) {
    console.warn(`copyHostDirIntoWorkspace: skipped link ${hostPath}, it points outside ${walk.confineRoot}`)
    return null
  }
  try {
    const target = await fs.promises.stat(real)
    if (target.isDirectory()) return 'directory'
    if (target.isFile()) return 'file'
  } catch {
    // Gone since it was resolved: nothing to copy.
  }
  return null
}

async function copyTree(walk: Walk, srcDir: string, destDir: string): Promise<void> {
  if (!walk.copyFiles) await walk.files.mkdir(destDir)
  const entries = await fs.promises.readdir(srcDir, { withFileTypes: true })
  const limit = pLimit(FILE_CONCURRENCY)
  const fileCopies: Promise<void>[] = []
  const together: Array<{ hostPath: string; name: string }> = []
  const subdirs: Array<{ srcPath: string; destPath: string }> = []
  for (const entry of entries) {
    if (walk.excluded.has(entry.name)) continue
    const srcPath = path.join(srcDir, entry.name)
    const destPath = joinWorkspacePath(destDir, entry.name)
    const kind = await kindOf(entry, srcPath, walk)
    if (kind === 'directory') {
      subdirs.push({ srcPath, destPath })
    } else if (kind === 'file') {
      if (walk.copyFiles) together.push({ hostPath: srcPath, name: entry.name })
      else fileCopies.push(limit(() => walk.copyFile(srcPath, destPath)))
    } else {
      console.warn(`copyHostDirIntoWorkspace: skipped ${srcPath}`)
    }
  }
  // Makes the directory too, so it is called for one that holds no files as well.
  if (walk.copyFiles) await walk.copyFiles(destDir, together)
  await Promise.all(fileCopies)
  for (const { srcPath, destPath } of subdirs) {
    if (walk.followSymlinks) {
      const real = await fs.promises.realpath(srcPath)
      if (walk.visited.has(real)) {
        console.warn(`copyHostDirIntoWorkspace: skipped ${srcPath}, already copied through a link`)
        continue
      }
      walk.visited.add(real)
    }
    await copyTree(walk, srcPath, destPath)
  }
}

/** Copy one file from this machine into the workspace. */
export async function copyHostFileIntoWorkspace(destination: FileOps, hostPath: string, workspacePath: string): Promise<void> {
  const files = filesForHostCopy(destination)
  if (files instanceof LocalFileOps) {
    await files.copyHostFile(hostPath, workspacePath)
    return
  }
  await streamHostFile(files, hostPath, workspacePath)
}
