import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject, type SyntheticEvent } from 'react'
import { Check } from 'lucide-react'
import { useIsDark } from '@renderer/hooks/use-theme'
import { useSendMessage } from '@renderer/hooks/use-messages'
import { useMessageStream } from '@renderer/hooks/use-message-stream'
import { appendToSessionDraft, useDraftsStore } from '@renderer/context/drafts-context'
import { AnalyticsContext } from '@renderer/context/analytics-context'
import { Button } from '@renderer/components/ui/button'
import { z } from 'zod'
import { cn } from '@shared/lib/utils/cn'
import { focusSessionComposer } from './composer-focus'
import { PREVIEW_READY, useHtmlPreviewChannel } from './html-preview-channel'
import { previewPicturePaths } from './html-preview-pictures'
import { htmlPreviewBodyStyle, htmlPreviewControlStyle, htmlPreviewDocument } from '@shared/lib/html-preview'

const HEIGHT_MESSAGE = 'superagent:html-block-height'
const WHEEL_MESSAGE = 'superagent:html-block-wheel'
const FORMS_MESSAGE = 'superagent:html-block-forms'
const READ_MESSAGE = 'superagent:html-block-read-forms'
const VALUES_MESSAGE = 'superagent:html-block-form-values'
// How long the app waits for the preview's answer to its own read.
const READ_TIMEOUT_MS = 3000
// A message longer than this is cut, so one preview can't fill the agent's context.
const MAX_FORM_TEXT = 8000
const INITIAL_HEIGHT = 160
const MAX_HEIGHT = 3000
const MAX_REMEMBERED_HEIGHTS = 200

// Remembered per block so switching back to a session doesn't reflow from the initial height.
const measuredHeights = new Map<string, number>()

function rememberHeight(source: string, height: number): void {
  measuredHeights.delete(source)
  measuredHeights.set(source, height)
  if (measuredHeights.size > MAX_REMEMBERED_HEIGHTS) measuredHeights.delete(measuredHeights.keys().next().value!)
}

const THEME_TOKENS = [
  'background', 'foreground', 'card', 'card-foreground', 'primary', 'primary-foreground',
  'muted', 'muted-foreground', 'accent', 'destructive', 'border', 'input', 'ring', 'radius', 'brand', 'control-radius-ratio',
  'chart-1', 'chart-2', 'chart-3', 'chart-4', 'chart-5',
]

/** The app's live theme tokens plus a base style, so authored HTML looks like the chat around it. */
function themeStyle(): string {
  const computed = getComputedStyle(document.documentElement)
  const vars = THEME_TOKENS.map((name) => `--${name}:${computed.getPropertyValue(`--${name}`).trim()}`).join(';')
  const fontFamily = getComputedStyle(document.body).fontFamily
  return (
    `:root{${vars}}` +
    'html{overflow:hidden;scrollbar-width:thin}' +
    htmlPreviewBodyStyle(fontFamily) +
    // Focus rings follow the app's ring color; mouse clicks show none.
    ':focus-visible{outline:2px solid hsl(var(--ring))!important;outline-offset:2px}' +
    ':focus:not(:focus-visible){outline:none!important}' +
    htmlPreviewControlStyle() +
    // Network images stay hidden until the frame has a decoded picture to draw.
    ':where(img:not([src^="data:" i],[src^="blob:" i],:not([src])[srcset^="data:" i])){visibility:hidden}' +
    // A field shows focus on every click, so its ring is Input's: one pixel, on the border.
    ':where(input:not([type=checkbox],[type=radio],[type=range]),select,textarea):focus-visible{outline-width:1px!important;outline-offset:-1px!important}'
  )
}

