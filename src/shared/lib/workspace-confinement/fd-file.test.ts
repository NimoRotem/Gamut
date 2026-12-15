import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FdFile } from './fd-file'
import { observeStorageCalls } from './storage-observer'

describe('FdFile', () => {
  let dir: string
  const file = (name: string) => path.join(dir, name)
  const open = (name: string) => new FdFile(fs.openSync(file(name), fs.constants.O_RDONLY | fs.constants.O_NONBLOCK))
  const closed = (fd: number): boolean => {
    try {
      fs.fstatSync(fd)
      return false
    } catch {
      return true
    }
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fd-file-'))
  })
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('reads a whole file of any size exactly, as Node does', async () => {
    // Around every boundary the reader has: empty, one byte, the chunk size and either side of it, several chunks.
    for (const size of [0, 1, 100, 65535, 65536, 65537, 131072, 1_000_003]) {
      const bytes = Buffer.alloc(size)
      for (let i = 0; i < size; i++) bytes[i] = (i * 31 + size) % 251
      fs.writeFileSync(file(`f${size}`), bytes)
      const f = open(`f${size}`)
      const read = await f.readFile()
      await f.close()
      expect(read.length, `size ${size}`).toBe(size)
      expect(read.equals(bytes), `size ${size}`).toBe(true)
    }
  })

  it('reads to the end of a file that grew after it was opened', async () => {
    fs.writeFileSync(file('growing'), 'a'.repeat(1000))
    const f = open('growing')
    await f.stat()
    fs.appendFileSync(file('growing'), 'b'.repeat(200_000))
    const read = await f.readFile()
    await f.close()
    expect(read.length).toBe(201_000)
    expect(read.subarray(0, 1000).toString()).toBe('a'.repeat(1000))
    expect(read.subarray(1000).toString()).toBe('b'.repeat(200_000))
  })

  it('reads what is left of a file that shrank after it was opened', async () => {
    fs.writeFileSync(file('shrinking'), 'x'.repeat(50_000))
    const f = open('shrinking')
    fs.truncateSync(file('shrinking'), 10)
    const read = await f.readFile()
    await f.close()
    expect(read.toString()).toBe('x'.repeat(10))
  })

  it('refuses to read a directory, as EISDIR', async () => {
    fs.mkdirSync(file('folder'))
    const f = open('folder')
    await expect(f.readFile()).rejects.toMatchObject({ code: 'EISDIR' })
    await f.close()
  })

  it('refuses to read a named pipe as a file, without waiting on it', async () => {
    const { execFileSync } = await import('child_process')
    execFileSync('mkfifo', [file('pipe')])
    const f = open('pipe')
    await expect(f.readFile()).rejects.toMatchObject({ code: 'ENXIO' })
    await f.close()
  })

  it('reads at an offset, and reports the end of the file as zero bytes', async () => {
    fs.writeFileSync(file('offsets'), '0123456789')
    const f = open('offsets')
    const buffer = Buffer.alloc(4)
    expect(await f.read(buffer, 0, 4, 3)).toEqual({ bytesRead: 4 })
    expect(buffer.toString()).toBe('3456')
    expect(await f.read(buffer, 0, 4, 8)).toEqual({ bytesRead: 2 })
    expect(await f.read(buffer, 0, 4, 10)).toEqual({ bytesRead: 0 })
    await f.close()
  })

  it('streams a range, in the chunk size asked for, and closes the file when the stream ends', async () => {
    fs.writeFileSync(file('ranged'), Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 256)))
    const fd = fs.openSync(file('ranged'), fs.constants.O_RDONLY)
    const stream = new FdFile(fd).createReadStream({ start: 100, end: 899, highWaterMark: 128 })
    const chunks: Buffer[] = []
    for await (const chunk of stream) chunks.push(chunk as Buffer)
    expect(chunks.map((chunk) => chunk.length)).toEqual([128, 128, 128, 128, 128, 128, 32])
    expect(Buffer.concat(chunks).equals(Buffer.from(Array.from({ length: 800 }, (_, i) => (i + 100) % 256)))).toBe(true)
    await new Promise((resolve) => setImmediate(resolve))
    expect(closed(fd)).toBe(true)
  })

  it('closes the file when a stream is abandoned part way', async () => {
    fs.writeFileSync(file('abandoned'), 'x'.repeat(500_000))
    const fd = fs.openSync(file('abandoned'), fs.constants.O_RDONLY)
    const stream = new FdFile(fd).createReadStream({ highWaterMark: 1024 })
    await new Promise((resolve) => stream.once('data', resolve))
    stream.destroy()
    await new Promise<void>((resolve) => stream.once('close', () => resolve()))
    expect(closed(fd)).toBe(true)
  })

  it('closes once: a second close, or a close after a stream took the file, leaves other files alone', async () => {
    fs.writeFileSync(file('once'), 'x')
    const fd = fs.openSync(file('once'), fs.constants.O_RDONLY)
    const f = new FdFile(fd)
    await f.close()
    // The number is free now and goes to the next file opened. Closing again must not close that one.
    const reused = fs.openSync(file('once'), fs.constants.O_RDONLY)
    expect(reused).toBe(fd)
    await f.close()
    expect(closed(reused)).toBe(false)
    fs.closeSync(reused)

    const streamed = new FdFile(fs.openSync(file('once'), fs.constants.O_RDONLY))
    const stream = streamed.createReadStream()
    for await (const _ of stream) void _
    await new Promise((resolve) => setImmediate(resolve))
    const next = fs.openSync(file('once'), fs.constants.O_RDONLY)
    await streamed.close()
    expect(closed(next)).toBe(false)
    fs.closeSync(next)
  })

  describe('a close while a read is under way', () => {
    // The number of a closed file goes to the next file opened. A read that reaches the disk after the
    // close would read that file instead, so the close waits for the read.
    let release: () => void
    const holdReads = (): void => {
      const gate = new Promise<void>((resolve) => (release = resolve))
      observeStorageCalls((call) => (call === 'handle.read' ? gate : undefined))
    }
    const turn = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20))

    afterEach(() => observeStorageCalls(null))

    it('waits for the read, which still reads its own file', async () => {
      fs.writeFileSync(file('held'), '0123456789')
      const fd = fs.openSync(file('held'), fs.constants.O_RDONLY)
      const f = new FdFile(fd)
      holdReads()
      const buffer = Buffer.alloc(4)
      const reading = f.read(buffer, 0, 4, 3)
      const closing = f.close()
      await turn()
      expect(closed(fd)).toBe(false)
      release()
      expect(await reading).toEqual({ bytesRead: 4 })
      expect(buffer.toString()).toBe('3456')
      await closing
      expect(closed(fd)).toBe(true)
    })

    it('refuses a read that starts after the close', async () => {
      fs.writeFileSync(file('gone'), 'x')
      const f = open('gone')
      await f.close()
      await expect(f.read(Buffer.alloc(1), 0, 1, 0)).rejects.toMatchObject({ code: 'EBADF' })
      await expect(f.stat()).rejects.toMatchObject({ code: 'EBADF' })
      await expect(f.readFile()).rejects.toMatchObject({ code: 'EBADF' })
    })

    it('a stream abandoned in the middle of a read closes the file only after that read', async () => {
      fs.writeFileSync(file('abandoned-mid-read'), 'x'.repeat(10_000))
      const fd = fs.openSync(file('abandoned-mid-read'), fs.constants.O_RDONLY)
      const stream = new FdFile(fd).createReadStream({ highWaterMark: 1024 })
      holdReads()
      stream.resume()
      await turn()
      stream.destroy()
      await turn()
      expect(closed(fd)).toBe(false)
      release()
      await new Promise<void>((resolve) => stream.once('close', () => resolve()))
      expect(closed(fd)).toBe(true)
    })
  })
})
