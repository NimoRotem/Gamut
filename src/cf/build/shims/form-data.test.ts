import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import FormData from './form-data'

let server: Server | null = null

afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())))

/** A server that answers with what it received: the Content-Type and the body. */
async function echoServer(): Promise<string> {
  server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => res.end(JSON.stringify({ type: req.headers['content-type'], body: Buffer.concat(chunks).toString('latin1') })))
  })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}/upload`
}

describe('form-data shim', () => {
  it('sends a Buffer as a named file part, as the Slack client appends it', async () => {
    const form = new FormData()
    form.append('channel_id', 'C123')
    form.append('file', Buffer.from('%PDF-1.7 quarterly report'), { filename: 'report.pdf' })

    const headers = { ...form.getHeaders() }
    const { type, body } = await (await fetch(await echoServer(), { method: 'POST', body: form, headers })).json()

    expect(type).toMatch(/^multipart\/form-data; boundary=/)
    expect(body).toContain('name="channel_id"\r\n\r\nC123')
    expect(body).toContain('name="file"; filename="report.pdf"\r\nContent-Type: application/pdf')
    expect(body).toContain('%PDF-1.7 quarterly report')
  })

  it('takes the filename as a string too', () => {
    const form = new FormData()
    form.append('file', new Uint8Array([1, 2, 3]), 'data.bin')

    expect((form.get('file') as File).name).toBe('data.bin')
    expect((form.get('file') as File).size).toBe(3)
  })
})
