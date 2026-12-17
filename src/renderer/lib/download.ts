/**
 * Trigger a browser file download from a fetch Response.
 *
 * The server's Content-Disposition filename wins when present so the naming
 * convention (including branded extensions like .agent/.skill) lives in one
 * place; `fallbackFilename` covers responses without the header.
 */
export async function downloadBlob(
  res: Response,
  fallbackFilename: string,
  onProgress?: (bytesReceived: number) => void,
  /** Throws when the downloaded file is not whole; nothing is saved then. */
  check?: (blob: Blob) => Promise<void>,
): Promise<void> {
  const blob = onProgress && res.body ? await readWithProgress(res, onProgress) : await res.blob()
  await check?.(blob)
  saveBlob(blob, filenameFromContentDisposition(res.headers.get('content-disposition')) ?? fallbackFilename)
}

async function readWithProgress(res: Response, onProgress: (bytesReceived: number) => void): Promise<Blob> {
  const reader = res.body!.getReader()
  const chunks: Uint8Array[] = []
  let received = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    received += value.byteLength
    onProgress(received)
  }
  return new Blob(chunks as BlobPart[], { type: res.headers.get('content-type') ?? '' })
}

/** Read up to `maxBytes` even when the response has no Content-Length. */
export async function readWithin(res: Response, maxBytes: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!res.body) return new Uint8Array()
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxBytes) {
      await reader.cancel()
      return null
    }
    chunks.push(value)
  }
  return concat(chunks, size)
}

export function concat(chunks: Uint8Array[], size: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

/** Trigger a browser file download of a blob made in the page. */
export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  URL.revokeObjectURL(url)
}

function filenameFromContentDisposition(header: string | null): string | null {
  if (!header) return null
  // Prefer the RFC 5987 form over the quoted fallback; the API percent-encodes
  // both (see packageDownloadResponse / workspace-file downloads), so decode.
  const encoded =
    header.match(/filename\*=UTF-8''([^;]+)/i)?.[1] ?? header.match(/filename="([^"]+)"/i)?.[1]
  if (!encoded) return null
  try {
    return decodeURIComponent(encoded)
  } catch {
    // Not percent-encoded (a stray `%` would throw) — use it verbatim.
    return encoded
  }
}
