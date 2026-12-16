/**
 * The `form-data` package, as the Slack Web API client uses it, over the Workers runtime. Bundled in
 * place of `form-data` (wrangler `alias`): its browser build is the runtime's own FormData, which has
 * no getHeaders() and does not take a Buffer, so every Slack file upload threw before it was sent.
 */
export default class FormData extends globalThis.FormData {
  append(name: string, value: unknown, options?: string | { filename?: string }): void {
    const filename = typeof options === 'string' ? options : options?.filename
    const blob = value instanceof Uint8Array ? new Blob([new Uint8Array(value)]) : value
    if (blob instanceof Blob) super.append(name, blob, filename)
    else super.append(name, value as string)
  }

  /** None: the runtime's fetch writes the multipart Content-Type, with its boundary, from the body. */
  getHeaders(): Record<string, string> {
    return {}
  }
}
