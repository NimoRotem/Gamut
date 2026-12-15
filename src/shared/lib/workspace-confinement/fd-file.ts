/**
 * A file opened by the native calls is a bare descriptor number. This gives
 * it the few methods of Node's `FileHandle` that workspace reads use, so the
 * code that reads a file does not care which way it was opened.
 *
 * It owns the descriptor: `close` closes it, once. A read stream made from it
 * takes that ownership over and closes the descriptor when it ends or is
 * destroyed; `close` after that does nothing, because by then the number may
 * belong to another file.
 *
 * For the same reason a close waits for the reads under way, as a
 * `FileHandle`'s does, and a read that starts after the close is refused
 * (`EBADF`) without touching the number: either would otherwise read whatever
 * file the operating system gave the number to next.
 */
import * as fs from 'fs'
import { Readable } from 'stream'
import { background } from '@shared/lib/background'
import { noteBytesRead, noteStorageCall } from './storage-observer'

/** What a workspace read needs of an open file. Node's `FileHandle` fits it as it is. */
export interface ReadableFile {
  stat(): Promise<fs.Stats>
  read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>
  readFile(): Promise<Buffer>
  createReadStream(options?: { start?: number; end?: number; highWaterMark?: number }): Readable
  close(): Promise<void>
}

/** How much more is read at a time from a file that turns out longer than its size said. */
const READ_CHUNK_BYTES = 64 * 1024
/** What Node's own file streams read at a time when their caller does not say. */
const STREAM_CHUNK_BYTES = 64 * 1024

export class FdFile implements ReadableFile {
  /** `close` has nothing left to do: it ran, or a stream took the descriptor over. */
  private released = false
  /** The descriptor is closed, or about to be. Nothing new may use its number. */
  private closing = false
  /** Calls on the descriptor that have not come back yet. */
  private inFlight = 0
  private whenIdle: Array<() => void> = []

  /**
   * `statAtOpen` is the look taken straight after the open, when the opener
   * took one: it saves `readFile` taking the same look again.
   */
  constructor(
    private readonly fd: number,
    private readonly statAtOpen?: fs.Stats,
  ) {}

  /**
   * `counted: false` is for the look at a file straight after it was opened:
   * the open brought the file's size and kind with it, so this is answered
   * without going to the storage again.
   */
  async stat(options?: { counted?: boolean }): Promise<fs.Stats> {
    if (options?.counted === false && this.statAtOpen) return this.statAtOpen
    return this.during('fstat', async () => {
      const held = options?.counted === false ? undefined : noteStorageCall('handle.stat')
      if (held) await held
      return this.fstat()
    })
  }