// Reports the content height, and shows a scrollbar past the cap or when the guard below ignores
// growth, so no content is cut off. Wheel input the page can't use scrolls the chat instead;
// the chat's scroll engine never sees it, so it's forwarded.
// A report caused by the frame only getting taller means the content follows the frame's height
// (100vh, innerHeight), so growing for it would loop up to the cap.
const FRAME_SCRIPT = `
  const channel = new MessageChannel()
  parent.postMessage({ type: '${PREVIEW_READY}', nonce: document.currentScript.nonce }, '*', [channel.port2])
  const root = document.documentElement
  let lastWidth = innerWidth
  let followsFrame = false
  addEventListener('resize', () => {
    followsFrame = innerWidth === lastWidth
    lastWidth = innerWidth
    // Two frames: the first runs before this resize's ResizeObserver callback.
    requestAnimationFrame(() => requestAnimationFrame(() => { followsFrame = false }))
  })
  const reportHeight = () => {
    const height = document.body ? document.body.scrollHeight : root.scrollHeight
    root.style.overflowY = height > ${MAX_HEIGHT} || (followsFrame && height > innerHeight + 4) ? 'auto' : 'hidden'
    parent.postMessage({ type: '${HEIGHT_MESSAGE}', height, followsFrame }, '*')
  }
  const observer = new ResizeObserver(reportHeight)
  observer.observe(root)
  addEventListener('DOMContentLoaded', () => observer.observe(document.body))
  addEventListener('load', reportHeight)
  // Non-passive: Chromium skips passive wheel listeners in a frame that can't scroll. Never prevented.
  document.addEventListener('wheel', (event) => {
    const canScroll = event.deltaY < 0 ? root.scrollTop > 0 : root.scrollTop < root.scrollHeight - root.clientHeight - 1
    if (root.style.overflowY !== 'auto' || !canScroll) parent.postMessage({ type: '${WHEEL_MESSAGE}', deltaY: event.deltaY }, '*')
  }, { passive: false })
`

// The port belongs to the document that opened it,
// so navigating the frame cannot deliver later chat text to a different page.
const STREAMING_SCRIPT = `
  const template = document.createElement('template')
  channel.port1.onmessage = ({ data }) => {
    template.innerHTML = data
    template.content.querySelectorAll('script, meta, base').forEach(el => el.remove())
    document.body.replaceChildren(template.content)
    // Positioned content can change scrollHeight without resizing the body or root.
    reportHeight()
  }
`

// The sandbox forbids popups. Keep the frame in place and let the app open real
// clicks, including Enter and middle-click. Bind before authored scripts run so
// replacing MessagePort.prototype.postMessage cannot expose the private port.
const LINK_SCRIPT = `
  const sendLink = channel.port1.postMessage.bind(channel.port1)
  const followLink = (event) => {
    if (event.defaultPrevented || event.button !== (event.type === 'auxclick' ? 1 : 0)) return
    const link = event.target.closest?.('a[href], area[href]')
    if (!link) return
    event.preventDefault()
    if (!event.isTrusted) return
    const href = link.getAttribute('href').trim()
    // Even a bare fragment resolves against the chat URL in a srcdoc frame.
    if (href.startsWith('#')) {
      document.getElementById(href.slice(1))?.scrollIntoView({ block: 'nearest' })
    } else {
      sendLink(href)
    }
  }
  addEventListener('click', followLink)
  addEventListener('auxclick', followLink)
`

