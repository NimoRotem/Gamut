/**
 * `@better-auth/cimd/node`, the transport that fetches a Client ID Metadata
 * Document, over the Workers runtime. Bundled in place of the package's
 * module (wrangler `alias`): that one pins the connection to the address it
 * checked by passing its own `lookup` to `node:https`, and Workers'
 * `node:https` throws `ERR_OPTION_NOT_IMPLEMENTED` for that option, so every
 * client that names itself by URL (Claude Code) was refused before the
 * consent page. It exports the one name the module does.
 *
 * What protects the fetch, and where it differs from the module it replaces:
 *
 * - https only, GET or HEAD only, no credentials in the URL, and a host that
 *   is not public by its own spelling (an IP literal in a special-use range,
 *   `localhost`, a cloud-metadata name) is refused here, before any request.
 * - A name that resolves to a private, loopback, link-local or Cloudflare
 *   internal address is refused by Cloudflare where the Worker's `fetch`
 *   connects, so there is no window between a check and the connection for
 *   DNS rebinding to use:
 *   https://developers.cloudflare.com/workers/runtime-apis/fetch/#outbound-fetch-ip-protections
 *   It arrives as an error status (403, 409 or 530), which the CIMD plugin
 *   refuses like any answer but 200. Local `workerd` does not do this; only
 *   a deployed Worker does. The Node module refuses a name when any of its
 *   addresses is not public; Cloudflare judges the address it connects to.
 * - A redirect is never followed: the response is handed back, and the plugin
 *   refuses it.
 * - It says `Gamut` with no version, where the Worker's `fetch` would name
 *   the release to a host anyone can choose.
 *
 * Not the same as on Node: a Worker's `fetch` to a name on the deployment's
 * own zone goes to that zone's origin, not through Cloudflare's front door,
 * unless the Worker has the `global_fetch_strictly_public` compatibility
 * flag. Rules that Cloudflare applies in front of that origin (Access, WAF)
 * do not apply to this request.
 *
 * The plugin around it adds the timeout, the body limit and the fetch budgets.
 * Like every shim here it imports nothing of the app: wrangler would bundle a
 * second copy of that module beside the one the app runs.
 */
import type { ClientMetadataResourceFetch } from '@better-auth/oauth-provider'
import { isPublicRoutableHost } from '@better-auth/core/utils/host'

/** Sent when the caller names none: the Worker's `fetch` would otherwise add `Gamut/<version>`. */
const USER_AGENT = 'Gamut'

export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (input, init) => {
  const request = new Request(input, init)
  // eslint-disable-next-line local-rules/no-unhandled-throwing-builtins -- a Request's URL always parses
  const url = new URL(request.url)
  if (url.protocol !== 'https:') throw new TypeError('CIMD Workers transport requires an HTTPS URL')
  if (request.method !== 'GET' && request.method !== 'HEAD') throw new TypeError('CIMD Workers transport supports only GET and HEAD')
  if (url.username || url.password) throw new TypeError('metadata URL must not contain credentials')
  if (!isPublicRoutableHost(url.hostname)) throw new TypeError('metadata hostname must be a public host')
  const headers = new Headers(request.headers)
  if (!headers.has('user-agent')) headers.set('User-Agent', USER_AGENT)
  return fetch(url, { method: request.method, headers, redirect: 'manual', signal: init?.signal ?? request.signal })
}
