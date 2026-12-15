import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { IMessageConnector } from './imessage-connector'

vi.mock('ws', () => ({ default: class {} }))
vi.mock('@shared/lib/error-reporting', () => ({ captureException: vi.fn() }))

/** A public address that resolves to itself (TEST-NET-3), so no DNS is needed. */
const PUBLIC_GATEWAY = 'https://203.0.113.10'
/**
 * Stands in for Linq's media CDN (TEST-NET-2). The gateway passes Linq's part URL
 * through unchanged, e.g. `https://cdn.linqapp.com/<id>/photo.jpg`, so real
 * attachments are never on the gateway's origin.
 */
const MEDIA_CDN = 'https://198.51.100.7'

function connector(gatewayUrl: string) {
  return new IMessageConnector({ gatewayUrl, phoneNumber: '+15551234567', token: 'phone-token' })
}

/** The connector's attachment download, as prepareInput calls it. */
function download(gatewayUrl: string, url: string): Promise<Response> {
  return (connector(gatewayUrl) as unknown as { fetchAttachment(url: string): Promise<Response> }).fetchAttachment(url)
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('iMessage attachment download', () => {
  describe('on a multi-user deployment', () => {
    it.each([
      ['the metadata service', 'http://169.254.169.254', 'http://169.254.169.254/latest/meta-data/'],
      ['loopback', 'http://127.0.0.1:8080', 'http://127.0.0.1:8080/admin'],
      ['IPv6 loopback', 'http://[::1]:8080', 'http://[::1]:8080/admin'],
      ['a decimal-encoded metadata address', 'http://2852039166', 'http://2852039166/latest/meta-data/'],
      ['a hex-encoded metadata address', 'http://0xa9fea9fe', 'http://0xa9fea9fe/latest/meta-data/'],
      ['an IPv4-mapped IPv6 metadata address', 'http://[::ffff:169.254.169.254]', 'http://[::ffff:169.254.169.254]/latest/'],
      ['a private LAN address', 'http://192.168.1.20:3000', 'http://192.168.1.20:3000/media/1'],
      ['localhost by name', 'http://localhost:3000', 'http://localhost:3000/media/1'],
    ])('refuses %s, even as the configured gateway', async (_label, gatewayUrl, url) => {
      vi.stubEnv('AUTH_MODE', 'true')
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
      await expect(download(gatewayUrl, url)).rejects.toThrow(/private or loopback/)
      expect(fetchSpy).not.toHaveBeenCalled()
    })

    it('refuses a redirect from the gateway to a private address', async () => {
      vi.stubEnv('AUTH_MODE', 'true')
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } }),
      )
      await expect(download(PUBLIC_GATEWAY, `${PUBLIC_GATEWAY}/media/1`)).rejects.toThrow(/private or loopback/)
      expect(fetchSpy).toHaveBeenCalledTimes(1)
    })

    it('downloads from the configured gateway, through a pinned connection with no redirect following of its own', async () => {
      vi.stubEnv('AUTH_MODE', 'true')
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('jpeg bytes'))
      const response = await download(`${PUBLIC_GATEWAY}/`, `${PUBLIC_GATEWAY}/media/1.jpg`)
      expect(await response.text()).toBe('jpeg bytes')
      expect(fetchSpy).toHaveBeenCalledWith(`${PUBLIC_GATEWAY}/media/1.jpg`, expect.objectContaining({ redirect: 'manual', dispatcher: expect.anything() }))
    })
  })

  describe('on any deployment', () => {
    it.each([
      ['a multi-user deployment', 'true'],
      ['the desktop app', ''],
    ])('downloads a Linq CDN attachment on %s, through a pinned connection', async (_label, authMode) => {
      vi.stubEnv('AUTH_MODE', authMode)
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('cdn bytes'))
      const response = await download('https://imsgw.com', `${MEDIA_CDN}/a1b2c3/photo.jpg`)
      expect(await response.text()).toBe('cdn bytes')
      expect(fetchSpy).toHaveBeenCalledWith(`${MEDIA_CDN}/a1b2c3/photo.jpg`, expect.objectContaining({ redirect: 'manual', dispatcher: expect.anything() }))
    })

    it.each([
      ['a non-http scheme', 'file:///etc/passwd'],
      ['a data URL', 'data:image/png;base64,AAAA'],
      ['a malformed URL', 'not a url'],
    ])('refuses %s', async (_label, url) => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
      await expect(download(PUBLIC_GATEWAY, url)).rejects.toThrow(/not an http\(s\) URL/)
      expect(fetchSpy).not.toHaveBeenCalled()
    })
  })

  describe('on the desktop app or a single-user server', () => {
    let server: http.Server | undefined
    afterEach(async () => {
      await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)))
      server = undefined
    })

    it('downloads from a gateway the owner runs on this machine', async () => {
      vi.stubEnv('AUTH_MODE', '')
      server = http.createServer((req, res) => {
        if (req.url === '/media/1.jpg') return res.writeHead(200).end('local bytes')
        res.writeHead(302, { location: '/media/1.jpg' }).end()
      })
      await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
      const gateway = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      const response = await download(gateway, `${gateway}/media/old`)
      expect(response.status).toBe(200)
      expect(await response.text()).toBe('local bytes')
    })

    it.each([
      ['the metadata service', 'http://169.254.169.254/latest/meta-data/'],
      ['loopback', 'http://127.0.0.1:9/admin'],
      ['another LAN host', 'http://192.168.1.99/'],
    ])('refuses %s when it is not the configured gateway', async (_label, url) => {
      vi.stubEnv('AUTH_MODE', '')
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
      await expect(download('http://192.168.1.20:3000', url)).rejects.toThrow(/private or loopback/)
      expect(fetchSpy).not.toHaveBeenCalled()
    })
  })
})