// The parent picks the workspace files. A blob URL belongs to the document
// that creates it, so the sandbox creates its own and gives it to every matching image.
const PICTURE_SCRIPT = `
  const imagesReady = new Promise(resolve => {
    addEventListener('DOMContentLoaded', () => {
      const imagesBySource = new Map()
      for (const image of Document.prototype.querySelectorAll.call(document, 'img[src]')) {
        const src = image.getAttribute('src')
        const images = imagesBySource.get(src)
        if (images) images.push(image)
        else imagesBySource.set(src, [image])
      }
      resolve(imagesBySource)
    }, { once: true })
  })
  // Read port events through the original getter before authored scripts can replace it and see the private port.
  const messageData = Function.call.bind(Object.getOwnPropertyDescriptor(MessageEvent.prototype, 'data').get)
  channel.port1.onmessage = async (event) => {
    const { sources, picture } = messageData(event)
    const imagesBySource = await imagesReady
    const images = sources.flatMap(src => imagesBySource.get(src) ?? [])
    if (!images.length) return
    const url = URL.createObjectURL(picture)
    const probe = new Image()
    probe.src = url
    try {
      await probe.decode()
    } catch {
      URL.revokeObjectURL(url)
      return
    }
    let used = false
    for (const image of images) {
      if (!image.isConnected || !sources.includes(image.getAttribute('src'))) continue
      image.removeAttribute('srcset')
      for (const candidate of image.closest('picture')?.querySelectorAll('source') ?? []) candidate.remove()
      image.src = url
      used = true
    }
    if (!used) URL.revokeObjectURL(url)
  }
`

