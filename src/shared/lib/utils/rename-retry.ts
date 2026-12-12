import { setTimeout as delay } from 'node:timers/promises'

// Windows can transiently fail a rename-replace with EPERM/EACCES/EBUSY when an
// external process (antivirus, Search indexer, backup) briefly holds the target
// open WITHOUT FILE_SHARE_DELETE — POSIX renames don't hit this. Retry a few
// times with a short backoff (mirrors npm `write-file-atomic`); a no-op on
// platforms/filesystems where rename doesn't raise these codes.
export const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'])

export async function retryRename<T>(rename: () => Promise<T>, attempts = 10): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await rename()
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (i >= attempts || !code || !RENAME_RETRY_CODES.has(code)) throw err
      await delay(10 * (i + 1))
    }
  }
}
