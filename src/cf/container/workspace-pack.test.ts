import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { packDownload, unpack } from './workspace-pack.mjs'

/** A store holding `bytes` at one URL that answers ranges, and what it was asked. */
function rangedStore(bytes: Uint8Array<ArrayBuffer>, { ranges = true } = {}) {
  let open = 0
  const seen = { requests: 0, mostAtOnce: 0, aborted: 0 }
  const fetch = async (_url: string, init: { headers: { range: string }; signal: AbortSignal }) => {
    seen.requests++
    open++
    seen.mostAtOnce = Math.max(seen.mostAtOnce, open)
    init.signal.addEventListener('abort', () => seen.aborted++)
    try {
      // Parts answer out of order: later ones first.
      await new Promise((resolve) => setTimeout(resolve, 20 - seen.requests))
      if (!ranges) return new Response(bytes)
      const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(init.headers.range)!.map(Number)
      const last = Math.min(end, bytes.length - 1)
      return new Response(bytes.slice(start, last + 1), { status: 206, headers: { 'content-range': `bytes ${start}-${last}/${bytes.length}` } })
    } finally {
      open--
    }
  }
  return { fetch: fetch as unknown as typeof globalThis.fetch, seen }
}

const read = async (stream: ReadableStream<Uint8Array>) => new Uint8Array(await new Response(stream).arrayBuffer())

describe('packDownload', () => {
  const pack = Uint8Array.from({ length: 1000 }, (_, i) => i % 251)

  it('downloads the pack in parts, a few at a time, and gives its bytes in order', async () => {
    const store = rangedStore(pack)

    const bytes = await read(packDownload('http://workspace.internal/pack/p.tar.zst', store.fetch, { partBytes: 64, atOnce: 4 }))

    expect(bytes).toEqual(pack)
    expect(store.seen.requests).toBe(16)
    expect(store.seen.mostAtOnce).toBeLessThanOrEqual(4)
  })

  it('streams the whole pack when the store answers without ranges', async () => {
    const store = rangedStore(pack, { ranges: false })

    const bytes = await read(packDownload('http://workspace.internal/pack/p.tar.zst', store.fetch, { partBytes: 64, atOnce: 4 }))

    expect(bytes).toEqual(pack)
    expect(store.seen.requests).toBe(1)
  })

  it('stops the parts still downloading when the reader cancels', async () => {
    const store = rangedStore(pack)
    const reader = packDownload('http://workspace.internal/pack/p.tar.zst', store.fetch, { partBytes: 64, atOnce: 4 }).getReader()

    await reader.read()
    await reader.cancel()

    expect(store.seen.requests).toBeLessThan(16)
    expect(store.seen.aborted).toBeGreaterThan(0)
  })

  it('downloads a short part again, and gives the pack in order', async () => {
    const store = rangedStore(pack)
    let partTwo = 0
    const shortOnce = (async (url: string, init: { headers: { range: string }; signal: AbortSignal }) => {
      const response = await store.fetch(url, init as never)
      if (!init.headers.range.startsWith('bytes=128-') || ++partTwo > 1) return response
      const bytes = new Uint8Array(await response.arrayBuffer())
      return new Response(bytes.slice(0, 32), { status: 206, headers: response.headers })
    }) as unknown as typeof fetch
    const retries: string[] = []

    const bytes = await read(packDownload('http://workspace.internal/pack/p.tar.zst', shortOnce, { partBytes: 64, atOnce: 4, onPartRetry: (message: string) => retries.push(message) }))

    expect(bytes).toEqual(pack)
    expect(partTwo).toBe(2)
    expect(retries).toEqual(['reading part 2 of the pack failed (try 1 of 3): expected 64 bytes, received 32'])
  })

  it('downloads a part again when the store answers another range', async () => {
    const store = rangedStore(pack)
    let partTwo = 0
    const wrongOnce = (async (url: string, init: { headers: { range: string }; signal: AbortSignal }) =>
      init.headers.range.startsWith('bytes=128-') && ++partTwo === 1
        ? store.fetch(url, { ...init, headers: { range: 'bytes=192-255' } } as never)
        : store.fetch(url, init as never)) as unknown as typeof fetch
    const retries: string[] = []

    const bytes = await read(packDownload('http://workspace.internal/pack/p.tar.zst', wrongOnce, { partBytes: 64, atOnce: 4, onPartRetry: (message: string) => retries.push(message) }))

    expect(bytes).toEqual(pack)
    expect(retries).toEqual(['reading part 2 of the pack failed (try 1 of 3): asked for bytes 128-191, the store answered 206 with content-range "bytes 192-255/1000"'])
  })

  it('fails when a part fails every try', async () => {
    const store = rangedStore(pack)
    let partTwo = 0
    const failing = (async (url: string, init: { headers: { range: string }; signal: AbortSignal }) => {
      if (!init.headers.range.startsWith('bytes=128-')) return store.fetch(url, init as never)
      partTwo++
      return new Response('the store is away', { status: 503 })
    }) as unknown as typeof fetch

    await expect(read(packDownload('http://workspace.internal/pack/p.tar.zst', failing, { partBytes: 64, atOnce: 4 })))
      .rejects.toThrow('reading part 2 of the pack failed (try 3 of 3): reading the pack: 503')
    expect(partTwo).toBe(3)
  })
})

