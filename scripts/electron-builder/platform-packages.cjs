// Platform packages for each packaged architecture.
//
// Some dependencies ship their native code as one npm package per platform
// (sherpa-onnx-win-arm64, @koromix/koffi-darwin-x64, …), listed as optional
// dependencies with `os` / `cpu` fields. npm installs only the ones that match
// the machine running `npm ci`, so a Windows x64 runner that packages both x64
// and arm64 used to put the x64 addon into the arm64 app.
//
// electron-builder packages one architecture at a time. Before each, the
// `beforePack` hook re-installs from the lockfile with npm's `--cpu` / `--os`
// set to that target, so npm swaps in that target's platform packages (with
// the lockfile's integrity checks). `afterPack` checks the packaged app holds
// exactly the platform packages the lockfile says the target needs, so a
// missing one fails the build instead of the app. When everything is built,
// `afterAllArtifactBuild` puts this machine's own packages back.

const { execFileSync, execSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

/** electron-builder's Arch enum, by value. */
const ARCH_NAMES = { 0: 'ia32', 1: 'x64', 2: 'armv7l', 3: 'arm64', 4: 'universal' }
/** What npm's `cpu` field calls electron-builder's arch. */
const NPM_CPU = { ia32: 'ia32', x64: 'x64', armv7l: 'arm', arm64: 'arm64' }

function archName(arch) {
  return typeof arch === 'string' ? arch : ARCH_NAMES[arch]
}

/** Whether an npm `os` / `cpu` / `libc` list allows a value (missing list: anything). */
function allows(list, value) {
  if (!Array.isArray(list) || list.length === 0) return true
  if (list.includes(`!${value}`)) return false
  const positives = list.filter((entry) => !entry.startsWith('!'))
  return positives.length === 0 || positives.includes(value)
}

function matchesTarget(entry, target) {
  if (!allows(entry.os, target.os) || !allows(entry.cpu, target.cpu)) return false
  // Electron's Linux builds link against glibc.
  if (target.os === 'linux' && !allows(entry.libc, 'glibc')) return false
  return true
}

/** Where node would find `name` when required from the package at `fromPath`, per the lockfile. */
function resolveInLockfile(packages, fromPath, name) {
  let base = fromPath
  for (;;) {
    const candidate = base ? `${base}/node_modules/${name}` : `node_modules/${name}`
    if (packages[candidate]) return candidate
    if (!base) return null
    const index = base.lastIndexOf('/node_modules/')
    base = index === -1 ? '' : base.slice(0, index)
  }
}

/**
 * The platform-specific packages (an `os` or `cpu` field) the app reaches
 * through its production dependencies, split into those the target needs and
 * those it must not carry. Paths are the lockfile's, e.g.
 * `node_modules/sherpa-onnx-win-arm64`.
 */
function platformPackagesFor(lockfile, target) {
  const packages = lockfile.packages ?? {}
  const root = packages[''] ?? {}
  const reachable = new Set()
  const queue = []

  const visit = (fromPath, deps) => {
    for (const name of Object.keys(deps ?? {})) {
      const resolved = resolveInLockfile(packages, fromPath, name)
      if (resolved && !reachable.has(resolved)) {
        reachable.add(resolved)
        queue.push(resolved)
      }
    }
  }

  visit('', { ...root.dependencies, ...root.optionalDependencies })
  while (queue.length > 0) {
    const current = queue.shift()
    const entry = packages[current]
    // A package npm would not install for the target brings none of its dependencies.
    if (!matchesTarget(entry, target)) continue
    visit(current, { ...entry.dependencies, ...entry.optionalDependencies })
  }

  const needed = []
  const unwanted = []
  for (const pkgPath of reachable) {
    const entry = packages[pkgPath]
    if (!entry.os && !entry.cpu) continue
    if (matchesTarget(entry, target)) needed.push(pkgPath)
    else unwanted.push(pkgPath)
  }
  return { needed: needed.sort(), unwanted: unwanted.sort() }
}

function readLockfile(appDir) {
  return JSON.parse(fs.readFileSync(path.join(appDir, 'package-lock.json'), 'utf8'))
}

/** Re-install from the lockfile with the platform packages of `os` / `cpu`. */
function installPlatformPackages(appDir, os, cpu) {
  const args = ['install', '--no-save', '--ignore-scripts', '--no-audit', '--no-fund', `--os=${os}`, `--cpu=${cpu}`]
  if (os === 'linux') args.push('--libc=glibc')
  console.log(`  • installing platform packages  os=${os} cpu=${cpu}`)
  const options = { cwd: appDir, stdio: 'inherit' }
  // Under `npm run`, run that same npm's CLI with node: no shell, and the npm the build was started with.
  if (process.env.npm_execpath?.endsWith('.js')) execFileSync(process.execPath, [process.env.npm_execpath, ...args], options)
  // Started outside npm (npx, a shell): a .cmd needs a shell on Windows. The arguments are fixed words.
  else execSync(`npm ${args.join(' ')}`, options)
}

function targetOf(context) {
  const arch = archName(context.arch)
  const cpu = NPM_CPU[arch]
  if (!cpu) throw new Error(`No npm cpu for electron-builder arch ${arch} (a universal build packs each arch separately first)`)
  return { os: context.electronPlatformName, cpu }
}

async function beforePack(context) {
  const target = targetOf(context)
  installPlatformPackages(context.packager.info.appDir, target.os, target.cpu)
}

/** Every package directory in the packaged app, as `node_modules/...` paths. */
function packagedPackageDirs(resourcesDir) {
  const dirs = new Set()
  const archive = path.join(resourcesDir, 'app.asar')
  if (fs.existsSync(archive)) {
    // @electron/asar comes with electron-builder; resolve it from there.
    const asar = require(require.resolve('@electron/asar', { paths: [path.dirname(require.resolve('app-builder-lib'))] }))
    for (const file of asar.listPackage(archive)) {
      const normalized = file.replace(/\\/g, '/').replace(/^\//, '')
      if (normalized.endsWith('/package.json')) dirs.add(normalized.slice(0, -'/package.json'.length))
    }
    return dirs
  }
  const appDir = path.join(resourcesDir, 'app')
  const walk = (relative) => {
    const absolute = path.join(appDir, relative)
    if (fs.existsSync(path.join(absolute, 'package.json'))) dirs.add(relative.replace(/\\/g, '/'))
    const nested = path.join(absolute, 'node_modules')
    if (!fs.existsSync(nested)) return
    for (const name of fs.readdirSync(nested)) {
      if (name.startsWith('@')) {
        for (const scoped of fs.readdirSync(path.join(nested, name))) walk(path.join(relative, 'node_modules', name, scoped))
      } else if (!name.startsWith('.')) {
        walk(path.join(relative, 'node_modules', name))
      }
    }
  }
  walk('')
  return dirs
}

async function afterPack(context) {
  const target = targetOf(context)
  const { needed, unwanted } = platformPackagesFor(readLockfile(context.packager.info.appDir), target)
  const packaged = packagedPackageDirs(context.packager.getResourcesDir(context.appOutDir))
  const missing = needed.filter((pkgPath) => !packaged.has(pkgPath))
  const stray = unwanted.filter((pkgPath) => packaged.has(pkgPath))
  if (missing.length > 0 || stray.length > 0) {
    const lines = [`Platform packages do not match ${target.os}-${target.cpu} in ${context.appOutDir}.`]
    if (missing.length > 0) lines.push(`Missing: ${missing.join(', ')}`)
    if (stray.length > 0) lines.push(`For another platform: ${stray.join(', ')}`)
    throw new Error(lines.join('\n'))
  }
  console.log(`  • platform packages match  os=${target.os} cpu=${target.cpu} packages=${needed.length}`)
}

async function afterAllArtifactBuild() {
  installPlatformPackages(process.cwd(), process.platform, process.arch)
  return []
}

module.exports = { platformPackagesFor, matchesTarget, beforePack, afterPack, afterAllArtifactBuild }
