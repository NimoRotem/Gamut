import { useLayoutEffect, useRef, type RefObject } from 'react'
import { openExternalUrl } from '@renderer/lib/open-external'
import { parseSafeExternalUrl } from '@shared/lib/safe-external-url'

export const PREVIEW_READY = 'superagent:html-block-ready'
const UPDATE_MS = 250

/** The streaming preview receives snapshots. The interactive one sends link clicks. */
export function useHtmlPreviewChannel(frame: RefObject<HTMLIFrameElement | null>, nonce: string, streamingSource?: string) {
  const latest = useRef(streamingSource)
  const port = useRef<MessagePort>()
  const timer = useRef<number>()

  useLayoutEffect(() => {
    const connect = (event: MessageEvent) => {
      if (!frame.current || event.source !== frame.current.contentWindow) return
      if (event.data?.type !== PREVIEW_READY || event.data.nonce !== nonce || !event.ports[0]) return
      // Our script offers its port before authored scripts run. They can read the
      // nonce and offer another port, so only accept the first for this document.
      window.removeEventListener('message', connect)
      port.current = event.ports[0]
      if (latest.current !== undefined) {
        port.current.postMessage(latest.current)
      } else {
        port.current.onmessage = ({ data }) => {
          // No app-relative paths or Electron's app-only deep links from a preview.
          const url = parseSafeExternalUrl(data)
          if (frame.current && url) void openExternalUrl(url.href)
        }
      }
    }
    window.addEventListener('message', connect)
    return () => {
      window.removeEventListener('message', connect)
      port.current?.close()
      port.current = undefined
      window.clearTimeout(timer.current)
      timer.current = undefined
    }
  }, [frame, nonce])

  // Coalesce deltas while the fence grows. A paused stream has no timer running.
  useLayoutEffect(() => {
    latest.current = streamingSource
    if (streamingSource === undefined || !port.current || timer.current !== undefined) return
    timer.current = window.setTimeout(() => {
      timer.current = undefined
      port.current?.postMessage(latest.current)
    }, UPDATE_MS)
  }, [streamingSource])
}