describe('unpack', () => {
  it('takes a pack whose tar ends before the stream does: tar closes its input at the end marker, with padding still to come', async () => {
    const src = mkdtempSync(join(tmpdir(), 'pack-src-'))
    writeFileSync(join(src, 'notes.md'), '# Notes')
    const tar = spawnSync('tar', ['-c', '-f', '-', '-C', src, '--format=posix', 'notes.md']).stdout
    // Zeros after the archive, more than tar reads past its end marker: writing them meets a closed input.
    const pack = zstdCompressSync(Buffer.concat([tar, Buffer.alloc(4 * 1024 ** 2)]))
    const out = mkdtempSync(join(tmpdir(), 'pack-out-'))

    await unpack(new Response(pack).body, out, [])

    expect(readFileSync(join(out, 'notes.md'), 'utf8')).toBe('# Notes')
  })

  it('takes a pack whose padding arrives after tar has exited', async () => {
    const src = mkdtempSync(join(tmpdir(), 'pack-src-'))
    writeFileSync(join(src, 'notes.md'), '# Notes')
    const tar = spawnSync('tar', ['-c', '-f', '-', '-C', src, '--format=posix', 'notes.md']).stdout
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(zstdCompressSync(tar))
        // After tar has read its end marker and exited, so the zeros meet an input Node has already closed.
        setTimeout(() => {
          controller.enqueue(zstdCompressSync(Buffer.alloc(1024 ** 2)))
          controller.close()
        }, 500)
      },
    })
    const out = mkdtempSync(join(tmpdir(), 'pack-out-'))

    await unpack(body, out, [])

    expect(readFileSync(join(out, 'notes.md'), 'utf8')).toBe('# Notes')
  })

  it('fails when the pack is cut inside an entry: tar does not end with 0', async () => {
    const src = mkdtempSync(join(tmpdir(), 'pack-src-'))
    writeFileSync(join(src, 'report.bin'), Buffer.alloc(64 * 1024, 7))
    const tar = spawnSync('tar', ['-c', '-f', '-', '-C', src, '--format=posix', 'report.bin']).stdout
    const pack = zstdCompressSync(tar.subarray(0, 20 * 1024))
    const out = mkdtempSync(join(tmpdir(), 'pack-out-'))

    await expect(unpack(new Response(pack).body, out, [])).rejects.toThrow(/tar exited with [1-9]/)
  })
  it('fails when the download fails between two entries, though tar ends with 0 at that point', async () => {
    const src = mkdtempSync(join(tmpdir(), 'pack-src-'))
    writeFileSync(join(src, 'notes.md'), '# Notes')
    spawnSync('ln', ['-s', 'notes.md', join(src, 'zz-latest.md')])
    const first = spawnSync('tar', ['-c', '-f', '-', '-b', '1', '-C', src, '--format=posix', 'notes.md']).stdout
    const both = spawnSync('tar', ['-c', '-f', '-', '-b', '1', '-C', src, '--format=posix', 'notes.md', 'zz-latest.md']).stdout
    // The download breaks right after notes.md, before the symlink's entry: tar sees a clean end.
    const sent = zstdCompressSync(both.subarray(0, first.length - 1024))
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(sent)
        // After tar has read all it was sent and waits for more.
        setTimeout(() => controller.error(new Error('part 2 of the pack failed')), 300)
      },
    })
    const out = mkdtempSync(join(tmpdir(), 'pack-out-'))

    await expect(unpack(body, out, [])).rejects.toThrow(/part 2 of the pack failed/)
  })
})
