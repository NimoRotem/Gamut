import { BaseAccountProvider } from './base-account-provider'
import type {
  AccountProviderSettings,
  InitiateConnectionResult,
  ProviderConnection,
  ProviderConnectionListItem,
  ProviderCredentials,
} from './base-account-provider'
import { resolveDisplayName } from './display-name-helpers'
import { getProviderSlug, getToolkitSlugFromProviderSlug } from './service-catalog'
import {
  getOrCreateAuthConfig,
  initiateConnection as composioInitiateConnection,
  getConnection as composioGetConnection,
  deleteConnection as composioDeleteConnection,
  listConnections as composioListConnections,
  getConnectionToken,
  driveDownloadLink,
  proxyExecute,
  composioAuthFrom,
  resolveComposioAuth,
  isPlatformComposioActive,
  ComposioApiError,
  ComposioRedactedTokenError,
} from '@shared/lib/composio/client'
import type { ComposioAuth, ProxyExecuteParams } from '@shared/lib/composio/client'
import {
  buildProxyParameters,
  envelopeToResponse,
  PROXY_SKIP_REQUEST_HEADERS,
  PROXY_SKIP_RESPONSE_HEADERS,
} from '@shared/lib/proxy/composio-envelope'
import { translateProxyBody } from '@shared/lib/proxy/body-translation'

type ConnectionMode =
  | { kind: 'token'; accessToken: string; cacheExpiresAt: number }
  | { kind: 'use-proxy'; userId?: string; cacheExpiresAt: number }

const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000

interface ComposioCredentials extends ProviderCredentials {
  readonly provider: 'composio'
  readonly auth: ComposioAuth
}

/** The Composio auth in `credentials` when this provider made them; undefined (read at the call) otherwise. */
function composioAuthOf(credentials?: ProviderCredentials): ComposioAuth | undefined {
  return credentials?.provider === 'composio' ? (credentials as ComposioCredentials).auth : undefined
}

/** A Google Drive resumable upload session link, which carries its own authorization. */
function isDriveUploadSession(toolkitSlug: string, method: string, targetUrl: string): boolean {
  const url = URL.parse(targetUrl)
  return toolkitSlug === 'googledrive' && method === 'PUT' && url?.protocol === 'https:' && url.hostname === 'www.googleapis.com'
    && url.pathname.startsWith('/upload/drive/') && !!url.searchParams.get('upload_id')
}

/** The file id of a Google Drive file download (`files/<id>?alt=media`), else null. */
function driveDownloadFileId(toolkitSlug: string, method: string, targetUrl: string): string | null {
  const url = URL.parse(targetUrl)
  const id = url?.pathname.match(/^\/drive\/v3\/files\/([^/]+)$/)?.[1]
  return toolkitSlug === 'googledrive' && method === 'GET' && url?.protocol === 'https:' && url.hostname === 'www.googleapis.com'
    && url.searchParams.get('alt') === 'media' && id ? id : null
}

/** Whether decoding left a text reply's bytes alone: none replaced (U+FFFD), and as many as Drive sent. Remove with driveExactDownload. */
function decodedExactly(data: unknown, headers: Headers): boolean {
  return typeof data === 'string' && !data.includes('\uFFFD') && String(Buffer.byteLength(data)) === headers.get('Content-Length')
}

const driveDownloadUnavailable = () => new Response(
  JSON.stringify({ error: 'Google Drive download unavailable, retry later' }),
  { status: 503, headers: { 'Content-Type': 'application/json' } },
)

/** Composio's proxy-execute decodes text and JSON downloads; its Drive tool links to the exact bytes. Remove once proxy-execute returns raw bytes. */
async function driveExactDownload(
  connectionId: string,
  fileId: string,
  userId: string | undefined,
  range: string | null,
  contentType: string | null,
  auth: ComposioAuth,
): Promise<Response | null> {
  try {
    const link = await driveDownloadLink(connectionId, fileId, userId, auth)
    if (!link) return null
    const file = await fetch(link, range ? { headers: { Range: range } } : {})
    if (!file.ok) {
      await file.body?.cancel()
      return driveDownloadUnavailable()
    }
    const headers = new Headers()
    if (contentType) headers.set('Content-Type', contentType)
    const contentRange = file.headers.get('Content-Range')
    if (contentRange) headers.set('Content-Range', contentRange)
    return new Response(file.body, { status: file.status, headers })
  } catch (error) {
    if (error instanceof ComposioApiError && error.statusCode < 500 && error.statusCode !== 408 && error.statusCode !== 429) return null
    return driveDownloadUnavailable()
  }
}

