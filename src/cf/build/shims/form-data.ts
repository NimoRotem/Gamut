/**
 * The `form-data` package, as the Slack Web API client uses it, over the Workers runtime. Bundled in
 * place of `form-data` (wrangler `alias`): its browser build is the runtime's own FormData, which has
 * no getHeaders() and does not take a Buffer, so every Slack file upload threw before it was sent.
 */
import { guessMimeType } from '../../../shared/lib/utils/mime'

export default class FormData extends globalThis.FormData {
  append(name: string, value: unknown, options?: string | { filename?: string }): void {
    const filename = typeof options === 'string' ? options : options?.filename
    // As form-data on Node does, the part's type comes from the filename: Slack shows a PDF sent untyped as a plain file.
    const blob = value instanceof Uint8Array ? new Blob([new Uint8Array(value)], { type: filename ? guessMimeType(filename) : '' }) : value
    if (!(blob instanceof Blob)) super.append(name, value as string)
    else if (filename === undefined) super.append(name, blob)
    else super.append(name, blob, filename)
  }

  /** None: the runtime's fetch writes the multipart Content-Type, with its boundary, from the body. */
  getHeaders(): Record<string, string> {
    return {}
  }
}
