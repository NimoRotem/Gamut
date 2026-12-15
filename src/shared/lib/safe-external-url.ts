/**
 * Schemes safe to hand to an external opener from ANY context, including
 * content the app did not author (agent output, dashboards, web popups):
 *   - http/https: normal web links, OAuth, localhost redirects.
 *   - mailto/sms/tel: "communication composer" handlers. Each opens a prefilled
 *     compose/dial UI that the USER must still confirm, with no code execution
 *     and no file access.
 * Everything else (javascript:, data:, file:, vbscript:, blob:, ftp:, custom app
 * protocols like myapp://) is refused: in a browser tab javascript:/data: run
 * script in the opener's origin, and on the desktop shell.openExternal asks the
 * OS to launch whatever handler is registered.
 *
 * Shared by the Electron main process (safe-open-external.ts) and the web
 * renderer (renderer/lib/open-external.ts) so both enforce one list.
 */
export const SAFE_EXTERNAL_PROTOCOLS = ['https:', 'http:', 'mailto:', 'sms:', 'tel:'] as const

const SAFE_PROTOCOL_SET = new Set<string>(SAFE_EXTERNAL_PROTOCOLS)

/**
 * Parse `url` (relative to `base` when given) and return it when its scheme is
 * on {@link SAFE_EXTERNAL_PROTOCOLS}, else null. The WHATWG URL parser does the
 * normalization a browser would (lower-cases the scheme, strips leading C0
 * controls and spaces, drops embedded tabs/newlines), so `JaVaScRiPt:`,
 * ` javascript:` and `java\tscript:` all parse as `javascript:` and are refused.
 * Never throws.
 */
export function parseSafeExternalUrl(url: unknown, base?: string): URL | null {
  if (typeof url !== 'string' || url.length === 0) return null
  try {
    const parsed = base === undefined ? new URL(url) : new URL(url, base)
    return SAFE_PROTOCOL_SET.has(parsed.protocol) ? parsed : null
  } catch {
    return null
  }
}