const FORM_SCRIPT = `
  // Forms get the app's Send bar. Their values go to the app only when it asks, after a click on that bar.
  // Every named field is listed, empty ones too, so an unanswered field reads as unanswered.
  // An invalid form shows the browser's own message and answers nothing.
  addEventListener('load', () => parent.postMessage({ type: '${FORMS_MESSAGE}', count: document.forms.length }, '*'))
  // A slider's track fills up to its thumb (the base style reads --fill).
  const fill = (el) => {
    const min = el.min === '' ? 0 : Number(el.min)
    const max = el.max === '' ? 100 : Number(el.max)
    el.style.setProperty('--fill', (max > min ? ((Number(el.value) - min) / (max - min)) * 100 : 0) + '%')
  }
  addEventListener('load', () => document.querySelectorAll('input[type=range]').forEach(fill))
  document.addEventListener('input', (event) => { if (event.target.matches?.('input[type=range]')) fill(event.target) }, true)
  // An <ol data-reorder="name"> is a list the person drags into order (Alt+Up/Down from the keyboard). Each item
  // carries a hidden field of that name, so the form's values list the items in their order.
  // Positions come from offsetTop, which ignores the transforms used to animate, so a move mid-slide still lands right.
  const ITEM = 'ol[data-reorder] > li'
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches
  const slide = (el, from) => {
    const delta = from - el.offsetTop
    if (!delta || calm) return
    el.style.transition = 'none'
    el.style.transform = 'translateY(' + delta + 'px)'
    el.getBoundingClientRect()
    el.style.transition = 'transform 150ms ease'
    el.style.transform = ''
  }
  const move = (li, before) => {
    const others = [...li.parentElement.children].filter((el) => el !== li)
    const tops = others.map((el) => el.offsetTop)
    li.parentElement.insertBefore(li, before)
    others.forEach((el, i) => slide(el, tops[i]))
  }
  addEventListener('DOMContentLoaded', () => {
    for (const list of document.querySelectorAll('ol[data-reorder]')) {
      const name = list.getAttribute('data-reorder')
      for (const li of list.children) {
        if (li.tagName !== 'LI') continue
        li.tabIndex = 0
        li.setAttribute('aria-description', 'Drag, or hold Alt and press an arrow key, to move')
        if (!name) continue
        const field = document.createElement('input')
        field.type = 'hidden'
        field.name = name
        field.value = li.dataset.value || li.textContent.trim().replace(/\\s+/g, ' ')
        li.append(field)
      }
    }
  })
  let drag = null
  document.addEventListener('pointerdown', (event) => {
    const li = event.button === 0 && event.target.closest?.(ITEM)
    if (!li) return
    const list = li.parentElement
    drag = { li, list, grab: event.clientY - list.getBoundingClientRect().top - li.offsetTop }
    li.setPointerCapture(event.pointerId)
    li.style.transition = 'none'
    li.setAttribute('data-dragging', '')
  })
  document.addEventListener('pointermove', (event) => {
    if (!drag) return
    const { li, list, grab } = drag
    const top = Math.max(0, Math.min(event.clientY - list.getBoundingClientRect().top - grab, list.clientHeight - li.offsetHeight))
    const center = top + li.offsetHeight / 2
    for (;;) {
      const prev = li.previousElementSibling
      const next = li.nextElementSibling
      if (prev && center < prev.offsetTop + prev.offsetHeight / 2) move(li, prev)
      else if (next && center > next.offsetTop + next.offsetHeight / 2) move(li, next.nextElementSibling)
      else break
    }
    li.style.transform = 'translateY(' + (top - li.offsetTop) + 'px)'
  })
  const drop = () => {
    if (!drag) return
    const { li } = drag
    drag = null
    li.style.transition = calm ? 'none' : 'transform 150ms ease'
    li.style.transform = ''
    li.removeAttribute('data-dragging')
  }
  document.addEventListener('pointerup', drop)
  document.addEventListener('pointercancel', drop)
  document.addEventListener('keydown', (event) => {
    const li = event.target.closest?.(ITEM)
    if (!li || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return
    event.preventDefault()
    const up = event.key === 'ArrowUp'
    const other = up ? li.previousElementSibling : li.nextElementSibling
    if (!other) return
    if (!event.altKey) return other.focus()
    const from = li.offsetTop
    move(li, up ? other : other.nextElementSibling)
    slide(li, from)
    li.focus()
  })
  const unnamed = ['submit', 'button', 'reset', 'image', 'file', 'fieldset', 'output']
  const textOf = (el) => {
    const copy = el.cloneNode(true)
    copy.querySelectorAll('input, select, textarea, output, button, [hidden], script, style, template').forEach((node) => node.remove())
    copy.querySelectorAll('br').forEach((br) => br.replaceWith(' '))
    return copy.textContent.trim().replace(/:[^\\p{L}\\p{N}]*$/u, '')
  }
  const labelOf = (el) => {
    const wrap = el.closest('label')
    const labels = el.labels?.length ? [...el.labels] : el.type === 'range' && wrap?.control?.tagName === 'OUTPUT' ? [wrap] : []
    return labels.map(textOf).filter(Boolean).join(' ')
  }
  addEventListener('message', (event) => {
    if (event.source !== parent || event.data?.type !== '${READ_MESSAGE}') return
    const all = [...document.forms]
    const invalid = !all.every((form) => form.reportValidity())
    const forms = invalid ? [] : all.map((form) => {
      const values = new FormData(form)
      const ordered = new Set()
      const fields = [...form.elements].filter((el) => el.name && !el.matches(':disabled') && !unnamed.includes(el.type)).flatMap((el) => {
        const legendEl = el.closest('fieldset')?.querySelector(':scope > legend')
        const legend = legendEl ? textOf(legendEl) : ''
        if (el.type === 'checkbox' || el.type === 'radio') {
          return [{ kind: 'check', name: el.name, legend, label: labelOf(el), value: el.value, checked: el.checked }]
        }
        if (el.type === 'hidden' && el.closest('ol[data-reorder]')?.getAttribute('data-reorder') === el.name) {
          if (ordered.has(el.name)) return []
          ordered.add(el.name)
          return [{ kind: 'order', name: el.name, legend, label: '', values: values.getAll(el.name).filter((value) => typeof value === 'string') }]
        }
        const answers = el.tagName === 'SELECT' ? [...el.selectedOptions].filter((option) => !option.matches(':disabled')).map((option) => option.value) : [el.value]
        return [{ kind: 'value', name: el.name, legend, label: labelOf(el), values: answers }]
      })
      return { name: form.getAttribute('aria-label') || form.getAttribute('name') || '', fields }
    })
    parent.postMessage({ type: '${VALUES_MESSAGE}', nonce: event.data.nonce, invalid, forms }, '*')
  })
`

