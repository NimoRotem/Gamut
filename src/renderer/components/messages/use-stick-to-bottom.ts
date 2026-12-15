import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type UIEvent as ReactUIEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react'

// ---------------------------------------------------------------------------
// The follow engine.
//
// Scroll events carry no provenance — the browser does not say whether a
// scroll came from the user, from our own write, or from a layout clamp. The
// engine never guesses from position deltas alone. Instead:
//
//   - ESCAPE is input-primary: an upward wheel that reaches this scroller, an
//     upward scroll key, or a drag disengages following the moment the input
//     arrives — before any scroll event, so a concurrent follow write can
//     never swallow it.
//   - The BACKSTOP for inputs with no distinct event (a dragged scrollbar,
//     touch momentum) classifies a scroll event as the user's only when the
//     geometry was stable AND some input recently touched the scroller: our
//     own writes always update the baseline in the same statement, a browser
//     clamp normally fires in a frame where scrollHeight or clientHeight
//     changed, and WebKit's async scrolling can roll a write back with no
//     input at all — upward + stable + fresh input is the reader leaving;
//     upward + stable + no input is the engine, and following converges back.
//     WebKit can also move the viewport off one of OUR OWN DOM commits with
//     the geometry already back in place by the time the event fires; that
//     one is caught and undone at the commit itself, before it paints (see
//     the MutationObserver below).
//   - FOLLOWING is convergent: while engaged, every content or viewport
//     resize re-pins the live edge with a single instant write. A missed or
//     misread event can cost one frame, never a dead latch.
//   - Programmatic motion is minimal: instant writes everywhere, and one
//     owned glide (an exponential chase, cancelled by any user input) for the
//     explicit trips — send and the scroll-to-bottom affordance.
// ---------------------------------------------------------------------------

// The live-edge target keeps a 1px allowance: at fractional zoom levels
// scrollTop is non-integer and an exact-maximum target never quite settles.
const LIVE_EDGE_ALLOWANCE_PX = 1
// A user scroll arriving within this of the bottom re-engages following. Kept
// generous on purpose: while a response streams the end is a moving target,
// so a reader chasing it always lands short of exact.
export const ATTACH_OFFSET_PX = 70
// The backstop only reads an upward stable-geometry move as an escape once it
// leaves this band. Elastic overscroll bounce-back (Safari) and sub-pixel
// jitter land inside it; a real escape leaves it in one gesture.
const ESCAPE_MIN_DISTANCE_PX = 24
// The backstop additionally requires some input to have touched the scroller
// this recently before it releases following. WebKit's async scrolling can
// roll a programmatic write back to its last composited position and report
// that as a genuine upward, size-stable scroll event — with no input
// anywhere near it (and a landing on the recently-held trail below), that
// shape is the engine's, not the reader's, and following converges back
// instead of disengaging (reproduced by safari-follow.spec.ts: zero-input
// rollbacks to the same committed position after large thinking-card
// collapses, WebKit only).
const INPUT_EVIDENCE_WINDOW_MS = 500
// A rollback, by definition, lands somewhere the scroller recently traveled.
// NOT necessarily on a position we ever wrote: WebKit reverts to the bottom
// of a stale layout snapshot, which falls BETWEEN our recorded positions
// (reproduced by thinking-collapse-reading-line.spec.ts 'hands off marathon'
// — deterministic zero-input snaps to the same never-written value). So an
// evidence-less upward move reads as a rollback when it lands on a recorded
// position OR inside a small segment between two consecutive ones — the
// creep path the viewport actually traversed. Landing outside that path with
// no input behind it is a programmatic jump (scrollTo from app code, an
// extension, tests) and releases following like any other escape. Segments
// wider than the cap are real discontinuities (the initial pin, an escape
// jump) — the viewport never held their interior, so they don't absorb.
// Retention must outlast the snapshots WebKit actually reverts to: on loaded
// CI runners the compositor has been recorded rolling back to a layout 2.3s
// stale (landing on creep traversed 2276ms earlier — past a 2000ms trail by
// a fraction, releasing follow with zero input). Keep several seconds of
// margin over that measured age.
const ROLLBACK_TRAIL_MS = 6000
// Count cap is only a runaway backstop; retention is time-based (entries age
// out of classification at ROLLBACK_TRAIL_MS and are evicted as they record).
// Sized so steady glide creep (~30 distinct entries/s) cannot flood the
// retention window out of the cap.
const ROLLBACK_TRAIL_MAX = 512
const ROLLBACK_TRAIL_TOLERANCE_PX = 2
const ROLLBACK_TRAIL_SEGMENT_MAX_PX = 500
// The trail alone cannot decide: WebKit's compositor may revert to a snapshot
// OLDER than any bounded history when the main thread is busy (reproduced —
// zero-input snaps landing past the trail's oldest entry). While the engine
// is the one moving the viewport (a live glide, or any programmatic write
// this recently), an evidence-less upward stable landing is its own motion
// coming back, wherever it lands. Programmatic jumps from outside the engine
// (find-in-page, extensions, tests) are only distinguishable when the engine
// is quiet — which is when they actually happen. Two guards keep an outside
// jump from being eaten by coincidence (a mount-settle pin racing a test's
// scrollTo(0) by ~90ms was real): the window is short, and the write-window
// path only accepts reverts of plausible size — a rollback undoes recently
// composited creep (tens to hundreds of px), while outside jumps travel the
// transcript. A live glide is exempt from the cap: WebKit has been seen
// reverting a multi-thousand-px chase mid-flight. The window itself must
// cover the quiet gap between a chase's last settle write and the rollback:
// recorded at 167ms on loaded CI runners (past a 150ms window by two frames,
// releasing follow with zero input), so it carries margin over that.
const ENGINE_WRITE_ROLLBACK_WINDOW_MS = 400
const ROLLBACK_REVERT_CAP_PX = 1200
// How long the scrolling tree gets to settle before convergence re-pins
// after an engine-caused upward scroll.
const ENGINE_SCROLL_SETTLE_MS = 150
// After a user-attributed upward scroll, hold re-pins briefly so an in-flight
// upward gesture (wheel ticks eating the reserve) isn't fought mid-motion.
const USER_SCROLL_HOLD_MS = 100
// The glide's exponential approach rate (per second) and its hard stop.
const GLIDE_RATE_PER_S = 14
const GLIDE_MAX_MS = 1500
// While following, only gaps up to this ride the glide — the steady-state lag
// of chasing streamed growth. A larger gap means the viewport was thrown
// backward (collapse clamp, compositor rollback) and is closed instantly.
const FOLLOW_GLIDE_MAX_GAP_PX = 120

