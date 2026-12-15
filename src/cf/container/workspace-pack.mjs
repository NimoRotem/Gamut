// The workspace's pack: a copy in the store of the files a container had on its disk when it last
// stopped, as one tar compressed with zstd, so that the next start downloads one object instead of
// each file. The files at their paths in the store stay what the workspace is: the pack is only a
// faster way to fill the disk, and a start with no usable pack copies the files one by one.
// AgentDurableObject keeps which pack is current (src/cf/objects/cloudflare-agent.ts).
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable, Transform, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import zlib from 'node:zlib'

const ZSTD_LEVEL = 3
// A pack download that sends no bytes for this long is ended. A connection cut on the way can leave
// the reader waiting for minutes (fetch's own body timeout), and the retry waits behind it.
export const PACK_STALL_MS = 30_000

/**
 * What a pack can hold, from the saved entries of a container that saved everything: each entry with
 * what a restore needs, and `packed` unless it is a file this container reads from the store (a cold
 * file: packing it would download it). The agent's object then leaves more files out (packAndSeal).
 * `stale` names the files whose version the store gives only once the container has exited (changes
 * held at the paths of cold files): the next start reads those from the store.
 */
export function packManifest(saved, cold, excluded) {
  const entries = []
  const stale = []
  for (const [rel, entry] of saved) {
    if (excluded.has(rel.split('/')[0])) continue
    if (entry.kind === 'file' && !entry.version) {
      stale.push(rel)
      continue
    }
    const packed = entry.kind !== 'file' || !cold.has(rel)
    entries.push({
      path: rel,
      kind: entry.kind,
      mode: entry.mode ?? null,
      ...(entry.kind === 'file' ? { size: entry.size, mtimeMs: entry.mtimeMs } : {}),
      ...(entry.kind === 'symlink' ? { target: entry.target } : {}),
      ...(entry.version ? { version: entry.version } : {}),
      packed,
    })
  }
  // In path order: a folder comes before what is in it, so unpacking makes it with its own mode.
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return { entries, stale }
}

/**
 * The pack of `paths` under `workspace`, as a stream of tar.zst, and `done`, which fails when tar
 * could not read one of them: a pack is used only once `done` has settled without an error.
 */
export function packStream(workspace, paths) {
  // Each path is a name, never an option, and a folder brings only itself: the list names what is packed.
  // posix keeps each file's time to the nanosecond (gnu only whole seconds); atime and ctime are not restored, so not kept.
  const tar = spawn('tar', ['-c', '-f', '-', '-C', workspace, '--format=posix', '--pax-option=delete=atime,delete=ctime', '--null', '--verbatim-files-from', '--no-recursion', '-T', '-'], { stdio: ['pipe', 'pipe', 'pipe'] })
  let stderr = ''
  tar.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  const done = new Promise((resolve, reject) => {
    tar.on('error', reject)
    tar.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`tar exited with ${code}: ${stderr.slice(0, 500)}`))))
  })
  tar.stdin.end(paths.map((rel) => `${rel}\0`).join(''))
  const stream = tar.stdout.pipe(zlib.createZstdCompress({ params: { [zlib.constants.ZSTD_c_compressionLevel]: ZSTD_LEVEL } }))
  return { stream, done }
}

// A pack is downloaded in parts of this size, this many at a time. One connection carries about 30
// to 60 MiB/s, and 16 parts at once about 130 to 180 MiB/s, about as fast as the unpack writes
// (measured in a prod container, 2026-12-07). At most this many parts are held: 128 MiB.
export const PACK_PART_BYTES = 8 * 1024 ** 2
export const PACK_PARTS_AT_ONCE = 16
// A part that fails, or does not hold the bytes asked for, is downloaded again up to this many tries
// in all. Only then does the download fail, and the restore downloads the whole pack again.
export const PACK_PART_TRIES = 3

/**
 * The pack at `url` as one stream of its bytes in order, downloaded with `fetch` in parts of
 * `partBytes`, `atOnce` at a time. A store that answers the first part with the whole pack (no
 * ranges) is streamed as it is. Cancelling the stream stops the parts still downloading.
 * `onPartRetry` gets why a part is downloaded again.
 * @param {string} url
 * @param {*} fetch
 * @param {{ partBytes?: number, atOnce?: number, tries?: number, onPartRetry?: (message: string) => void }} [options]
 */