/** The session a preview's form may send to or write a draft for; null (the default) where nobody can send. */
export type HtmlFormTarget = { sessionId: string; agentSlug: string }
const HtmlFormTargetContext = createContext<HtmlFormTarget | null>(null)
export const HtmlFormTargetProvider = HtmlFormTargetContext.Provider

/** A preview's form values as the message the person sends, in the words the form showed. Null when there is no form. */
export function formText(forms: unknown): string | null {
  if (!Array.isArray(forms)) return null
  const blocks = forms.flatMap((value) => {
    const form = SubmittedForm.safeParse(value)
    if (!form.success) return []
    const fields = form.data.fields.flatMap((field) => {
      const parsed = SubmittedField.safeParse(field)
      return parsed.success ? [parsed.data] : []
    })
    return [{ title: oneLine(form.data.name), fields }]
  })
  // A form with no fields counts only when no form has any, so a decorative form doesn't pad a real answer.
  const filled = blocks.filter((block) => block.fields.length)
  const text = (filled.length ? filled : blocks)
    .map((block) => [block.title && `**${block.title}**`, ...formLines(block.fields)].filter(Boolean).join('\n'))
    .filter(Boolean)
    .join('\n\n')
  if (!text) return null
  return text.length > MAX_FORM_TEXT ? `${text.slice(0, MAX_FORM_TEXT)}\n(cut at ${MAX_FORM_TEXT} characters)` : text
}

const SubmittedField = z.union([
  z.object({ kind: z.literal('check'), name: z.string().regex(/\S/), legend: z.string(), label: z.string(), value: z.string(), checked: z.boolean() }),
  z.object({ kind: z.enum(['order', 'value']), name: z.string().regex(/\S/), legend: z.string(), label: z.string(), values: z.array(z.string()) }),
])
const SubmittedForm = z.object({ name: z.string().catch(''), fields: z.array(z.unknown()) })

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim()

function formLines(fields: z.infer<typeof SubmittedField>[]): string[] {
  const count = (keys: string[]) => keys.reduce((counts, key) => counts.set(key, (counts.get(key) ?? 0) + 1), new Map<string, number>())
  const labels = count(fields.map((field) => oneLine(field.label) || oneLine(field.name)))
  const boxes = count(fields.flatMap((field) => (field.kind === 'check' ? [field.name] : [])))
  const shown = (label: string, id: string) => {
    const text = oneLine(label)
    return !text ? id : (labels.get(text) ?? 0) > 1 ? `${text} (${id})` : text
  }
  const lines: string[] = []
  let legend = ''
  for (const field of fields) {
    const name = oneLine(field.name)
    const group = oneLine(field.legend)
    if (group && group !== legend) lines.push(`- ${group}`)
    legend = group
    const add = (...entry: string[]) => lines.push(...entry.map((line) => (group ? line.replace(/^/gm, '  ') : line)))
    if (field.kind === 'check') {
      const id = (boxes.get(field.name) ?? 0) > 1 ? `${name}: ${oneLine(field.value)}` : name
      add(`- [${field.checked ? 'x' : ' '}] ${shown(field.label, id)}`)
    } else if (field.kind === 'order') {
      add(`- ${name}:`, ...field.values.map((value, i) => `  ${i + 1}. ${oneLine(value)}`))
    } else {
      const value = field.values.length ? field.values.map((v) => (v.trim() ? v : '(empty)')).join(', ') : '(none)'
      add(`- ${shown(field.label, name)}: ${value.replace(/\r\n?|\n/g, '\n  ')}`)
    }
  }
  return lines
}

/** The document as the chat renders it: policy, theme, and frame script come before authored markup. */
function renderHtmlBlockDocument(source: string | undefined, scheme: 'light' | 'dark', hasPictures: boolean) {
  const style = `<style>${themeStyle()}</style>`
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))))
  const behavior = source === undefined ? STREAMING_SCRIPT : LINK_SCRIPT + FORM_SCRIPT + (hasPictures ? PICTURE_SCRIPT : '')
  const script = `<script nonce="${nonce}">(() => {${FRAME_SCRIPT}${behavior}})()</script>`
  if (source === undefined) {
    const body = `</head><body inert>${script}</body>`
    return { srcDoc: htmlPreviewDocument(body, scheme, style, { scriptNonce: nonce }), nonce }
  }
  return { srcDoc: htmlPreviewDocument(source, scheme, style + script, { allowBlobImages: hasPictures }), nonce }
}