export class ComposioAccountProvider extends BaseAccountProvider {
  readonly name = 'composio' as const

  private connectionModeCache = new Map<string, ConnectionMode>()
  /** Token reads in flight, shared by the calls that miss the cache together. */
  private pendingModes = new Map<string, Promise<ConnectionMode>>()

  credentialsFrom(settings: AccountProviderSettings): ProviderCredentials {
    const credentials: ComposioCredentials = { provider: 'composio', auth: composioAuthFrom(settings) }
    return credentials
  }

  // The platform proxy scopes the listing to the acting member; a local API key
  // lists by the one configured user id.
  override async listsPerMember(): Promise<boolean> {
    return isPlatformComposioActive()
  }

  async listConnections(userId?: string): Promise<ProviderConnectionListItem[]> {
    const connections = await composioListConnections(undefined, userId)
    return connections
      .filter((c) => c.toolkitSlug)
      .map((c) => ({
        id: c.id,
        status: c.status,
        toolkitSlug: getToolkitSlugFromProviderSlug(c.toolkitSlug!, 'composio') ?? c.toolkitSlug!,
        createdAt: c.createdAt,
        displayName: c.displayName,
      }))
  }

  async initiateConnection(
    toolkitSlug: string,
    callbackUrl: string,
    userId?: string,
  ): Promise<InitiateConnectionResult> {
    // One credential for the auth-config lookup and the link.
    const auth = await resolveComposioAuth()
    const authConfig = await getOrCreateAuthConfig(getProviderSlug(toolkitSlug, 'composio'), auth)
    return composioInitiateConnection(authConfig.id, callbackUrl, userId, auth)
  }

  async getConnection(connectionId: string, _toolkitSlug?: string, credentials?: ProviderCredentials): Promise<ProviderConnection> {
    return composioGetConnection(connectionId, composioAuthOf(credentials))
  }

  async deleteConnection(connectionId: string, _toolkitSlug?: string, options?: { revokeRequired?: boolean }): Promise<void> {
    return composioDeleteConnection(connectionId, options)
  }

  async makeApiCall(params: {
    providerConnectionId: string
    toolkitSlug: string
    targetUrl: string
    method: string
    headers: Headers
    body: ArrayBuffer | null
    credentials?: ProviderCredentials
  }): Promise<Response> {
    // The call's credentials, else one read shared by the token lookup and the
    // forward, made only when one of them goes to Composio (a cached token
    // goes straight to the upstream).
    const given = composioAuthOf(params.credentials)
    let resolving: Promise<ComposioAuth> | undefined
    const auth = () => given ? Promise.resolve(given) : (resolving ??= resolveComposioAuth())
    const mode = await this.resolveConnectionMode(params.providerConnectionId, auth)

    if (mode.kind === 'token') {
      return this.directForward(mode.accessToken, params)
    }
    // The link authorizes its own upload, so its bytes skip the proxy and its body limit.
    if (isDriveUploadSession(params.toolkitSlug, params.method, params.targetUrl)) {
      return this.directForward(null, params)
    }

    return this.proxyForward(params, auth, mode.userId)
  }

  async getAccountDisplayName(
    connectionId: string,
    toolkitSlug: string,
    fallbackName: string,
  ): Promise<string> {
    return resolveDisplayName(
      (p) => this.makeApiCall(p),
      connectionId,
      toolkitSlug,
      fallbackName,
    )
  }

  private async resolveConnectionMode(
    connectionId: string,
    auth: () => Promise<ComposioAuth>,
  ): Promise<ConnectionMode> {
    const cached = this.connectionModeCache.get(connectionId)
    if (cached && cached.cacheExpiresAt > Date.now()) {
      return cached
    }

    let pending = this.pendingModes.get(connectionId)
    if (!pending) {
      pending = this.readConnectionMode(connectionId, auth).finally(() => this.pendingModes.delete(connectionId))
      this.pendingModes.set(connectionId, pending)
    }
    return pending
  }