const UPWARD_SCROLL_KEYS = new Set(['ArrowUp', 'PageUp', 'Home'])
// A press only becomes a drag once the pointer travels this far from where it
// went down.
const POINTER_DRAG_THRESHOLD_PX = 4
// Touch momentum keeps scrolling after the last touch event; the interaction
// only ends once scroll events go quiet for this long.
const TOUCH_SETTLE_MS = 150

// Mirrors the browser's scroll chaining for wheel input: a nested scrollable
// consumes the wheel while it can still move in that direction; only at its
// edge does the event scroll the ancestor.
function nestedScrollableConsumesWheel(el: HTMLElement, deltaY: number): boolean {
  if (el.scrollHeight <= el.clientHeight) return false
  const { overflowY } = getComputedStyle(el)
  if (overflowY !== 'auto' && overflowY !== 'scroll') return false
  if (deltaY < 0) return el.scrollTop > 0
  if (deltaY > 0) return el.scrollTop < el.scrollHeight - el.clientHeight - 1
  return false
}

export const prefersReducedMotion = () =>
  window.matchMedia('(prefers-reduced-motion: reduce)').matches

export const liveEdgeTarget = (el: HTMLElement) =>
  Math.max(0, el.scrollHeight - LIVE_EDGE_ALLOWANCE_PX - el.clientHeight)

export const distanceFromBottom = (el: HTMLElement) =>
  el.scrollHeight - el.scrollTop - el.clientHeight

interface ScrollSample {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
}

/**
 * Points where a scroller with extra behavior of its own (the message list's
 * older-page loading and new-turn reserve) runs inside the engine. Each one
 * runs at a fixed place in the engine's own sequence, so that behavior keeps
 * its order relative to the follow decisions around it.
 */
export interface StickToBottomOptions {
  /** Elements the reading point is kept on across width changes (e.g. `[data-message-id]`). Without it, the distance from the bottom is kept. */
  readingRowSelector?: string
  /** Change it whenever the scroll container may have remounted; the observers re-attach on it. */
  attachKey?: unknown
  /** An upward scroll the engine did not cause, before following is released for it. */
  onUserScrollUp?: (el: HTMLDivElement, upwardDelta: number) => void
  /** A downward scroll, before following re-engages for it. */
  onUserScrollDown?: (el: HTMLDivElement) => void
  /** Every scroll event, after following is decided. */
  onScroll?: (el: HTMLDivElement, inputBacked: boolean) => void
  /** Upward wheel or key input on a container too short to scroll. */
  onShortListUpward?: (el: HTMLDivElement) => void
  /** Upward wheel or key input that should not release following (it is consumed elsewhere). */
  holdsUpwardEscape?: () => boolean
  /** Any content or viewport resize, before the engine re-pins. */
  onResize?: (viewport: HTMLDivElement) => void
}