export function HtmlBlock({
  source, fallback, streaming = false, agentSlug,
}: { source: string; fallback: ReactNode; streaming?: boolean; agentSlug?: string }) {
  const scheme = useIsDark() ? 'dark' : 'light'
  const savedSource = streaming ? undefined : source
  const pictures = useMemo(() => savedSource && agentSlug ? previewPicturePaths(savedSource, agentSlug) : undefined, [savedSource, agentSlug])
  const { srcDoc, nonce } = useMemo(() => renderHtmlBlockDocument(savedSource, scheme, Boolean(pictures?.size)), [savedSource, scheme, pictures])
  const frameRef = useRef<HTMLIFrameElement>(null)
  const [height, setHeight] = useState(() => streaming ? 1 : measuredHeights.get(source) ?? INITIAL_HEIGHT)
  const heightRef = useRef(height)
  const loadedDoc = useRef<string | null>(null)
  const [navigatedAway, setNavigatedAway] = useState(false)
  useHtmlPreviewChannel(frameRef, navigatedAway ? undefined : nonce, { streamingSource: streaming ? source : undefined, pictures })
  const target = useContext(HtmlFormTargetContext)
  const [hasForm, setHasForm] = useState(false)
  // Read from the source too, so a form's card is there from the first paint instead of appearing on load.
  const sourceHasForm = useMemo(() => /<form[\s>]/i.test(source), [source])
  const isForm = hasForm || sourceHasForm

  // The CSP can't stop the frame loading another page into itself, and that page has no CSP.
  // A second load of the same document means it did, so show the source instead.
  // A new document (theme switch) starts fresh, even if it matches one whose load never finished.
  useEffect(() => {
    loadedDoc.current = null
    setHasForm(false)
  }, [srcDoc])
  const onLoad = useCallback((event: SyntheticEvent<HTMLIFrameElement>) => {
    const doc = event.currentTarget.srcdoc
    if (loadedDoc.current === doc) setNavigatedAway(true)
    loadedDoc.current = doc
  }, [])

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const frame = frameRef.current
      if (!frame || event.source !== frame.contentWindow) return
      const data = event.data as { type?: unknown; height?: unknown; deltaY?: unknown; followsFrame?: unknown; count?: unknown } | null
      if (data?.type === FORMS_MESSAGE) {
        setHasForm(typeof data.count === 'number' && data.count > 0)
        return
      }
      if (data?.type === WHEEL_MESSAGE && typeof data.deltaY === 'number' && Number.isFinite(data.deltaY)) {
        // A script can post these on its own; only scroll the chat while the pointer is on the preview.
        if (frame.matches(':hover')) frame.dispatchEvent(new WheelEvent('wheel', { deltaY: data.deltaY, bubbles: true }))
        return
      }
      if (data?.type !== HEIGHT_MESSAGE || typeof data.height !== 'number' || !Number.isFinite(data.height)) return
      const next = Math.min(Math.max(Math.ceil(data.height), 1), MAX_HEIGHT)
      if (data.followsFrame === true && next > heightRef.current) return
      heightRef.current = next
      if (savedSource !== undefined) rememberHeight(savedSource, next)
      setHeight(next)
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [savedSource])

  if (navigatedAway) return fallback

  return (
    // A preview holding a form is a card like the question card's, on a lighter shadow, with the app's buttons inside it.
    <div className={cn('my-3', isForm && 'rounded-dialog border bg-card p-4 shadow-sm')} data-testid="html-block">
      <iframe
        ref={frameRef}
        srcDoc={srcDoc}
        title="HTML preview"
        onLoad={onLoad}
        tabIndex={streaming ? -1 : undefined}
        // Scripts run in an opaque origin: no app cookies, storage, or same-origin APIs.
        sandbox="allow-scripts"
        // Matching the document's color-scheme keeps the frame transparent instead of a default canvas.
        style={{ height, colorScheme: scheme }}
        className={`block w-full border-0 bg-transparent${streaming ? ' pointer-events-none' : ''}`}
      />
      {!streaming && hasForm && target && <HtmlFormBar frameRef={frameRef} target={target} />}
    </div>
  )
}

