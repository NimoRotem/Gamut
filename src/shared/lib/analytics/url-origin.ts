/**
 * What an analytics event may carry of a URL: its origin. A path, query
 * string or userinfo can hold an API key (remote MCP URLs often do).
 */
export function analyticsUrlOrigin(url: string): string {
  try {
    const { origin } = new URL(url)
    return origin === 'null' ? 'invalid' : origin
  } catch {
    return 'invalid'
  }
}
