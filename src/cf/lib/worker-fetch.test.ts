import { describe, expect, it } from 'vitest'
import { APP_VERSION } from '@shared/lib/config/version'
import { workerFetch } from './worker-fetch'

const url = 'https://example.com/api'
const echoHeaders = workerFetch(async (input, init) => new Response(null, { headers: new Request(input, init).headers }))

describe('workerFetch', () => {
  it('supplies a default for a URL without headers', async () => {
    const response = await echoHeaders(url)
    expect(response.headers.get('user-agent')).toBe(`Gamut/${APP_VERSION}`)
  })

  it('keeps Request headers without mutating the request', async () => {
    const request = new Request(url, { headers: { 'X-Test': 'original' } })
    const response = await echoHeaders(request)
    expect(response.headers.get('user-agent')).toBe(`Gamut/${APP_VERSION}`)
    expect(response.headers.get('x-test')).toBe('original')
    expect(request.headers.has('user-agent')).toBe(false)
  })

  it('respects a caller-provided user agent and fetch header replacement', async () => {
    const request = new Request(url, { headers: { 'User-Agent': 'Client/1', 'X-Test': 'original' } })
    expect((await echoHeaders(request)).headers.get('user-agent')).toBe('Client/1')
    const response = await echoHeaders(request, { headers: { 'user-agent': 'Client/2' } })
    expect(response.headers.get('user-agent')).toBe('Client/2')
    expect(response.headers.has('x-test')).toBe(false)
  })

  it('adds the default on requests that reject redirects', async () => {
    const fetch = workerFetch(async (input, init) => {
      const request = new Request(input, init)
      expect(request.redirect).toBe('manual')
      expect(request.headers.get('user-agent')).toBe(`Gamut/${APP_VERSION}`)
      return Response.redirect('https://example.com/next')
    })
    await expect(fetch(url, { redirect: 'error' })).rejects.toThrow('the response redirected')
  })
})
