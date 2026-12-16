/** @typedef {import('../lib/saved-workspace').WorkspaceFile} WorkspaceFile */
/** @typedef {import('../lib/saved-workspace').ListedObject} ListedObject */

// Modes of a file and of a folder first made while the agent sleeps, and of a file saved with none.
export const NEW_FILE_MODE = 0o644
export const NEW_FOLDER_MODE = 0o755

/** @param {string} key @param {ListedObject} object @returns {WorkspaceFile} */
export function savedFile(key, object) {
  const { mode, mtime, link } = object.customMetadata ?? {}
  if (link !== undefined) return { path: key, size: 0, mode: 0o777, kind: 'symlink', target: link, version: object.version }
  const folder = key.endsWith('/')
  return {
    path: folder ? key.slice(0, -1) : key,
    size: object.size,
    mode: mode === undefined ? (folder ? NEW_FOLDER_MODE : NEW_FILE_MODE) : parseInt(mode, 8) & 0o7777,
    ...(mtime === undefined ? {} : { mtimeMs: Number(mtime) }),
    kind: folder ? 'dir' : 'file',
    version: object.version,
  }
}

// An interrupted replacement can leave both a file and a folder at one path. The file wins.
/** @param {ListedObject[]} objects */
export function restoreEntries(objects) {
  // A tie on file size is broken by key order, not by which listing request finished first.
  objects.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  const leaves = new Set()
  for (const { key } of objects) if (!key.endsWith('/')) leaves.add(key)
  const files = []
  const hidden = []
  for (const object of objects) {
    const { key, version } = object
    let slash = key.indexOf('/')
    while (slash !== -1 && !leaves.has(key.slice(0, slash))) slash = key.indexOf('/', slash + 1)
    if (slash === -1) files.push(savedFile(key, object))
    else hidden.push({ key, version })
  }
  return { files, hidden }
}

// What a start from the pack spends per file, measured in an agent container (2026-12-07): with the
// download in parts, a 300 MiB pack restored at 112 to 166 MiB a second, held back by unpacking and
// writing, not the download; files unpack at about 7,500 a second. A file counts at its own size, not
// its packed size: text packs smaller, so it costs less than this.
const RESTORE_BYTES_PER_SECOND = 100 * 1024 ** 2
const RESTORE_FILES_PER_SECOND = 7_500
// What the agent reads when it starts: its settings, skills, memory and session records (.claude),
// its dashboards (artifacts), and the files named here. A start copies these before any other
// file, so that it reads none of them over the network.
const READ_AT_START_FOLDERS = ['.claude/', 'artifacts/']
const READ_AT_START_FILES = ['AGENTS.md', 'CLAUDE.md', '.env', '.superagent-sessions.json', '.superagent-warm-profile.json', '.slash-commands.json', 'bookmarks.json']
const readAtStart = (path) => READ_AT_START_FILES.includes(path) || READ_AT_START_FOLDERS.some((folder) => path.startsWith(folder))

/** How long a start takes to copy `file` to its disk, in ms. */
const restoreCostMs = (file) => (file.size / RESTORE_BYTES_PER_SECOND + 1 / RESTORE_FILES_PER_SECOND) * 1000

// Copy startup files first, then the smallest files that fit the remaining budget.
/** @param {WorkspaceFile[]} files @param {number} budgetMs @returns {WorkspaceFile[]} */
export function coldFiles(files, budgetMs) {
  const cold = []
  let spentMs = 0
  const copyOrder = files
    .filter((file) => (file.kind ?? 'file') === 'file')
    // Pack and wake see different input orders. Break ties by path so they pick the same files.
    .sort((a, b) => Number(readAtStart(b.path)) - Number(readAtStart(a.path))
      || a.size - b.size
      || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  for (const file of copyOrder) {
    const costMs = restoreCostMs(file)
    if (spentMs + costMs > budgetMs) cold.push(file)
    else spentMs += costMs
  }
  return cold
}