  read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }> {
    return this.during('read', async () => {
      const held = noteStorageCall('handle.read')
      if (held) await held
      const bytesRead = await this.readAt(buffer, offset, length, position)
      noteBytesRead(bytesRead)
      return { bytesRead }
    })
  }

  /**
   * The whole file. A directory is refused as Node's own `readFile` refuses
   * one (`EISDIR`); the kernels do not agree on what reading a directory's
   * descriptor does, and macOS answers it with nothing at all. Anything else
   * that is not a regular file (a named pipe, a device) is refused as `ENXIO`:
   * it has no contents to hand back, only a stream that may never end.
   *
   * One call to the observer, as Node's `readFile` is one call however many
   * reads it makes underneath; none when `counted` is false, for a file whose
   * open was already counted as the whole read.
   */
  readFile(options?: { counted?: boolean }): Promise<Buffer> {
    return this.during('read', () => this.readWhole(options))
  }

  private async readWhole(options?: { counted?: boolean }): Promise<Buffer> {
    const held = options?.counted === false ? undefined : noteStorageCall('handle.readFile')
    if (held) await held
    const stat = this.statAtOpen ?? (await this.fstat())
    if (stat.isDirectory()) throw Object.assign(new Error('EISDIR: illegal operation on a directory, read'), { code: 'EISDIR' })
    if (!stat.isFile()) throw Object.assign(new Error('ENXIO: not a regular file, read'), { code: 'ENXIO' })
    // The size is a first guess: a file being appended to is read to its end.
    let buffer = Buffer.allocUnsafe(stat.size > 0 ? stat.size : READ_CHUNK_BYTES)
    let filled = 0
    for (;;) {
      if (filled === buffer.length) {
        // Full. The file may end exactly here; one more read finds out before any room is made for more.
        const more = Buffer.allocUnsafe(READ_CHUNK_BYTES)
        const bytesRead = await this.readAt(more, 0, more.length, filled)
        if (bytesRead === 0) return buffer
        const grown = Buffer.allocUnsafe(Math.max(buffer.length * 2, filled + more.length))
        buffer.copy(grown, 0, 0, filled)
        more.copy(grown, filled, 0, bytesRead)
        buffer = grown
        filled += bytesRead
        continue
      }
      const bytesRead = await this.readAt(buffer, filled, buffer.length - filled, filled)
      if (bytesRead === 0) return buffer.subarray(0, filled)
      filled += bytesRead
    }
  }

  /**
   * A stream over the file, or over the bytes `start` to `end` inclusive.
   * Each chunk is one `read`, of `highWaterMark` bytes or what is left. The
   * stream owns the descriptor from here: it closes it when it ends, fails or
   * is destroyed.
   */
  createReadStream(options?: { start?: number; end?: number; highWaterMark?: number }): Readable {
    this.released = true
    const chunkBytes = options?.highWaterMark ?? STREAM_CHUNK_BYTES
    const end = options?.end ?? Number.POSITIVE_INFINITY
    let position = options?.start ?? 0
    let closed = false
    const closeOnce = (callback: (error?: Error | null) => void, error?: Error | null): void => {
      if (closed) return callback(error)
      closed = true
      // A stream destroyed in the middle of a read: the read comes back first, then the file is closed.
      this.closeWhenIdle((closeError) => callback(error ?? closeError))
    }
    const stream: Readable = new Readable({
      highWaterMark: chunkBytes,
      read: () => {
        const wanted = Math.min(chunkBytes, end - position + 1)
        if (wanted <= 0) return void stream.push(null)
        const chunk = Buffer.allocUnsafe(wanted)
        // A stream's `read` cannot be awaited: the read is handed over as background work, and a failure
        // ends the stream with that failure instead of escaping.
        background(
          this.read(chunk, 0, wanted, position).then(
            ({ bytesRead }) => {
              position += bytesRead
              stream.push(bytesRead === 0 ? null : chunk.subarray(0, bytesRead))
            },
            (error: Error) => void stream.destroy(error),
          ),
          { name: 'workspace-confinement.stream-read' },
        )
      },
      destroy: (error, callback) => closeOnce(callback, error),
    })
    return stream
  }

  close(): Promise<void> {
    if (this.released) return Promise.resolve()
    this.released = true
    return new Promise((resolve, reject) => this.closeWhenIdle((error) => (error ? reject(error) : resolve())))
  }

  /** Close the descriptor once every call on it has come back. From here on, no new call is made on it. */
  private closeWhenIdle(done: (error: Error | null) => void): void {
    this.closing = true
    const close = (): void => fs.close(this.fd, done)
    if (this.inFlight === 0) close()
    else this.whenIdle.push(close)
  }

  /**
   * Run one of this file's operations, counted so that a close waits for it. Refused once the file is
   * closing. The whole operation is counted, not each call in it: between two of its calls the
   * descriptor must still be this file's.
   */
  private async during<T>(syscall: string, operation: () => Promise<T>): Promise<T> {
    if (this.closing) throw Object.assign(new Error(`EBADF: file closed, ${syscall}`), { code: 'EBADF', syscall })
    this.inFlight++
    try {
      return await operation()
    } finally {
      if (--this.inFlight === 0) for (const waiting of this.whenIdle.splice(0)) waiting()
    }
  }

  private fstat(): Promise<fs.Stats> {
    return new Promise((resolve, reject) => fs.fstat(this.fd, (error, stat) => (error ? reject(error) : resolve(stat))))
  }

  private readAt(buffer: Buffer, offset: number, length: number, position: number): Promise<number> {
    return new Promise((resolve, reject) =>
      fs.read(this.fd, buffer, offset, length, position, (error, bytesRead) => (error ? reject(error) : resolve(bytesRead))),
    )
  }
}
