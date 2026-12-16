/**
 * The `form-data` package, as the Slack Web API client uses it, over the Workers runtime. Bundled in
 * place of `form-data` (wrangler `alias`): its browser build is the runtime's own FormData, which has
 * no getHeaders() and does not take a Buffer, so every Slack file upload threw before it was sent.
 */
export default class FormData extends globalThis.FormData {
  /** The boundary getHeaders() names. axios's fetch adapter, which a Worker runs, writes the body with it. */
  readonly boundary = `----GamutFormBoundary${crypto.randomUUID().replaceAll('-', '')}`

  append(name: string, value: unknown, options?: string | { filename?: string }): void {
    const filename = typeof options === 'string' ? options : options?.filename
    const blob = value instanceof Uint8Array ? new Blob([new Uint8Array(value)]) : value
    if (!(blob instanceof Blob)) super.append(name, value as string)
    else if (filename === undefined) super.append(name, blob)
    else super.append(name, blob, filename)
  }

  /** As form-data on Node does. Without it axios sends the form as urlencoded, and Slack stores the raw multipart body as the file. */
  getHeaders(): Record<string, string> {
    return { 'content-type': `multipart/form-data; boundary=${this.boundary}` }
  }
}