export function packDownload(url, fetch, { partBytes = PACK_PART_BYTES, atOnce = PACK_PARTS_AT_ONCE, tries = PACK_PART_TRIES, onPartRetry = () => {} } = {}) {
  const stop = new AbortController()
  const get = async (start, end) => {
    const response = await fetch(url, { headers: { range: `bytes=${start}-${end}` }, signal: stop.signal })
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`reading the pack: ${response.status}`)
    }
    return response
  }
  // The bytes from `start` to `end` of the pack. A part of another range or length would fail the
  // unpack in the middle of the pack, so it fails here, before the unpack reads it.
  const checked = async (response, start, end) => {
    const range = response.headers.get('content-range') ?? ''
    const [, from, to] = /^bytes (\d+)-(\d+)\//.exec(range) ?? []
    if (response.status !== 206 || Number(from) !== start || Number(to) !== end) {
      await response.body?.cancel()
      throw new Error(`asked for bytes ${start}-${end}, the store answered ${response.status} with content-range "${range}"`)
    }
    const bytes = await response.arrayBuffer()
    if (bytes.byteLength !== end - start + 1) throw new Error(`expected ${end - start + 1} bytes, received ${bytes.byteLength}`)
    return bytes
  }
  // The part from `start` to `end`, checked, downloaded again when it fails. `response` is the first try when already asked for.
  const part = async (start, end, response) => {
    const index = start / partBytes
    for (let attempt = 1; attempt <= tries; attempt++) {
      try {
        return await checked(response ?? (await get(start, end)), start, end)
      } catch (error) {
        response = undefined
        if (stop.signal.aborted) throw error
        const message = `reading part ${index} of the pack failed (try ${attempt} of ${tries}): ${error.message}`
        if (attempt === tries) throw new Error(message, { cause: error })
        onPartRetry(message)
      }
    }
    throw new Error(`reading part ${index} of the pack: no tries`)
  }
  // The parts asked for and not yet given, in order; the whole pack's body when the store has no ranges.
  const downloading = []
  let whole = null
  let next = 0
  let total = 0
  const queue = (bytes) => {
    // Given in order below; one that fails while the ones before it are read is not left unhandled.
    bytes.catch(() => {})
    downloading.push(bytes)
  }
  const more = () => {
    while (downloading.length < atOnce && next < total) {
      const start = next
      next += partBytes
      queue(part(start, Math.min(start + partBytes, total) - 1))
    }
  }
  return new ReadableStream({
    async start() {
      const first = await get(0, partBytes - 1)
      if (first.status !== 206) {
        whole = first.body.getReader()
        return
      }
      total = Number(/\/(\d+)$/.exec(first.headers.get('content-range') ?? '')?.[1])
      if (!Number.isFinite(total)) throw new Error('reading the pack: the store gave no size')
      next = partBytes
      queue(part(0, Math.min(partBytes, total) - 1, first))
      more()
    },
    async pull(controller) {
      if (whole) {
        const { done, value } = await whole.read()
        if (done) controller.close()
        else controller.enqueue(value)
        return
      }
      if (!downloading.length) return controller.close()
      const part = await downloading.shift()
      more()
      controller.enqueue(new Uint8Array(part))
    },
    // Called also while a part is awaited: the downloads stop at once, and so does a whole pack's body.
    cancel(reason) {
      stop.abort(reason)
      whole?.cancel(reason).catch(() => {})
    },
  }, { highWaterMark: 0 })
}

/**
 * Unpacks a tar.zst `body` (a web stream) into `workspace`, with the modes and times it holds,
 * leaving out `skip` and everything under each of those paths.
 */
export async function unpack(body, workspace, skip, stallMs = PACK_STALL_MS) {
  const args = ['-x', '-f', '-', '-C', workspace, '-p', '--no-same-owner']
  let list = null
  if (skip.length > 0) {
    // tar reads --exclude-from by lines and strips each line's trailing spaces (--null does not change
    // that), so a path that ends in whitespace or holds a line break goes on the command line as it is.
    const odd = (rel) => /\s$|\n/.test(rel)
    list = path.join(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pack-')), 'skip')
    await fs.promises.writeFile(list, skip.filter((rel) => !odd(rel)).map((rel) => `${rel}\n`).join(''))
    args.push('--anchored', '--no-wildcards', '--exclude-from', list, ...skip.filter(odd).map((rel) => `--exclude=${rel}`))
  }
  try {
    const tar = spawn('tar', args, { stdio: ['pipe', 'ignore', 'pipe'] })
    let stderr = ''
    tar.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    const exited = new Promise((resolve, reject) => {
      tar.on('error', reject)
      tar.on('close', resolve)
    })
    let received = 0
    let stall = null
    const counting = new Transform({
      transform(chunk, _encoding, done) {
        received += chunk.length
        stall.refresh()
        done(null, chunk)
      },
      flush(done) {
        clearTimeout(stall)
        done()
      },
      destroy(error, done) {
        clearTimeout(stall)
        done(error)
      },
    })
    stall = setTimeout(() => counting.destroy(new Error(`no bytes of the pack arrived for ${stallMs} ms`)), stallMs)
    // tar stops at the archive's end marker and closes its input while the zeros padding the pack after it
    // may still be arriving. Once tar has ended with 0, the rest is read and dropped, so the unpack still
    // waits for the whole download and fails when the download fails.
    let tarEnded = false
    tar.stdin.on('error', () => {})
    const toTar = new Writable({
      write(chunk, _encoding, done) {
        if (tarEnded) return done()
        tar.stdin.write(chunk, (error) => {
          // EPIPE while tar is exiting; ERR_STREAM_DESTROYED once Node has seen tar exit and closed its input.
          if (error?.code !== 'EPIPE' && error?.code !== 'ERR_STREAM_DESTROYED') return done(error)
          exited.then((code) => {
            tarEnded = code === 0
            done(tarEnded ? null : error)
          }, done)
        })
      },
      final(done) {
        if (!tarEnded) tar.stdin.end()
        done()
      },
      destroy(error, done) {
        tar.stdin.destroy()
        done(error)
      },
    })
    try {
      await pipeline(Readable.fromWeb(body), counting, zlib.createZstdDecompress(), toTar)
    } catch (error) {
      // The pipeline says only that a stream closed early; tar's exit says whether tar or the download stopped.
      const code = await exited
      throw new Error(`unpacking stopped after ${received} bytes of the pack (${error.message}); tar exited with ${code}${stderr ? `: ${stderr.slice(0, 500)}` : ''}`, { cause: error })
    }
    const code = await exited
    if (code !== 0) throw new Error(`tar exited with ${code}: ${stderr.slice(0, 500)}`)
  } finally {
    if (list) await fs.promises.rm(path.dirname(list), { recursive: true, force: true })
  }
}
