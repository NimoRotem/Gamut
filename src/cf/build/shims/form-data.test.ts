import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import axios from 'axios'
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
  it('posts a Buffer as a multipart file part, as the Slack client sends an upload through axios on a Worker', async () => {
    const form = new FormData()
    form.append('channel_id', 'C123')
    form.append('file', Buffer.from('%PDF-1.7 quarterly report'), { filename: 'report.pdf' })

    // The Slack client copies getHeaders() into the request; on a Worker axios sends it with fetch.
    const { data } = await axios.post(await echoServer(), form, { adapter: 'fetch', headers: form.getHeaders() })

    expect(data.type).toBe(`multipart/form-data; boundary=${form.boundary}`)
    expect(data.body.startsWith(`--${form.boundary}\r\n`)).toBe(true)
    expect(data.body).toContain('name="channel_id"\r\n\r\nC123\r\n')
    expect(data.body).toContain('name="file"; filename="report.pdf"')
    expect(data.body).toContain('\r\n\r\n%PDF-1.7 quarterly report\r\n')
  })

  it('takes the filename as a string too', () => {
    const form = new FormData()
    form.append('file', new Uint8Array([1, 2, 3]), 'data.bin')

    expect((form.get('file') as File).name).toBe('data.bin')
    expect((form.get('file') as File).size).toBe(3)
  })
})
