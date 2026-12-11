// The Windows installer is built on an x64 machine but ships x64 and arm64 apps, and npm installs koffi's
// native binary for the machine it runs on only. Without the arm64 binary the arm64 app cannot load koffi,
// and workspace confinement falls back to its path tier there (docs/workspace-confinement.md). This puts
// every Windows binary koffi publishes in node_modules before electron-builder copies it, checked against
// the integrity package-lock.json records, without touching the rest of the installed tree.
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

/**
 * Unpack an npm package tarball into `target`, dropping its one top folder (`package/`). Done here rather
 * than with `tar`: the one Git for Windows puts first on the path misreads Windows paths. npm tarballs are
 * plain ustar, regular files and folders only; a name that would land outside `target` is refused.
 */
function extractPackage(gzipped, target) {
  const archive = zlib.gunzipSync(gzipped)
  const root = path.resolve(target)
  const field = (at, length) => archive.toString('utf8', at, at + length).replace(/\0.*$/s, '')
  for (let at = 0; at + 512 <= archive.length; ) {
    const name = field(at, 100)
    if (name === '') break
    const prefix = field(at + 345, 155)
    const size = parseInt(field(at + 124, 12).trim() || '0', 8)
    const type = archive.toString('utf8', at + 156, at + 157)
    const relative = (prefix ? `${prefix}/${name}` : name).split('/').slice(1).join('/')
    const destination = path.resolve(root, relative)
    if (relative !== '' && (type === '0' || type === '\0' || type === '5')) {
      const within = path.relative(root, destination)
      if (within === '' || within.split(path.sep)[0] === '..' || path.isAbsolute(within)) throw new Error(`refusing ${relative}: outside ${target}`)
      if (type === '5') fs.mkdirSync(destination, { recursive: true })
      else {
        fs.mkdirSync(path.dirname(destination), { recursive: true })
        fs.writeFileSync(destination, archive.subarray(at + 512, at + 512 + size))
      }
    }
    at += 512 + Math.ceil(size / 512) * 512
  }
}

const ARCHES = ['x64', 'arm64']
/** A JSON file of this checkout; a build that cannot read one stops here, saying which. */
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`cannot read ${file}: ${error.message}`)
  }
}

const lock = readJson('package-lock.json')
const koffiVersion = readJson('node_modules/koffi/package.json').version

for (const arch of ARCHES) {
  const name = `@koromix/koffi-win32-${arch}`
  const target = path.join('node_modules', name)
  if (fs.existsSync(path.join(target, 'package.json'))) {
    console.log(`${name}: already installed`)
    continue
  }
  const locked = lock.packages[`node_modules/${name}`]
  if (!locked?.integrity || locked.version !== koffiVersion) throw new Error(`${name}@${koffiVersion} is not in package-lock.json`)
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'koffi-binary-'))
  try {
    const tarball = execFileSync('npm', ['pack', `${name}@${koffiVersion}`, '--pack-destination', scratch, '--silent'], { encoding: 'utf8', shell: process.platform === 'win32' }).trim().split('\n').pop()
    const bytes = fs.readFileSync(path.join(scratch, tarball))
    const [algorithm, expected] = locked.integrity.split('-')
    const actual = crypto.createHash(algorithm).update(bytes).digest('base64')
    if (actual !== expected) throw new Error(`${name}: integrity does not match package-lock.json`)
    fs.mkdirSync(target, { recursive: true })
    extractPackage(bytes, target)
    console.log(`${name}@${koffiVersion}: added`)
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true })
  }
}
