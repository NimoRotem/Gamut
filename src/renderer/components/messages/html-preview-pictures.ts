import { apiFetch } from '@renderer/lib/api'
import { readWithin } from '@renderer/lib/download'
import { describeWorkspaceFile } from '@renderer/lib/workspace-file'
import { resolveAgentFilePath } from '@renderer/lib/workspace-file-url'

const MAX_PICTURES = 20
const MAX_PICTURE_BYTES = 20 * 1024 * 1024
const MAX_PREVIEW_BYTES = 40 * 1024 * 1024
const CONCURRENT_DOWNLOADS = 4
const PICTURE_TIMEOUT_MS = 15_000

/** API paths with the authored image sources that refer to them. */
export function previewPicturePaths(source: string, agentSlug: string): Map<string, Set<string>> {
  // Template contents stay inert while we read the authored markup.
  const template = document.createElement('template')
  template.innerHTML = source
  const pictures = new Map<string, Set<string>>()
  for (const image of template.content.querySelectorAll('img[src]')) {
    const src = image.getAttribute('src')!
    const path = resolveAgentFilePath(src)
    if (!path) continue
    const file = describeWorkspaceFile(path, agentSlug)
    if (!file.isImage || !file.apiPath) continue
    const apiPath = `${file.apiPath}?inline=true`
    const sources = pictures.get(apiPath)
    if (sources) sources.add(src)
    else if (pictures.size < MAX_PICTURES) pictures.set(apiPath, new Set([src]))
  }
  return pictures
}

/** Only the renderer chooses which files to read. The frame receives the bytes as each file arrives. */
export async function sendPreviewPictures(
  pictures: ReadonlyMap<string, ReadonlySet<string>>,
  port: MessagePort,
  signal: AbortSignal,
): Promise<void> {
  const pending = pictures.entries()
  let remaining = MAX_PREVIEW_BYTES
  const send = async () => {
    for (const [path, sources] of pending) {
      if (signal.aborted || remaining === 0) return
      const picture = await loadPicture(path, Math.min(MAX_PICTURE_BYTES, remaining), signal)
      if (signal.aborted) return
      if (!picture || picture.size > remaining) continue
      remaining -= picture.size
      port.postMessage({ sources: [...sources], picture })
    }
  }
  await Promise.all(Array.from({ length: Math.min(pictures.size, CONCURRENT_DOWNLOADS) }, send))
}

async function loadPicture(path: string, maxBytes: number, signal: AbortSignal): Promise<Blob | null> {
  try {
    const response = await apiFetch(path, { signal: AbortSignal.any([signal, AbortSignal.timeout(PICTURE_TIMEOUT_MS)]) })
    if (!response.ok || Number(response.headers.get('content-length')) > maxBytes) {
      await response.body?.cancel()
      return null
    }
    const bytes = await readWithin(response, maxBytes)
    if (!bytes?.byteLength) return null
    return new Blob([bytes], { type: response.headers.get('content-type') ?? '' })
  } catch {
    return null
  }
}
