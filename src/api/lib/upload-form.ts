/**
 * An upload request's multipart form, read as it arrives. `request.formData()`
 * holds the whole body in memory, and a chunk is then copied out of it: about
 * 220MB for one 50MB chunk. Here a chunk goes to its reader piece by piece.
 *
 * That needs the chunk's size before its bytes, so a chunk is streamed only when
 * the `chunkSize` field comes before it. Any other chunk, and the `file` part,
 * is held in memory as before. A streamed chunk ends only once the whole form
 * has parsed, so the fields after it are there too.
 */
import busboy from 'busboy'
import { Readable } from 'stream'
import { pipeline } from 'stream/promises'
import type { ReadableStream as NodeReadableStream } from 'stream/web'
import type { UploadChunkBytes } from '@shared/lib/utils/chunked-upload'

/** A form the upload routes cannot take as sent. */
export class UploadFormError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UploadFormError'
  }
}

export interface UploadForm {
  /** The text fields. Beside a streamed chunk: the ones that came before it, and all of them once it ends. */
  fields: FormData
  /** The `file` part, whole. */
  file: File | null
  /** The `chunk` part. */
  chunk: UploadChunkBytes | null
  /**
   * Reads the request to its end, past a chunk nobody read. Await it before
   * answering: a client still sending its body may never see the answer.
   */
  end(): Promise<void>
}

function declaredChunkSize(fields: FormData): number | null {
  const value = fields.get('chunkSize')
  return typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : null
}

/** Transfer encodings whose bytes are the content. A browser sends no other. */
const SENT_AS_IS = new Set(['7bit', '8bit', 'binary'])

/** Reads a part nobody takes through. The form's read reports a failure in it. */
function discardPart(part: Readable): void {
  part.on('error', () => undefined)
  part.resume()
}

/**
 * The part as a web stream, read as it is pulled. It ends only when `formRead`
 * does, and fails when it fails: until the form's last boundary the part's end
 * is not proven, and the fields after it are not there. A cancel reads the part
 * through instead of destroying it: busboy waits on a destroyed part forever,
 * and the rest of the request would never be read.
 */
function streamPart(part: Readable, formRead: Promise<void>): ReadableStream<Uint8Array> {
  // Kept until the first pull, which may never come; a pull rethrows it.
  part.on('error', () => undefined)
  const pieces = part.iterator({ destroyOnReturn: false })
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await pieces.next()
      if (!next.done) return controller.enqueue(next.value as Buffer)
      await formRead
      controller.close()
    },
    async cancel() {
      await pieces.return?.()
      part.resume()
    },
  }, { highWaterMark: 0 })
}

/** A file name as `formData()` reads it: a browser escapes these three in the part's header, and busboy leaves them. */
function sentFileName(name: string): string {
  return name.replace(/%0A/gi, '\n').replace(/%0D/gi, '\r').replace(/%22/g, '"')
}

/** The part's bytes once it ends. An error reaches the caller through the pipeline. */
function collectPart(part: Readable, done: (bytes: Blob) => void): void {
  const pieces: Buffer[] = []
  part.on('data', (bytes: Buffer) => pieces.push(bytes))
  part.once('end', () => done(new Blob(pieces as BlobPart[])))
  part.once('error', () => undefined)
}

/**
 * Resolves when the form has been read, or as soon as a chunk that can be
 * streamed begins: the request is then read on as that chunk is.
 */
export async function readUploadForm(request: Request): Promise<UploadForm> {
  if (!request.body) throw new TypeError('The upload request has no body')
  // As `formData()` reads them: file names in UTF-8, and whole.
  const parser = busboy({
    headers: { 'content-type': request.headers.get('content-type') ?? undefined },
    defParamCharset: 'utf8',
    preservePath: true,
  })
  const parsed = pipeline(Readable.fromWeb(request.body as NodeReadableStream), parser)
  const form: UploadForm = {
    fields: new FormData(),
    file: null,
    chunk: null,
    async end() {
      if (form.chunk && !form.chunk.stream.locked) await form.chunk.stream.cancel()
      await parsed.catch(() => undefined)
    },
  }
  let streamBegan!: () => void
  const streaming = new Promise<void>((resolve) => { streamBegan = resolve })
  // The first part of each name counts, as with `formData.get()`.
  const taken = new Set<string>()
  parser.on('field', (name, value) => form.fields.append(name, value))
  parser.on('file', (name, part, info) => {
    if ((name !== 'chunk' && name !== 'file') || taken.has(name)) return discardPart(part)
    taken.add(name)
    if (!SENT_AS_IS.has(info.encoding.toLowerCase())) {
      discardPart(part)
      parser.destroy(new UploadFormError(`The "${name}" part is sent in ${info.encoding}; send its bytes as they are`))
      return
    }
    const size = name === 'chunk' ? declaredChunkSize(form.fields) : null
    if (size !== null) {
      form.chunk = { size, stream: streamPart(part, parsed) }
      streamBegan()
      return
    }
    collectPart(part, (bytes) => {
      if (name === 'chunk') form.chunk = { size: bytes.size, stream: bytes.stream() as ReadableStream<Uint8Array> }
      else form.file = new File([bytes], sentFileName(info.filename ?? ''), { type: info.mimeType })
    })
  })
  await Promise.race([streaming, parsed])
  return form
}
