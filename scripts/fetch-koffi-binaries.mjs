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
import { x as extractTar } from 'tar'
import { z } from 'zod'

const ARCHES = ['x64', 'arm64']
/** A JSON file of this checkout; a build that cannot read one stops here, saying which. */
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`cannot read ${file}: ${error.message}`)
  }
}

const lockedPackage = z.object({ version: z.string(), integrity: z.string() })
const packages = z.object({ packages: z.record(z.string(), z.unknown()) }).parse(readJson('package-lock.json')).packages
const koffiVersion = z.object({ version: z.string().regex(/^\d+\.\d+\.\d+$/) }).parse(readJson('node_modules/koffi/package.json')).version

for (const arch of ARCHES) {
  const name = `@koromix/koffi-win32-${arch}`
  const target = path.join('node_modules', name)
  const locked = lockedPackage.parse(packages[`node_modules/${name}`])
  if (locked.version !== koffiVersion) throw new Error(`${name} does not match koffi ${koffiVersion}`)
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'koffi-binary-'))
  try {
    const tarball = execFileSync('npm', ['pack', `${name}@${koffiVersion}`, '--prefer-offline', '--silent'], { cwd: scratch, encoding: 'utf8', shell: process.platform === 'win32' }).trim().split('\n').pop()
    const bytes = fs.readFileSync(path.join(scratch, tarball))
    const [algorithm, expected] = locked.integrity.split('-')
    const actual = crypto.createHash(algorithm).update(bytes).digest('base64')
    if (actual !== expected) throw new Error(`${name}: integrity does not match package-lock.json`)
    // Extract both packages on every build. A stale manifest or an interrupted
    // previous extraction must never count as a complete installation.
    const unpacked = path.join(scratch, 'unpacked')
    fs.mkdirSync(unpacked)
    await extractTar({ file: path.join(scratch, tarball), cwd: unpacked, strip: 1, strict: true })
    const binary = path.join(unpacked, `win32_${arch}`, 'koffi.node')
    if (!fs.statSync(binary).size) throw new Error(`Empty native binary: ${binary}`)
    fs.cpSync(unpacked, target, { recursive: true })
    console.log(`${name}@${koffiVersion}: added`)
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true })
  }
}
