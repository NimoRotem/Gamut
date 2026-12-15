import { useLayoutEffect, useRef, type RefObject } from 'react'
import { openExternalUrl } from '@renderer/lib/open-external'
import { parseSafeExternalUrl } from '@shared/lib/safe-external-url'
import { sendPreviewPictures } from './html-preview-pictures'

export const PREVIEW_READY = 'superagent:html-block-ready'
const UPDATE_MS = 250

interface PreviewContent {
  streamingSource?: string
  pictures?: ReadonlyMap<string, ReadonlySet<string>>
}

/** The streaming preview receives snapshots. The interactive one sends link clicks and receives pictures. */
export function useHtmlPreviewChannel(
  frame: RefObject<HTMLIFrameElement | null>,
  nonce: string | undefined,
  { streamingSource, pictures }: PreviewContent,
) {
  const latest = useRef(streamingSource)
  const port = useRef<MessagePort>()
  const timer = useRef<number>()

  useLayoutEffect(() => {
    if (!nonce) return
    const controller = new AbortController()
    const connect = (event: MessageEvent) => {
      if (!frame.current || event.source !== frame.current.contentWindow) return
      if (event.data?.type !== PREVIEW_READY || event.data.nonce !== nonce || !event.ports[0]) return
      // Our script offers its port before authored scripts run. They can read the
      // nonce and offer another port, so only accept the first for this document.
      window.removeEventListener('message', connect)
      const connectedPort = event.ports[0]
      port.current = connectedPort
      if (latest.current !== undefined) {
        connectedPort.postMessage(latest.current)
      } else {
        connectedPort.onmessage = ({ data }) => {
          // No app-relative paths or Electron's app-only deep links from a preview.
          const url = parseSafeExternalUrl(data)
          if (frame.current && url) void openExternalUrl(url.href)
        }
        if (pictures?.size) void sendPreviewPictures(pictures, connectedPort, controller.signal)
      }
    }
    window.addEventListener('message', connect)
    return () => {
      window.removeEventListener('message', connect)
      controller.abort()
      port.current?.close()
      port.current = undefined
      window.clearTimeout(timer.current)
      timer.current = undefined
    }
  }, [frame, nonce, pictures])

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
