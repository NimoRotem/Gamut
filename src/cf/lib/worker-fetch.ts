import { APP_VERSION } from '@shared/lib/config/version'

export function workerFetch(fetch: typeof globalThis.fetch): typeof globalThis.fetch {
  return async (input, init) => {
    const request = input instanceof Request ? input : undefined
    // Workers omit User-Agent by default. Some APIs, including GitHub, require it.
    const headers = new Headers(init?.headers ?? request?.headers)
    if (!headers.has('user-agent')) headers.set('User-Agent', `Gamut/${APP_VERSION}`)

    // Workers reject redirect: 'error', so check the redirect manually.
    const redirect = init?.redirect ?? request?.redirect
    if (redirect !== 'error') return fetch(input, { ...init, headers })
    const response = await fetch(input, { ...init, headers, redirect: 'manual' })
    if (response.status >= 300 && response.status < 400 && response.headers.has('location')) {
      await response.body?.cancel()
      throw new TypeError('fetch failed: the response redirected, and the request asked for redirect: "error"')
    }
    return response
  }
}
