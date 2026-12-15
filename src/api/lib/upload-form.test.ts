import { describe, expect, it } from 'vitest'
import { UploadFormError, readUploadForm } from './upload-form'

const BOUNDARY = 'upload-form-test'
const field = (name: string, value: string) => `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
const filePart = (name: string, filename: string, bytes: string) =>
  `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n${bytes}\r\n`
const END = `--${BOUNDARY}--\r\n`

/** A request whose body arrives one piece at a time, each when `send` lets it. */
function arrivingRequest(pieces: string[]) {
  const gates = pieces.map(() => {
    let open!: () => void
    const opened = new Promise<void>((resolve) => { open = resolve })
    return { open, opened }
  })
  let next = 0
  let ended = false
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const index = next++
      await gates[index].opened
      controller.enqueue(new TextEncoder().encode(pieces[index]))
      if (index === pieces.length - 1) {
        ended = true
        controller.close()
      }
    },
  })
  const request = new Request('http://localhost/upload', {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
    body,
    duplex: 'half',
  } as RequestInit)
  return { request, send: (index: number) => gates[index].open(), ended: () => ended }
}

function wholeRequest(body: string): Request {
  const arriving = arrivingRequest([body])
  arriving.send(0)
  return arriving.request
}

const text = (stream: ReadableStream<Uint8Array>) => new Response(stream).text()

/** A request that sends `head`, then soon after breaks off as a client that went away does. */
function breakingRequest(head: string): Request {
  let sent = false
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (sent) {
        // Late enough for the parser to have begun the last part.
        await new Promise((resolve) => setTimeout(resolve, 20))
        return controller.error(new Error('client went away'))
      }
      sent = true
      controller.enqueue(new TextEncoder().encode(head))
    },
  })
  return new Request('http://localhost/upload', {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
    body,
    duplex: 'half',
  } as RequestInit)
}

describe('readUploadForm', () => {
  it('hands on a chunk whose size came first while the request is still arriving', async () => {
    const head = field('uploadId', 'upload-1') + field('chunkSize', '23') + field('mode', 'full')
    const arriving = arrivingRequest([head + filePart('chunk', 'blob', 'first half, ').slice(0, -2), 'second half\r\n' + END])
    arriving.send(0)

    const form = await readUploadForm(arriving.request)

    expect(arriving.ended()).toBe(false)
    expect(form.chunk?.size).toBe(23)
    expect(form.fields.get('uploadId')).toBe('upload-1')
    expect(form.fields.get('mode')).toBe('full')
    const reader = form.chunk!.stream.getReader()
    const decoder = new TextDecoder()
    let read = decoder.decode((await reader.read()).value)
    expect('first half, '.startsWith(read) && read.length > 0).toBe(true)
    arriving.send(1)
    for (let next = await reader.read(); !next.done; next = await reader.read()) read += decoder.decode(next.value)
    expect(read).toBe('first half, second half')
    await form.end()
    expect(arriving.ended()).toBe(true)
  })

  it('holds a chunk in memory when its size does not come first, with every field', async () => {
    const form = await readUploadForm(wholeRequest(filePart('chunk', 'blob', 'a whole chunk') + field('uploadId', 'upload-1') + field('chunkIndex', '0') + END))

    expect(form.chunk?.size).toBe(13)
    expect(await text(form.chunk!.stream)).toBe('a whole chunk')
    expect(form.fields.get('uploadId')).toBe('upload-1')
    expect(form.fields.get('chunkIndex')).toBe('0')
    expect(form.file).toBeNull()
    await form.end()
  })

  it('gives the file part whole, under the name it was sent with', async () => {
    const form = await readUploadForm(wholeRequest(filePart('file', 'reports/Übersicht 2026.pdf', 'the report') + field('relativePath', 'reports/a.pdf') + END))

    expect(form.chunk).toBeNull()
    expect(form.file?.name).toBe('reports/Übersicht 2026.pdf')
    expect(form.file?.type).toBe('application/octet-stream')
    expect(await form.file?.text()).toBe('the report')
    expect(form.fields.get('relativePath')).toBe('reports/a.pdf')
  })

  it('reads the same form `formData()` would, built by the same client', async () => {
    const sent = new FormData()
    sent.append('file', new File(['hello'], 'My "final" report.txt', { type: 'text/plain' }))
    sent.append('relativePath', 'myfolder/sub/test.txt')

    const form = await readUploadForm(new Request('http://localhost/upload', { method: 'POST', body: sent }))

    expect(form.file?.name).toBe('My "final" report.txt')
    expect(form.file?.type).toBe('text/plain')
    expect(await form.file?.text()).toBe('hello')
    expect([...form.fields.entries()]).toEqual([['relativePath', 'myfolder/sub/test.txt']])
  })

  it('reads the request to its end past a chunk nobody read', async () => {
    const arriving = arrivingRequest([field('chunkSize', '9') + filePart('chunk', 'blob', 'not taken').slice(0, -2), '\r\n' + END])
    arriving.send(0)
    const form = await readUploadForm(arriving.request)
    arriving.send(1)

    await form.end()

    expect(arriving.ended()).toBe(true)
  })

  it('reads on to the end after a reader gave its chunk up half way', async () => {
    const arriving = arrivingRequest([field('chunkSize', '23') + filePart('chunk', 'blob', 'first half, ').slice(0, -2), 'second half\r\n' + END])
    arriving.send(0)
    const form = await readUploadForm(arriving.request)
    const reader = form.chunk!.stream.getReader()
    await reader.read()

    await reader.cancel(new Error('disk full'))
    arriving.send(1)
    await form.end()

    expect(arriving.ended()).toBe(true)
  })

  it('fails the chunk when the request breaks off inside it', async () => {
    let breakOff!: () => void
    const broken = new Promise<void>((resolve) => { breakOff = resolve })
    let sent = false
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (!sent) {
          sent = true
          return controller.enqueue(new TextEncoder().encode(field('chunkSize', '23') + filePart('chunk', 'blob', 'first half, ').slice(0, -2)))
        }
        await broken
        controller.error(new Error('client went away'))
      },
    })
    const form = await readUploadForm(new Request('http://localhost/upload', {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
      body,
      duplex: 'half',
    } as RequestInit))
    const reader = form.chunk!.stream.getReader()
    await reader.read()

    breakOff()

    await expect(reader.read()).rejects.toThrow('client went away')
    await expect(form.end()).resolves.toBeUndefined()
  })

  it.each([
    ['a part under another name', filePart('other', 'x.bin', 'skipped, then cut ')],
    ['a second part under a name already taken', filePart('file', 'first.txt', 'one') + filePart('file', 'second.txt', 'two, then cut ')],
  ])('fails the form, and only the form, when the request breaks off inside %s', async (_name, sent) => {
    const form = readUploadForm(breakingRequest(sent.slice(0, -2)))

    await expect(form).rejects.toThrow('client went away')
  })

  it('fails a chunk that was read through when the form after it does not close', async () => {
    const form = await readUploadForm(wholeRequest(field('chunkSize', '5') + filePart('chunk', 'blob', 'bytes') + `--${BOUNDARY}`))

    await expect(text(form.chunk!.stream)).rejects.toThrow('Unexpected end of form')
    await form.end()
  })

  it('ends a streamed chunk only once the fields after it are read', async () => {
    const form = await readUploadForm(wholeRequest(field('chunkSize', '5') + filePart('chunk', 'blob', 'bytes') + field('relativePath', 'photos/a.txt') + END))

    expect(await text(form.chunk!.stream)).toBe('bytes')
    expect(form.fields.get('relativePath')).toBe('photos/a.txt')
  })

  it('refuses a part sent in base64 instead of keeping it encoded', async () => {
    const encoded = `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\nContent-Transfer-Encoding: base64\r\n\r\naGVsbG8=\r\n`

    await expect(readUploadForm(wholeRequest(encoded + END))).rejects.toBeInstanceOf(UploadFormError)
  })

  it('fails on a form that ends before its last boundary', async () => {
    await expect(readUploadForm(wholeRequest(filePart('file', 'a.txt', 'cut off').slice(0, -2)))).rejects.toThrow('Unexpected end of form')
  })

  it('takes the first part of a name, as `formData.get()` does', async () => {
    const form = await readUploadForm(wholeRequest(filePart('file', 'first.txt', 'one') + filePart('file', 'second.txt', 'two') + filePart('other', 'x.bin', 'skipped') + END))

    expect(form.file?.name).toBe('first.txt')
    expect(await form.file?.text()).toBe('one')
  })
})