  private async readConnectionMode(
    connectionId: string,
    auth: () => Promise<ComposioAuth>,
  ): Promise<ConnectionMode> {
    try {
      const { accessToken, expiresAt } = await getConnectionToken(connectionId, await auth())

      let ttl = DEFAULT_CACHE_TTL_MS
      if (expiresAt) {
        const tokenExpiresMs = new Date(expiresAt).getTime() - Date.now()
        ttl = Math.min(tokenExpiresMs - 60_000, DEFAULT_CACHE_TTL_MS)
      }
      ttl = Math.max(ttl, 30_000)

      const mode: ConnectionMode = {
        kind: 'token',
        accessToken,
        cacheExpiresAt: Date.now() + ttl,
      }
      this.connectionModeCache.set(connectionId, mode)
      return mode
    } catch (err) {
      if (err instanceof ComposioRedactedTokenError) {
        const mode: ConnectionMode = {
          kind: 'use-proxy',
          userId: err.userId,
          cacheExpiresAt: Date.now() + DEFAULT_CACHE_TTL_MS,
        }
        this.connectionModeCache.set(connectionId, mode)
        return mode
      }
      throw err
    }
  }

  /** Without a token the target authorizes itself: cookies stay behind and a redirect is returned, never followed. */
  private async directForward(
    accessToken: string | null,
    params: {
      targetUrl: string
      method: string
      headers: Headers
      body: ArrayBuffer | null
    },
  ): Promise<Response> {
    const forwardHeaders = new Headers()
    params.headers.forEach((value, key) => {
      if (!PROXY_SKIP_REQUEST_HEADERS.has(key.toLowerCase()) && (accessToken || key.toLowerCase() !== 'cookie')) {
        forwardHeaders.set(key, value)
      }
    })
    if (accessToken) forwardHeaders.set('Authorization', `Bearer ${accessToken}`)

    const init: RequestInit = { method: params.method, headers: forwardHeaders, redirect: accessToken ? 'follow' : 'manual' }
    if (params.method !== 'GET' && params.method !== 'HEAD' && params.body) {
      init.body = params.body
    }

    const response = await fetch(params.targetUrl, init)

    const responseHeaders = new Headers()
    response.headers.forEach((value, key) => {
      if (!PROXY_SKIP_RESPONSE_HEADERS.has(key.toLowerCase())) {
        responseHeaders.set(key, value)
      }
    })

    return new Response(response.body, {
      status: response.status,
      headers: responseHeaders,
    })
  }

  private async proxyForward(params: {
    providerConnectionId: string
    toolkitSlug: string
    targetUrl: string
    method: string
    headers: Headers
    body: ArrayBuffer | null
  }, auth: () => Promise<ComposioAuth>, userId?: string): Promise<Response> {
    const contentType = params.headers.get('Content-Type')
    const requestBuffer = params.body ?? new ArrayBuffer(0)
    const translation = translateProxyBody(params.method, contentType, requestBuffer)

    if (!translation.ok) {
      return new Response(
        JSON.stringify({ error: translation.errorCode, message: translation.message }),
        { status: translation.status, headers: { 'Content-Type': 'application/json' } },
      )
    }

    const headers = new Headers(params.headers)
    // Composio sets Content-Type from binary_body.content_type. Forwarding it
    // as a parameter too produces duplicate upstream headers (Dropbox rejects
    // the upload with HTTP 400). Keep the caller's headers intact for retries.
    if (translation.binaryBody) headers.delete('Content-Type')
    const parameters = buildProxyParameters(headers)

    const fileId = driveDownloadFileId(params.toolkitSlug, params.method, params.targetUrl)
    const redo = async (id: string, replyType: string | null) =>
      driveExactDownload(params.providerConnectionId, id, userId, params.headers.get('Range'), replyType, await auth())

    const result = await proxyExecute({
      endpoint: params.targetUrl,
      method: params.method as ProxyExecuteParams['method'],
      connectedAccountId: params.providerConnectionId,
      ...(translation.body !== undefined ? { body: translation.body } : {}),
      ...(parameters.length ? { parameters } : {}),
      ...(translation.binaryBody ? { binaryBody: translation.binaryBody } : {}),
    }, await auth()).catch(async (error: unknown) => {
      // Composio refuses a text or JSON reply over 10 MB instead of decoding it. Remove with driveExactDownload.
      const tooLarge = error instanceof ComposioApiError && error.statusCode === 400 && typeof error.details?.error === 'object'
        && error.details.error?.slug === 'ExternalProxy_ResponseTooLarge'
      const exact = fileId && tooLarge ? await redo(fileId, null) : null
      if (exact) return exact
      throw error
    })
    if (result instanceof Response) return result

    if (!fileId || result.binaryData?.url || result.status < 200 || result.status > 299) return envelopeToResponse(result)
    const replyHeaders = new Headers(result.headers)
    if (decodedExactly(result.data, replyHeaders)) return envelopeToResponse(result)
    return await redo(fileId, replyHeaders.get('Content-Type')) ?? envelopeToResponse(result)
  }
}
