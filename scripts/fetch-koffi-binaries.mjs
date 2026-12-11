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
    // npm tarballs hold one folder, `package/`. The archive is named from its own folder: GNU tar, which Git
    // for Windows puts first on the path, reads a `C:` in an archive's path as a remote host.
    execFileSync('tar', ['-xzf', tarball, '-C', path.resolve(target), '--strip-components=1'], { cwd: scratch })
    console.log(`${name}@${koffiVersion}: added`)
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true })
  }
}