export type Glide = {
  kind: 'trip' | 'follow'
  /** The glide's last written scrollTop — the reference for undoing external clamps mid-flight. */
  top?: number
  cancel: () => void
}

/**
 * Keeps a scroll container at its live edge while content grows, releases it
 * the moment the reader scrolls away, and re-engages when they return (the
 * follow engine above). Bind the returned handlers on the scroll container,
 * `scrollRef` on it and `contentRef` on the element that grows. The container
 * must keep `overflow-anchor: none` — the browser's own scroll anchoring is
 * otherwise a third scrollTop writer the engine cannot attribute.
 */
export function useStickToBottom(options: StickToBottomOptions = {}) {
  const { readingRowSelector, attachKey } = options
  const hooksRef = useRef(options)
  useLayoutEffect(() => {
    hooksRef.current = options
  })

  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)

  // Following state lives in a ref (the single source of truth — handlers and
  // observers read it without stale-closure risk); the state mirror only
  // drives the scroll-to-bottom affordance's rendering.
  const followingRef = useRef(true)
  const [isAtBottom, setIsAtBottom] = useState(true)
  // The last known geometry, updated by every scroll event AND by every write
  // the engine makes. A scroll event is classified against it: same
  // scrollHeight and clientHeight means no clamp or resize is in flight, so a
  // position change the baseline doesn't already reflect came from the user.
  const baselineRef = useRef<ScrollSample | null>(null)
  const lastUserScrollUpAtRef = useRef(0)
  // Positions the scroller has recently held — every observed scroll event
  // and every engine write funnels through rememberPosition. Consulted only
  // to separate compositor rollbacks (land on the recently traveled path)
  // from programmatic jumps (land off it) when an upward move has no input
  // evidence.
  const positionTrailRef = useRef<Array<{ scrollTop: number; at: number }>>([])

  // Interaction tracking. A drag (a press that moved), a press on the
  // scrollbar gutter (track clicks page without pointer motion), and an
  // active touch sequence each suspend pinning — the user owns the viewport
  // for the duration, and following is re-derived from where they end up.
  const pointerDownRef = useRef(false)
  const pointerDragRef = useRef(false)
  const pointerDownPosRef = useRef<{ x: number; y: number } | null>(null)
  const pointerOnScrollbarRef = useRef(false)
  // Any input that reached the scroller — wheel (either direction), scroll
  // key, scrollbar press, content drag, touch. The backstop's release
  // requires this to be fresh; see INPUT_EVIDENCE_WINDOW_MS. A bare click on
  // the content (press + release, no motion) is deliberately NOT evidence:
  // it cannot scroll, but it can change the transcript (a toggle, a button
  // under a reply), and WebKit re-clamps the scroller mid-commit when the
  // changed row sits at the live edge — a size-stable upward scroll event a
  // few ms after the release. With the click counted as input, that clamp
  // read as the reader escaping and killed following (reproduced with the
  // read-aloud speaker button, WebKit only). The held press itself still
  // counts while it lasts: a thumb drag on an overlay scrollbar and a
  // selection autoscroll deliver scroll events under a held button with no
  // pointer motion of their own.
  const lastInputAtRef = useRef(0)
  const touchActiveRef = useRef(false)
  const touchSettleTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const scheduleTouchSettleRef = useRef<(() => void) | null>(null)

  // The one owned animation: an exponential chase toward the (live,
  // re-computed each frame) target, used only for explicit trips. Its first
  // write is deferred a frame so a commit landing between the send effect and
  // the glide's start still sees the pre-glide viewport.
  const glideRef = useRef<Glide | null>(null)

  // Stamped by every engine-authored scrollTop write; consulted by the
  // rollback classifier — see ENGINE_WRITE_ROLLBACK_WINDOW_MS.
  const engineWroteAtRef = useRef(0)
  const writeScrollTop = useCallback((el: HTMLElement, top: number) => {
    engineWroteAtRef.current = performance.now()
    el.scrollTop = top
  }, [])

  // Remember a point inside the visible message. Rewrapping an earlier turn can
  // change its height by hundreds of pixels even when the reader never scrolls.
  const readingPoint = useRef<{ row: Element; fraction: number; inset: number } | null>(null)
  const rememberPosition = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    if (!followingRef.current) {
      const rect = el.getBoundingClientRect()
      const inset = rect.height / 3
      const y = rect.top + inset
      const row = readingRowSelector
        ? document.elementFromPoint?.(rect.left + rect.width / 2, y)?.closest(readingRowSelector)
        : null
      const box = row?.getBoundingClientRect()
      readingPoint.current = row && box?.height && el.contains(row)
        ? { row, fraction: (y - box.top) / box.height, inset }
        : null
    }
    const trail = positionTrailRef.current
    const now = performance.now()
    const latest = trail[trail.length - 1]
    if (latest && Math.abs(latest.scrollTop - el.scrollTop) <= ROLLBACK_TRAIL_TOLERANCE_PX) {
      // Deduplicate write echoes without sliding the entry along a slow creep
      // — the anchored position is what keeps the traversal history.
      latest.at = now
    } else {
      trail.push({ scrollTop: el.scrollTop, at: now })
      while (trail.length > ROLLBACK_TRAIL_MAX || (trail.length && now - trail[0].at > ROLLBACK_TRAIL_MS)) {
        trail.shift()
      }
    }
    baselineRef.current = {
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    }
  }, [readingRowSelector])

  const cancelGlide = useCallback(() => {
    glideRef.current?.cancel()
  }, [])

  const releaseFollow = useCallback(() => {
    followingRef.current = false
    setIsAtBottom(false)
    glideRef.current?.cancel()
  }, [])

  // While a held pointer is growing a text selection inside the transcript,
  // pinning would drag the selection anchor away mid-gesture.
  const selectionInProgress = useCallback(() => {
    if (!pointerDownRef.current) return false
    const selection = window.getSelection()
    return (
      !!selection &&
      !selection.isCollapsed &&
      !!selection.anchorNode &&
      !!scrollRef.current?.contains(selection.anchorNode)
    )
  }, [])

  const glideToLiveEdge = useCallback((kind: 'trip' | 'follow' = 'trip') => {
    const el = scrollRef.current
    if (!el) return
    glideRef.current?.cancel()
    if (prefersReducedMotion()) {
      writeScrollTop(el, liveEdgeTarget(el))
      rememberPosition()
      return
    }
    let frameId = 0
    let last = 0
    let startedAt = 0
    const handle = {
      kind,
      top: undefined as number | undefined,
      cancel: () => {
        cancelAnimationFrame(frameId)
        if (glideRef.current === handle) glideRef.current = null
      },
    }
    glideRef.current = handle
    const step = (now: number) => {
      if (glideRef.current !== handle) return
      if (!startedAt) {
        startedAt = now
        last = now
      }
      // The target is re-read every frame: content streaming in during the
      // glide moves the live edge, and the chase follows it rather than
      // landing short at a stale coordinate.
      const target = liveEdgeTarget(el)
      const dt = Math.min(64, now - last)
      last = now
      const remaining = target - el.scrollTop
      if (Math.abs(remaining) <= 1 || now - startedAt >= GLIDE_MAX_MS) {
        writeScrollTop(el, target)
        rememberPosition()
        glideRef.current = null
        return
      }
      writeScrollTop(el, el.scrollTop + remaining * (1 - Math.exp((-dt / 1000) * GLIDE_RATE_PER_S)))
      handle.top = el.scrollTop
      rememberPosition()
      frameId = requestAnimationFrame(step)
    }
    frameId = requestAnimationFrame(step)
  }, [rememberPosition, writeScrollTop])

  // Re-assert the live edge. Convergence, not classification: called after
  // every content/viewport resize and every reserve sync while following, so
  // any clamp or missed event self-heals on the next change. Skipped while
  // the user owns the viewport (drag/scrollbar/touch/selection — their
  // interaction's end re-derives and pins) and while a glide is making the
  // trip. A fresh upward gesture still in motion also defers the pin — but
  // with a scheduled retry, since the growth that requested it may have been
  // the last one.
  const pinRetryRef = useRef<() => void>(() => {})
  const pinRetryTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(pinRetryTimerRef.current), [])
  const pinToLiveEdge = useCallback(() => {
    const el = scrollRef.current
    if (!el || !followingRef.current) return
    if (pointerDragRef.current || pointerOnScrollbarRef.current || touchActiveRef.current) return
    const sinceUserScrollUp = performance.now() - lastUserScrollUpAtRef.current
    if (sinceUserScrollUp < USER_SCROLL_HOLD_MS) {
      clearTimeout(pinRetryTimerRef.current)
      pinRetryTimerRef.current = setTimeout(
        () => pinRetryRef.current(),
        USER_SCROLL_HOLD_MS - sinceUserScrollUp + 10,
      )
      return
    }
    if (selectionInProgress()) return
    const target = liveEdgeTarget(el)
    const gap = target - el.scrollTop
    if (gap <= 0) return
    // A gap this large means the viewport was thrown backward (a collapse
    // clamp, a compositor rollback) — snap it closed in the same frame, as
    // instant convergence always did, so the throw is never visible. Only
    // steady growth-chasing gaps ride the glide. A running follow chase is
    // preempted by the snap; a send/pill trip glide keeps the viewport.
    if (glideRef.current) {
      if (glideRef.current.kind === 'trip' || gap <= FOLLOW_GLIDE_MAX_GAP_PX) return
      glideRef.current.cancel()
    }
    if (prefersReducedMotion() || gap > FOLLOW_GLIDE_MAX_GAP_PX) {
      writeScrollTop(el, target)
      rememberPosition()
    } else {
      // Convergence itself is animated: the chase re-targets every frame,
      // so the moving live edge is followed smoothly instead of snapped to
      // on every content tick. The glide-in-flight guard above keeps one
      // chase alive across ticks.
      glideToLiveEdge('follow')
    }
  }, [glideToLiveEdge, rememberPosition, selectionInProgress, writeScrollTop])
  useLayoutEffect(() => {
    pinRetryRef.current = pinToLiveEdge
  }, [pinToLiveEdge])

  const engageFollow = useCallback((trip: 'instant' | 'glide') => {
    followingRef.current = true
    setIsAtBottom(true)
    if (trip === 'glide') {
      glideToLiveEdge()
      return
    }
    glideRef.current?.cancel()
    const el = scrollRef.current
    if (el) {
      writeScrollTop(el, liveEdgeTarget(el))
      rememberPosition()
    }
  }, [glideToLiveEdge, rememberPosition, writeScrollTop])

  // Pin the viewport to the live edge before first paint — without this,
  // opening a session flashes the top of the transcript for a frame. Guarded
  // and dep-free because the scroll container mounts only after loading/error
  // states resolve.
  const pinnedInitialRef = useRef(false)
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (pinnedInitialRef.current || !el) return
    pinnedInitialRef.current = true
    writeScrollTop(el, liveEdgeTarget(el))
    rememberPosition()
  })

  const handleScroll = useCallback((event: ReactUIEvent<HTMLDivElement>) => {
    const el = event.currentTarget
    const baseline = baselineRef.current

    // Upward classification requires stable geometry. Our own writes refresh
    // the baseline in the same statement, so their echoes read as zero
    // deltas; a layout clamp only fires in a frame where the scroll range
    // changed, so it fails the stability check. What remains — an upward
    // move with both dimensions unchanged — has no author but the user (a
    // dragged scrollbar, touch momentum, find-in-page). Downward needs no
    // stability gate at all: clamps only ever DECREASE scrollTop, so an
    // increase the baseline doesn't already reflect is always the user.
    const sizeStable =
      !!baseline &&
      baseline.scrollHeight === el.scrollHeight &&
      baseline.clientHeight === el.clientHeight
    const upwardDelta = sizeStable ? Math.max(0, baseline.scrollTop - el.scrollTop) : 0
    const downwardDelta = baseline ? Math.max(0, el.scrollTop - baseline.scrollTop) : 0
    const now = performance.now()
    const inputBacked =
      pointerDownRef.current ||
      touchActiveRef.current ||
      now - lastInputAtRef.current < INPUT_EVIDENCE_WINDOW_MS

    if (upwardDelta > 0) {
      // Stable geometry narrows the author to the reader or the engine itself
      // (WebKit's compositor rolling back a programmatic write). Fresh input
      // separates them — and an evidence-less move only reads as a rollback
      // when it lands where the viewport recently traveled: on a recorded
      // position, or inside a small segment between two consecutive ones
      // (rollbacks revert to stale-layout bottoms that fall between our
      // writes). Off that path it is a programmatic jump and is treated
      // exactly like the reader's.
      const trail = positionTrailRef.current
      let onTrail = false
      for (let i = 0; i < trail.length && !onTrail; i++) {
        const p = trail[i]
        if (now - p.at > ROLLBACK_TRAIL_MS) continue
        if (Math.abs(p.scrollTop - el.scrollTop) <= ROLLBACK_TRAIL_TOLERANCE_PX) {
          onTrail = true
          break
        }
        const q = trail[i + 1]
        if (!q) continue
        const lo = Math.min(p.scrollTop, q.scrollTop)
        const hi = Math.max(p.scrollTop, q.scrollTop)
        onTrail =
          hi - lo <= ROLLBACK_TRAIL_SEGMENT_MAX_PX && el.scrollTop > lo && el.scrollTop < hi
      }
      // While the engine is the one moving the viewport, an evidence-less
      // upward landing is its own motion coming back wherever it lands — the
      // compositor can revert to a snapshot older than any bounded trail.
      const engineActive =
        glideRef.current != null ||
        (now - engineWroteAtRef.current < ENGINE_WRITE_ROLLBACK_WINDOW_MS &&
          upwardDelta <= ROLLBACK_REVERT_CAP_PX)
      const rollback = !inputBacked && (engineActive || onTrail)
      if (!rollback) {
        lastUserScrollUpAtRef.current = now
        hooksRef.current.onUserScrollUp?.(el, upwardDelta)
      }
      // Beyond the live-edge band, an upward move that isn't a rollback is an
      // escape. The band absorbs elastic bounce-back and sub-pixel jitter;
      // wheel and keyboard escapes don't come through here at all (their
      // input events release directly). A rollback is the engine's own write
      // coming back: keep following, give the scrolling tree a beat to
      // settle, and converge back to the live edge.
      if (followingRef.current && distanceFromBottom(el) > ESCAPE_MIN_DISTANCE_PX) {
        if (rollback) {
          clearTimeout(pinRetryTimerRef.current)
          pinRetryTimerRef.current = setTimeout(
            () => pinRetryRef.current(),
            ENGINE_SCROLL_SETTLE_MS,
          )
        } else {
          releaseFollow()
        }
      }
    }

    if (downwardDelta > 0) {
      hooksRef.current.onUserScrollDown?.(el)
      // Arriving near the live edge re-engages following.
      if (!followingRef.current && distanceFromBottom(el) <= ATTACH_OFFSET_PX) {
        engageFollow('instant')
      }
    }

    // Touch momentum is still delivering scroll events — push the settle
    // deadline out; the interaction ends when they go quiet.
    if (touchActiveRef.current && touchSettleTimerRef.current !== undefined) {
      scheduleTouchSettleRef.current?.()
    }

    hooksRef.current.onScroll?.(el, inputBacked)

    // Re-read rather than reuse the entry sample: a hook above may have
    // changed the content (and with it scrollHeight) inside this handler.
    rememberPosition()
  }, [releaseFollow, engageFollow, rememberPosition])

  const scrollToBottom = useCallback(() => engageFollow('glide'), [engageFollow])
  const inputBacked = useCallback(() =>
    pointerDownRef.current ||
    touchActiveRef.current ||
    performance.now() - lastInputAtRef.current < INPUT_EVIDENCE_WINDOW_MS, [])
  const interactionOwnsViewport = useCallback(() =>
    pointerDragRef.current || pointerOnScrollbarRef.current || touchActiveRef.current, [])

  // The engine's convergence driver: any content or viewport resize re-pins
  // the live edge while following. This covers streamed growth, thinking-card
  // collapses (the clamp's echo fails the stability check; the pin puts the
  // viewport back), vertical window resizes (browsers anchor the TOP edge, so
  // a shrink would slide the live edge behind the fold), and container-only
  // resizes (a growing composer). Re-attach after the loading/error states
  // resolve — the scroll container mounts only then.
  //
  // Width changes reflow the transcript. Follow the live edge immediately,
  // or hold the message the reader was inspecting at its previous screen position.
  useEffect(() => {
    const content = contentRef.current
    const viewport = scrollRef.current
    if (!content || !viewport || typeof ResizeObserver === 'undefined') return
    let lastWidth = viewport.clientWidth
    const observer = new ResizeObserver(() => {
      hooksRef.current.onResize?.(viewport)
      const width = viewport.clientWidth
      const widthChanged = width !== lastWidth
      lastWidth = width
      if (widthChanged) {
        const baseline = baselineRef.current
        if (followingRef.current) {
          if (glideRef.current?.kind === 'follow') glideRef.current.cancel()
          if (!glideRef.current) {
            writeScrollTop(viewport, liveEdgeTarget(viewport))
            rememberPosition()
            return
          }
        } else if (baseline && !selectionInProgress() && !touchActiveRef.current && !glideRef.current) {
          const point = readingPoint.current
          if (point && viewport.contains(point.row)) {
            const box = point.row.getBoundingClientRect()
            const offset = box.top + point.fraction * box.height - viewport.getBoundingClientRect().top - point.inset
            writeScrollTop(viewport, viewport.scrollTop + offset)
            rememberPosition()
            return
          }
          const fromBottom = Math.max(0, baseline.scrollHeight - baseline.clientHeight - baseline.scrollTop)
          writeScrollTop(viewport, Math.max(0, viewport.scrollHeight - viewport.clientHeight - fromBottom))
          rememberPosition()
          return
        }
      }
      pinToLiveEdge()
    })
    observer.observe(content)
    observer.observe(viewport)
    return () => observer.disconnect()
  }, [pinToLiveEdge, writeScrollTop, rememberPosition, selectionInProgress, attachKey])

  // WebKit moves the viewport off our OWN DOM commits. Re-rendering the reply
  // at the live edge (its speaker button swapped for the playback strip, its
  // prose words wrapped in spans) has been recorded landing the scroller on
  // that reply's TOP — 143px up for a short reply, 2280px for a long one —
  // with scrollHeight and clientHeight unchanged, no input anywhere, no JS
  // scroll call or focus change behind it (traced), and the engine quiet.
  // Chromium never moves. By the time the scroll event fires that is the
  // exact shape of an outside programmatic jump, and classifying it there
  // (a "commit happened recently" window) also swallowed genuine outside
  // scrolls racing transcript churn — a test's scrollIntoView on a request
  // card while the working indicator ticked. So it is caught where it can
  // be told apart: the MutationObserver microtask runs right after the
  // mutating task, before anything else can scroll, and at that point the
  // move is already visible (traced: scrollTop had moved, scrollHeight had
  // not). A size-stable upward displacement seen there, while following
  // with no input behind it, is the browser's reaction to our render: put
  // the viewport straight back before it paints. Attributes are left out on
  // purpose — a class flip that changes layout does so with a size change
  // the pin already covers, and the ones that don't (a word lighting up as
  // it is read) would only churn the callback.
  useEffect(() => {
    const content = contentRef.current
    if (!content || typeof MutationObserver === 'undefined') return
    const observer = new MutationObserver(() => {
      const el = scrollRef.current
      const baseline = baselineRef.current
      if (!el || !baseline || !followingRef.current || glideRef.current) return
      if (
        pointerDownRef.current ||
        touchActiveRef.current ||
        performance.now() - lastInputAtRef.current < INPUT_EVIDENCE_WINDOW_MS
      ) {
        return
      }
      const sizeStable =
        baseline.scrollHeight === el.scrollHeight && baseline.clientHeight === el.clientHeight
      if (!sizeStable || el.scrollTop >= baseline.scrollTop - 1) return
      writeScrollTop(el, Math.min(baseline.scrollTop, liveEdgeTarget(el)))
      rememberPosition()
    })
    observer.observe(content, { subtree: true, childList: true, characterData: true })
    return () => observer.disconnect()
  }, [attachKey, writeScrollTop, rememberPosition])

  // --- Input handlers: where escape and re-engage actually come from. -------

  // A wheel consumed by a nested scrollable (the thinking card's body, a code
  // block) never moves the transcript and must not count; scroll chaining
  // hands the wheel to us only once the inner scroller is at its edge, which
  // the walk below mirrors. An upward wheel releases following before its
  // scroll event can be fought over — unless holdsUpwardEscape says the
  // motion is consumed elsewhere (the message list's new-turn reserve). A
  // downward wheel that will land within the
  // attach range re-engages.
  const handleWheelGesture = useCallback((event: ReactWheelEvent<HTMLDivElement>) => {
    const outer = scrollRef.current
    if (!outer) return
    let node = event.target as HTMLElement | null
    while (node && node !== outer) {
      if (nestedScrollableConsumesWheel(node, event.deltaY)) return
      node = node.parentElement
    }
    lastInputAtRef.current = performance.now()
    if (event.deltaY < 0) {
      cancelGlide()
      if (outer.scrollHeight <= outer.clientHeight + 1) {
        hooksRef.current.onShortListUpward?.(outer)
        return
      }
      if (hooksRef.current.holdsUpwardEscape?.()) return
      if (followingRef.current) releaseFollow()
    } else if (event.deltaY > 0 && !followingRef.current) {
      if (distanceFromBottom(outer) - event.deltaY <= ATTACH_OFFSET_PX) {
        engageFollow('instant')
      }
    }
  }, [cancelGlide, releaseFollow, engageFollow])

  const handleScrollKey = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    const el = scrollRef.current
    if (!el) return
    const upward =
      UPWARD_SCROLL_KEYS.has(event.key) || (event.key === ' ' && event.shiftKey)
    if (el.scrollHeight <= el.clientHeight + 1) {
      if (upward) hooksRef.current.onShortListUpward?.(el)
      return
    }
    lastInputAtRef.current = performance.now()
    if (upward) {
      cancelGlide()
      if (hooksRef.current.holdsUpwardEscape?.()) return
      if (followingRef.current) releaseFollow()
    } else if (event.key === 'End' && !followingRef.current) {
      engageFollow('instant')
    }
  }, [cancelGlide, releaseFollow, engageFollow])

  // When a drag / scrollbar interaction / touch sequence ends, following is
  // derived from where it left the reader — near the live edge means follow.
  const settleInteraction = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    if (distanceFromBottom(el) <= ATTACH_OFFSET_PX) {
      if (!followingRef.current) engageFollow('instant')
      else pinToLiveEdge()
    } else if (followingRef.current) {
      releaseFollow()
    }
  }, [engageFollow, pinToLiveEdge, releaseFollow])

  // Scrollbar interactions emit no wheel/key events — track the held pointer.
  // A press in the scrollbar gutter suspends pinning outright (track clicks
  // page without any pointer motion); a content press only counts once it
  // actually drags, and only a gutter press or a drag leaves input evidence
  // behind (see lastInputAtRef: a bare click must not). A motionless press —
  // or one whose release was swallowed by a native context menu or a focus
  // change — must never own the viewport indefinitely.
  const handlePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    const el = scrollRef.current
    pointerDownRef.current = true
    pointerDragRef.current = false
    pointerDownPosRef.current = { x: event.clientX, y: event.clientY }
    pointerOnScrollbarRef.current =
      !!el &&
      el.clientWidth > 0 &&
      event.clientX >= el.getBoundingClientRect().left + el.clientWidth
    if (pointerOnScrollbarRef.current) {
      lastInputAtRef.current = performance.now()
      cancelGlide()
    }
  }, [cancelGlide])
  useEffect(() => {
    const release = () => {
      const owned = pointerDragRef.current || pointerOnScrollbarRef.current
      pointerDownRef.current = false
      pointerDragRef.current = false
      pointerDownPosRef.current = null
      pointerOnScrollbarRef.current = false
      if (owned) settleInteraction()
    }
    const move = (event: PointerEvent) => {
      if (!pointerDownRef.current || pointerDragRef.current) return
      const start = pointerDownPosRef.current
      if (!start) return
      if (
        Math.abs(event.clientX - start.x) + Math.abs(event.clientY - start.y) <
        POINTER_DRAG_THRESHOLD_PX
      ) {
        return
      }
      pointerDragRef.current = true
      lastInputAtRef.current = performance.now()
      glideRef.current?.cancel()
    }
    window.addEventListener('pointerup', release)
    window.addEventListener('pointercancel', release)
    window.addEventListener('pointermove', move)
    // A native context menu (two-finger tap) or a focus change can swallow the
    // pointerup — without these, the "held pointer" would own the viewport
    // forever and pinning would never resume.
    window.addEventListener('blur', release)
    window.addEventListener('contextmenu', release)
    return () => {
      window.removeEventListener('pointerup', release)
      window.removeEventListener('pointercancel', release)
      window.removeEventListener('pointermove', move)
      window.removeEventListener('blur', release)
      window.removeEventListener('contextmenu', release)
    }
  }, [settleInteraction])

  // Touch: the pan suspends pinning; momentum keeps delivering scroll events
  // after the fingers lift, so the interaction ends only once those go quiet.
  // Escapes still latch mid-gesture through the scroll handler's backstop.
  useEffect(() => {
    scheduleTouchSettleRef.current = () => {
      clearTimeout(touchSettleTimerRef.current)
      touchSettleTimerRef.current = setTimeout(() => {
        touchSettleTimerRef.current = undefined
        touchActiveRef.current = false
        settleInteraction()
      }, TOUCH_SETTLE_MS)
    }
    return () => clearTimeout(touchSettleTimerRef.current)
  }, [settleInteraction])
  const handleTouchStart = useCallback(() => {
    touchActiveRef.current = true
    lastInputAtRef.current = performance.now()
    clearTimeout(touchSettleTimerRef.current)
    touchSettleTimerRef.current = undefined
    cancelGlide()
  }, [cancelGlide])
  const handleTouchMove = useCallback(() => {
    touchActiveRef.current = true
    lastInputAtRef.current = performance.now()
  }, [])
  const handleTouchEnd = useCallback(() => {
    if (!touchActiveRef.current) return
    scheduleTouchSettleRef.current?.()
  }, [])

  return {
    scrollRef,
    contentRef,
    isAtBottom,
    scrollToBottom,
    followingRef,
    glideRef,
    lastInputAtRef,
    writeScrollTop,
    rememberPosition,
    pinToLiveEdge,
    engageFollow,
    releaseFollow,
    selectionInProgress,
    inputBacked,
    interactionOwnsViewport,
    handleScroll,
    handleWheelGesture,
    handlePointerDown,
    handleScrollKey,
    handleTouchStart,
    handleTouchMove,
    handleTouchEnd,
  }
}
