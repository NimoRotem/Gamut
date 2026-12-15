import { selectClientAuthMethod } from '@modelcontextprotocol/client'

export const MCP_TOKEN_AUTH_METHODS = ['client_secret_basic', 'client_secret_post', 'none'] as const
export type McpTokenAuthMethod = (typeof MCP_TOKEN_AUTH_METHODS)[number]

export interface McpOAuthClient {
  clientId: string
  clientSecret?: string | null
}

/**
 * How the client authenticates at one of the authorization server's endpoints
 * (RFC 6749 §2.3.1), given that endpoint's `*_auth_methods_supported` list:
 * the method the client registered with when the server accepts it, else
 * Basic, then post, then none. An absent list means `client_secret_basic`
 * (RFC 8414 §2), as in the SDK's selector.
 */
export function chooseClientAuthMethod(
  client: McpOAuthClient & { registeredMethod?: string },
  supportedMethods: string[] | undefined,
): McpTokenAuthMethod {
  const method = selectClientAuthMethod({
    client_id: client.clientId,
    ...(client.clientSecret ? { client_secret: client.clientSecret } : {}),
    ...(client.registeredMethod ? { token_endpoint_auth_method: client.registeredMethod } : {}),
  }, supportedMethods ?? [])
  // Methods Gamut does not implement (private_key_jwt) fall back to what it can send.
  return parseTokenAuthMethod(method) ?? (client.clientSecret ? 'client_secret_post' : 'none')
}

/**
 * Adds the client's credentials to a token, refresh or revocation request.
 * Without a recorded method (connections made before it was recorded) the
 * secret goes in the body, as it always did.
 */
export function applyTokenClientAuth(
  method: McpTokenAuthMethod | null | undefined,
  client: McpOAuthClient,
  headers: Headers,
  body: URLSearchParams,
): void {
  const effective = method ?? (client.clientSecret ? 'client_secret_post' : 'none')
  if (effective === 'client_secret_basic' && client.clientSecret) {
    // RFC 6749 §2.3.1: each part is form-urlencoded before Base64.
    const encode = (value: string) => encodeURIComponent(value).replace(/%20/g, '+')
    const credentials = Buffer.from(`${encode(client.clientId)}:${encode(client.clientSecret)}`).toString('base64')
    headers.set('Authorization', `Basic ${credentials}`)
    return
  }
  body.set('client_id', client.clientId)
  if (effective === 'client_secret_post' && client.clientSecret) body.set('client_secret', client.clientSecret)
}

export function parseTokenAuthMethod(value: unknown): McpTokenAuthMethod | undefined {
  return typeof value === 'string' && (MCP_TOKEN_AUTH_METHODS as readonly string[]).includes(value)
    ? value as McpTokenAuthMethod
    : undefined
}