/** The app's own buttons under a preview's form. Only a click here asks the preview for its values. */
function HtmlFormBar({ frameRef, target }: { frameRef: RefObject<HTMLIFrameElement | null>; target: HtmlFormTarget }) {
  const drafts = useDraftsStore()
  const { mutate: sendMessage, isPending } = useSendMessage()
  // Read without the throwing hook: a preview also renders where there is no provider.
  const analytics = useContext(AnalyticsContext)
  const { isActive } = useMessageStream(target.sessionId, target.agentSlug, ['isActive'])
  const [sent, setSent] = useState(false)
  // Only the answer to the app's own request, after a click on these buttons, counts.
  const pendingRead = useRef<{ nonce: string; mode: 'send' | 'reply'; at: number } | null>(null)

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const pending = pendingRead.current
      const data = event.data as { type?: unknown; nonce?: unknown; invalid?: unknown; forms?: unknown } | null
      if (!pending || event.source !== frameRef.current?.contentWindow || data?.type !== VALUES_MESSAGE) return
      if (data.nonce !== pending.nonce || performance.now() - pending.at > READ_TIMEOUT_MS) return
      pendingRead.current = null
      if (data.invalid === true) return
      const text = formText(data.forms)
      if (text === null) return
      if (pending.mode === 'send') {
        if (isActive || isPending) return
        sendMessage({ sessionId: target.sessionId, agentSlug: target.agentSlug, content: text }, {
          onSuccess: (result) => {
            setSent(true)
            // This send skips the composer, which is where typed messages are counted.
            analytics?.track('message_sent', {
              origin: 'user', input_mode: 'form',
              session_id: target.sessionId, credential_source: result.credentialSource ?? 'unknown',
              notify_only: false,
            })
          },
        })
      } else {
        appendToSessionDraft(drafts, target.sessionId, text, { prepend: false })
        queueMicrotask(() => focusSessionComposer(target.sessionId))
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [frameRef, target, drafts, sendMessage, isActive, isPending, analytics])

  useEffect(() => {
    if (!sent) return
    const reset = setTimeout(() => setSent(false), 2000)
    return () => clearTimeout(reset)
  }, [sent])

  const readForms = (mode: 'send' | 'reply') => {
    pendingRead.current = { nonce: crypto.randomUUID(), mode, at: performance.now() }
    frameRef.current?.contentWindow?.postMessage({ type: READ_MESSAGE, nonce: pendingRead.current.nonce }, '*')
  }

  return (
    // End-aligned, the primary action last, as on a request card.
    <div className="mt-4 flex justify-end gap-2" data-testid="html-form-bar">
      <Button size="sm" variant="soft" onClick={() => readForms('reply')}>Add to reply</Button>
      <Button size="sm" onClick={() => readForms('send')} disabled={isPending || isActive || sent}>
        {/* Both labels hold the button's width, so Sent doesn't shift Add to reply. */}
        <span className="grid">
          <span className={cn('col-start-1 row-start-1', sent && 'invisible')} aria-hidden={sent}>Submit</span>
          <span className={cn('col-start-1 row-start-1 inline-flex items-center justify-center gap-1', !sent && 'invisible')} aria-hidden={!sent}>
            <Check />Sent
          </span>
        </span>
      </Button>
    </div>
  )
}
