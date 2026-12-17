import { createRequire } from 'module'
import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const { platformPackagesFor } = require('./platform-packages.cjs') as {
  platformPackagesFor: (lockfile: unknown, target: { os: string; cpu: string }) => { needed: string[]; unwanted: string[] }
}

const lockfile = {
  packages: {
    '': { dependencies: { addon: '1.0.0' }, devDependencies: { tool: '1.0.0' } },
    'node_modules/addon': {
      version: '1.0.0',
      optionalDependencies: { 'addon-win-x64': '1.0.0', 'addon-win-arm64': '1.0.0', 'addon-linux-x64-gnu': '1.0.0', 'addon-linux-x64-musl': '1.0.0' },
    },
    'node_modules/addon-win-x64': { version: '1.0.0', os: ['win32'], cpu: ['x64'], optional: true },
    'node_modules/addon-win-arm64': { version: '1.0.0', os: ['win32'], cpu: ['arm64'], optional: true },
    'node_modules/addon-linux-x64-gnu': { version: '1.0.0', os: ['linux'], cpu: ['x64'], libc: ['glibc'], optional: true },
    'node_modules/addon-linux-x64-musl': { version: '1.0.0', os: ['linux'], cpu: ['x64'], libc: ['musl'], optional: true },
    // Only a dev dependency reaches this one, so it is never packaged.
    'node_modules/tool': { version: '1.0.0', dev: true, optionalDependencies: { 'tool-win-arm64': '1.0.0' } },
    'node_modules/tool-win-arm64': { version: '1.0.0', os: ['win32'], cpu: ['arm64'], dev: true, optional: true },
  },
}

describe('platformPackagesFor', () => {
  it('needs the target arch package and rejects the other arch', () => {
    expect(platformPackagesFor(lockfile, { os: 'win32', cpu: 'arm64' })).toEqual({
      needed: ['node_modules/addon-win-arm64'],
      unwanted: ['node_modules/addon-linux-x64-gnu', 'node_modules/addon-linux-x64-musl', 'node_modules/addon-win-x64'],
    })
    expect(platformPackagesFor(lockfile, { os: 'win32', cpu: 'x64' }).needed).toEqual(['node_modules/addon-win-x64'])
  })

  it('takes the glibc package on Linux', () => {
    expect(platformPackagesFor(lockfile, { os: 'linux', cpu: 'x64' }).needed).toEqual(['node_modules/addon-linux-x64-gnu'])
  })

  it('needs every packaged platform package for each Windows arch in the real lockfile', () => {
    const real = require('../../package-lock.json')
    for (const cpu of ['x64', 'arm64']) {
      const { needed } = platformPackagesFor(real, { os: 'win32', cpu })
      expect(needed).toContain(`node_modules/sherpa-onnx-win-${cpu}`)
      expect(needed).toContain(`node_modules/@koromix/koffi-win32-${cpu}`)
    }
  })
})
