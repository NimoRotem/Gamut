import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { MESSAGES_PAGE_LIMIT, MESSAGES_PAGE_OLDER_LIMIT } from '@shared/lib/messages-page'
import type { PendingMessage } from './pending-message'
import { landingTop, nextLocateStep, type LocateOutcome } from './locate-message'
import { ATTACH_OFFSET_PX, distanceFromBottom, liveEdgeTarget, prefersReducedMotion, useStickToBottom } from './use-stick-to-bottom'


// On very long threads we render only a trailing window of messages to keep the
// DOM small. Sessions with <= BASE_WINDOW visible items render in full, so small
// and medium threads are completely unaffected. Scrolling near the top reveals
// LOAD_STEP more at a time. The window is a fixed-size tail slice, so while new
// messages stream in at the bottom the oldest rendered ones drop off the top and
// the DOM node count stays flat. The window only grows on an explicit scroll-up
// and is reset when the session changes.
const BASE_WINDOW = MESSAGES_PAGE_LIMIT
const LOAD_STEP = MESSAGES_PAGE_OLDER_LIMIT
const TURN_ANCHOR_TOP = 100


interface MessageListScrollOptions<T extends { id: string }> {
  /** A message to land on, with the index in visibleMessages of the row that carries it (-1 while not loaded). A new id starts a new request. */
  target?: { id: string; index: number }
  onTargetSettled?: (outcome: LocateOutcome) => void
  /** Messages after visibility filtering — what the trailing window slices. */
  visibleMessages: readonly T[]
  /** A new non-queued ghost anchors its turn's reading line (`data-turn-anchor-id`). */
  pendingUserMessages: PendingMessage[] | undefined
  /** Overlaid-footer height. Only re-syncs the reserve on change — the inset element itself is rendered by the caller. */
  bottomInset: number
  /** Older-history paging, driven by scrolling near the top. */
  hasOlder: boolean
  isFetchingOlder: boolean
  fetchOlder: ((onBeforePrepend?: () => void) => Promise<boolean>) | undefined
  /** The scroll container mounts only after these resolve — observers re-attach on them. */
  isLoading: boolean
  error: unknown
  /**
   * Never read — effect dependencies only. Each marks a commit that can change
   * transcript layout, after which the turn reserve must re-sync.
   */
  messages: unknown
  streamingMessage: unknown
  streamingToolUses: unknown
  thinkingBlocks: unknown
  isCompacting: unknown
  pendingRequestCount: unknown
  activeSubagents: unknown
}

/**
 * All scrolling behavior for the message list: live-edge following (the
 * engine in useStickToBottom), the new-turn reading-line reserve, and the
 * windowed rendering of long histories with scroll-anchored older-page
 * loading. The component renders; this hook decides where the viewport is.
 *
 * The returned handlers must all be bound on the scroll container, and the
 * four refs on their respective elements (see MessageList's JSX). Turn-starting
 * ghost wrappers must carry `data-turn-anchor-id={localId}` for the
 * reading-line anchor to find them. The container must keep
 * `overflow-anchor: none` — the browser's own scroll anchoring is otherwise a
 * third scrollTop writer the engine cannot attribute.
 */
export function useMessageListScroll<T extends { id: string }>(options: MessageListScrollOptions<T>) {
  const {
    target,
    onTargetSettled,
    visibleMessages,
    pendingUserMessages,
    bottomInset,
    hasOlder,
    isFetchingOlder,
    fetchOlder,
    isLoading,
    error,
    messages,
    streamingMessage,
    streamingToolUses,
    thinkingBlocks,
    isCompacting,
    pendingRequestCount,
    activeSubagents,
  } = options

  const contentBodyRef = useRef<HTMLDivElement>(null)
  const bottomSpacerRef = useRef<HTMLDivElement>(null)
  const bottomSpacerHeightRef = useRef(0)
  const anchoredTurnRef = useRef<{
    localId: string
    /** Server id adopted at materialization — the persisted row carries it as the anchor tag after the ghost unmounts. */
    uuid?: string
    scrollTop: number
    /** The anchor element's document top at capture; re-measured every reserve sync to catch above-anchor layout shifts. */
    anchorTop: number
  } | null>(null)

  // How many trailing (visible) messages to render. Grows on scroll-up and while
  // the user is scrolled up during streaming. Starts at BASE_WINDOW; the component
  // is keyed by sessionId at its mount site, so a switched session remounts fresh.
  const [windowSize, setWindowSize] = useState(BASE_WINDOW)
  // Scroll height captured just before a scroll-up expansion, used to re-anchor the
  // viewport after the larger slice renders so the content under the user doesn't jump.
  const prevScrollHeightRef = useRef<number | null>(null)

  const setBottomSpacerHeight = useCallback((height: number) => {
    const spacer = bottomSpacerRef.current
    if (!spacer) return
    const nextHeight = Math.max(0, Math.ceil(height))
    bottomSpacerHeightRef.current = nextHeight
    spacer.style.height = `${nextHeight}px`
    spacer.hidden = nextHeight === 0
  }, [])

  const loadedCount = visibleMessages.length
  const failedAtCountRef = useRef<number | null>(null)
  const loadAboveRef = useRef<(el: HTMLDivElement) => void>(() => {})
  const loadAboveIfShortRef = useRef<(el: HTMLDivElement) => void>(() => {})
  // The scroll container mounts only after the loading/error states resolve.
  const attachKey = useMemo(() => ({ isLoading, error }), [isLoading, error])
  const {
    scrollRef,
    contentRef,
    isAtBottom,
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
  } = useStickToBottom({
    readingRowSelector: '[data-message-id]',
    attachKey,
    onUserScrollUp: (_el, upwardDelta) => {
      // Blank reserve is one-way. When the reader moves upward, consume the
      // same number of pixels from the spacer. The new scroll position
      // becomes the reserve's live edge, so that discarded blank area cannot
      // be revisited — and the re-based target keeps the reader "at the
      // bottom", so eating never disengages following by itself.
      const anchoredTurn = anchoredTurnRef.current
      if (anchoredTurn && bottomSpacerHeightRef.current > 0) {
        const discard = Math.min(upwardDelta, bottomSpacerHeightRef.current)
        const remainingSpacer = bottomSpacerHeightRef.current - discard
        anchoredTurn.scrollTop = Math.max(0, anchoredTurn.scrollTop - discard)
        setBottomSpacerHeight(remainingSpacer)
        if (remainingSpacer === 0) anchoredTurnRef.current = null
      }
    },
    onUserScrollDown: (el) => {
      // Reaching the actual live edge through a user scroll is an explicit
      // trip to the bottom: retire the reserve so its blank room doesn't
      // keep the streamed content away from the reader.
      if (anchoredTurnRef.current && distanceFromBottom(el) <= 1) {
        anchoredTurnRef.current = null
        setBottomSpacerHeight(0)
      }
    },
    onScroll: (el, inputBacked) => {
      if (el.scrollTop < 200 && (inputBacked || failedAtCountRef.current !== loadedCount)) loadAboveRef.current(el)
    },
    onShortListUpward: (el) => {
      failedAtCountRef.current = null
      loadAboveIfShortRef.current(el)
    },
    // While the reserve holds, upward motion eats the spacer instead (the
    // scroll handler re-bases the reading line onto the reader).
    holdsUpwardEscape: () => !!anchoredTurnRef.current && bottomSpacerHeightRef.current > 0,
    onResize: (viewport) => loadAboveIfShortRef.current(viewport),
  })

  // Visible messages the trailing window slices. Derived values in the
  // component still compute over the FULL message list, so turn boundaries /
  // elapsed times / etc. stay correct even when their anchor message is
  // outside the rendered window.
  const windowedMessages = useMemo(
    () => visibleMessages.slice(-windowSize),
    [visibleMessages, windowSize]
  )
  const hiddenCount = visibleMessages.length - windowedMessages.length

  // Keep the rendered range anchored at the top while the user is scrolled up.
  // The window is a trailing slice, so when new messages are persisted it would
  // normally drop the same number off the top — shifting the content the user is
  // reading (overflow-anchor is disabled, so nothing compensates). Growing the
  // window by exactly that delta keeps the same first rendered item; the new
  // messages just append below, off-screen. When pinned to the bottom we leave the
  // window alone so the slice slides and the DOM stays bounded.
  const prevVisibleLenRef = useRef(visibleMessages.length)
  useLayoutEffect(() => {
    const grown = visibleMessages.length - prevVisibleLenRef.current
    prevVisibleLenRef.current = visibleMessages.length
    // Grow while the reader is away from the live edge (escaped), during the
    // new-turn reserve, or when an older-page prepend is landing (a pending
    // scroll capture marks that) — so the rows the user is reading keep their
    // position instead of sliding off the trailing window.
    if (
      grown > 0 &&
      (!followingRef.current || anchoredTurnRef.current || prevScrollHeightRef.current != null)
    ) {
      setWindowSize((n) => n + grown)
    }
  }, [visibleMessages, followingRef])

  // Keep the newly-sent turn fixed at its reading line while the response uses
  // up the reserved room below it. The spacer inflates scrollHeight so that the
  // reading line IS the live-edge target: from the engine's perspective the
  // reader simply sits at the bottom, and content growth paired with an equal
  // spacer shrink is a net-zero resize — no motion. Once the reserve reaches
  // zero the anchor retires and real growth resumes normal following.
  const syncTurnReserve = useCallback(() => {
    const el = scrollRef.current
    const anchoredTurn = anchoredTurnRef.current
    if (!el || !anchoredTurn) return
    // Two layout artifacts around materialization and turn end displace the
    // reading line in a single frame, and both land while the send trip
    // glide owns the viewport (so the pin cannot cover them). Correct them
    // here — this sync runs in the same layout effect as the content commit,
    // before paint.
    const mayAdjustViewport =
      followingRef.current && !interactionOwnsViewport() && !selectionInProgress()
    // Content mounting ABOVE the anchor (a finished turn's summary header)
    // slides the reading line down the document while the stored coordinates
    // stay put. Move the coordinates with the re-measured element — otherwise
    // the spacer math below shrinks the reserve by the same amount — and
    // carry the viewport along so the line keeps its place on screen.
    // During the ghost→persisted handover both forms can briefly carry the
    // anchor tag, and the ghost's emptied wrapper lingers at the OLD
    // position — measuring it reads zero drift while the real row mounted
    // lower. Prefer the last tagged element that actually has height.
    const findAnchor = (id: string) => {
      const matches = contentBodyRef.current?.querySelectorAll<HTMLElement>(
        `[data-turn-anchor-id="${CSS.escape(id)}"]`,
      )
      if (!matches?.length) return null
      for (let i = matches.length - 1; i >= 0; i--) {
        if (matches[i].getBoundingClientRect().height > 0) return matches[i]
      }
      return matches[0]
    }
    const anchorEl =
      (anchoredTurn.uuid ? findAnchor(anchoredTurn.uuid) : null) ??
      findAnchor(anchoredTurn.localId)
    if (anchorEl) {
      const anchorTop =
        anchorEl.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop
      const drift = anchorTop - anchoredTurn.anchorTop
      if (Math.abs(drift) > 1) {
        anchoredTurn.anchorTop = anchorTop
        anchoredTurn.scrollTop = Math.max(0, anchorTop - TURN_ANCHOR_TOP)
        if (mayAdjustViewport) {
          writeScrollTop(el, Math.min(Math.max(0, el.scrollTop + drift), liveEdgeTarget(el)))
          rememberPosition()
        }
      }
    }
    const naturalScrollHeight = el.scrollHeight - bottomSpacerHeightRef.current
    const requiredSpacer = Math.max(
      0,
      anchoredTurn.scrollTop + el.clientHeight - naturalScrollHeight,
    )
    setBottomSpacerHeight(requiredSpacer)
    // The response now fills the viewport. Retire the special turn state so
    // long-thread windowing can return to its bounded trailing slice.
    if (requiredSpacer === 0) {
      anchoredTurnRef.current = null
      return
    }
    // A transient content shrink during the reserve hold (a working indicator
    // swapping forms, a streamed block replaced by its shorter persisted copy)
    // clamps scrollTop below the reading line for the instant before the
    // spacer write above re-inflates the scroll range — and nothing else moves
    // it back until content grows again, so the held turn would visibly sag.
    // The anchored reading line IS the live-edge target while the reserve
    // holds. With no input evidence and no glide in flight the sag can only
    // be such an artifact: snap it closed here, in the same layout pass, so
    // it never paints. Otherwise the pin covers it with its own guards.
    const glide = glideRef.current
    if (mayAdjustViewport && glide?.top != null && el.scrollTop < glide.top - 1) {
      // A transient unmount dip (a streamed block swapped for its persisted
      // row) clamped the viewport below a mid-flight glide's own last write.
      // The spacer write above has just re-inflated the scroll range — put
      // the viewport straight back so the dip never paints; the glide then
      // resumes from where it actually was.
      writeScrollTop(el, Math.min(glide.top, liveEdgeTarget(el)))
      rememberPosition()
    } else if (mayAdjustViewport && !inputBacked() && !glide) {
      const target = liveEdgeTarget(el)
      if (el.scrollTop < target) {
        writeScrollTop(el, target)
        rememberPosition()
      }
    } else {
      pinToLiveEdge()
    }
  }, [setBottomSpacerHeight, pinToLiveEdge, rememberPosition, selectionInProgress, writeScrollTop, followingRef, glideRef, interactionOwnsViewport, inputBacked])

  const locateRef = useRef<{ id: string; startedAt: number } | null>(null)
  const lastTargetIdRef = useRef<string | undefined>(undefined)

  // Keep the reader's content in place when an older page prepends. Skipped while
  // following at the bottom, where the window doesn't grow and nothing would consume it.
  const capturePrepend = useCallback(() => {
    const viewport = scrollRef.current
    if (viewport && (!followingRef.current || viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight > 100)) {
      prevScrollHeightRef.current = viewport.scrollHeight
    }
  }, [followingRef, scrollRef])

  // Near the top: reveal the next local chunk, or fetch the next API page.
  // prevScrollHeightRef is only set when we know the DOM will grow (local
  // expand, or fetchOlder about to prepend) so a failed/empty fetch cannot wedge.
  // A failed or empty page is not asked for again at the same message count.
  const loadAbove = useCallback((el: HTMLDivElement) => {
    if (prevScrollHeightRef.current != null) return
    if (hiddenCount > 0) {
      prevScrollHeightRef.current = el.scrollHeight
      setWindowSize((n) => n + LOAD_STEP)
    } else if (hasOlder && !isFetchingOlder && fetchOlder) {
      void fetchOlder(capturePrepend).then((added) => { failedAtCountRef.current = added ? null : loadedCount })
    }
  }, [hiddenCount, hasOlder, isFetchingOlder, fetchOlder, capturePrepend, loadedCount])
  // A list too short to scroll never reaches handleScroll's near-top load.
  // Locating a message owns paging.
  const loadAboveIfShort = useCallback((el: HTMLDivElement) => {
    if (failedAtCountRef.current === loadedCount || locateRef.current || el.clientHeight === 0 || el.scrollHeight > el.clientHeight) return
    loadAbove(el)
  }, [loadAbove, loadedCount])
  useLayoutEffect(() => {
    loadAboveRef.current = loadAbove
  }, [loadAbove])

  // After a scroll-up expansion adds older messages above the viewport, restore the
  // scroll position so the content the user was reading stays put (no jump).
  // Deps are [windowSize] ONLY: when a prepend lands the anchor effect grows
  // windowSize in the same commit, so this fires exactly when the rows mount.
  // A visibleMessages.length dep would consume the guard one commit early
  // (data grows, window unchanged, delta 0) and leave the mount uncompensated.
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (el && prevScrollHeightRef.current != null) {
      el.scrollTop += el.scrollHeight - prevScrollHeightRef.current
      prevScrollHeightRef.current = null
      rememberPosition()
    }
  }, [windowSize, rememberPosition, scrollRef])

  // Land on a target message. Runs after the initial pin and the prepend
  // anchoring, so a loaded target is in place at first paint.
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    if (target?.id !== lastTargetIdRef.current) {
      lastTargetIdRef.current = target?.id
      locateRef.current = target ? { id: target.id, startedAt: performance.now() } : null
    }
    const locate = locateRef.current
    if (!locate || !target) return
    const settle = (outcome: LocateOutcome) => {
      locateRef.current = null
      onTargetSettled?.(outcome)
    }
    if (lastInputAtRef.current > locate.startedAt) return settle('stopped')
    const step = nextLocateStep({
      rendered: target.index >= 0 && target.index >= visibleMessages.length - windowSize,
      loaded: target.index >= 0,
      hasOlder,
      isFetchingOlder,
    })
    if (step === 'grow') setWindowSize(visibleMessages.length - target.index)
    else if (step === 'fetch') {
      // A page that adds nothing (failed, or history rewritten) ends the request.
      void fetchOlder?.(capturePrepend).then((added) => { if (!added && locateRef.current === locate) settle('stopped') })
    } else if (step === 'stop') settle('stopped')
    else if (step === 'place') {
      // The row at the target's index, not the target's id: a send delivered
      // inside another send's entry has no row under its own id.
      const row = contentBodyRef.current?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(visibleMessages[target.index].id)}"]`)
      if (!row) return settle('stopped')
      glideRef.current?.cancel()
      const rowBox = row.getBoundingClientRect()
      const top = rowBox.top - el.getBoundingClientRect().top + el.scrollTop
      writeScrollTop(el, landingTop(top, rowBox.height, el.clientHeight - bottomInset))
      // Landing leaves the live edge only when there is thread below the
      // landing. A message on the last screen (or a thread that fits the view)
      // lands at the edge: the reader has not gone anywhere, so following
      // holds and no "Scroll to bottom" is offered with nothing to scroll to.
      // The same distance re-engages following for a reader's own scroll.
      if (distanceFromBottom(el) <= ATTACH_OFFSET_PX) engageFollow('instant')
      else releaseFollow()
      rememberPosition()
      settle('landed')
    }
  }, [target, isFetchingOlder, visibleMessages, windowSize, hasOlder, onTargetSettled, fetchOlder, capturePrepend, releaseFollow, engageFollow, writeScrollTop, bottomInset, rememberPosition, scrollRef, glideRef, lastInputAtRef])

  useLayoutEffect(() => {
    loadAboveIfShortRef.current = loadAboveIfShort
  }, [loadAboveIfShort])
  // Passive, so it runs after the prepend restore (windowSize), the locate step and useMessages' mount reset.
  useEffect(() => {
    if (scrollRef.current) loadAboveIfShort(scrollRef.current)
  }, [loadAboveIfShort, windowSize, scrollRef])

  const scrollToBottom = useCallback(() => {
    // Drop the turn reserve first so the trip's target is the true live edge,
    // not the blank reading-line reserve.
    anchoredTurnRef.current = null
    setBottomSpacerHeight(0)
    engageFollow('glide')
  }, [setBottomSpacerHeight, engageFollow])

  // Detect actual sends by id (rather than list length, since materialization
  // can remove one ghost as another arrives). A turn-starting send gets a
  // stable reading line 100px from the viewport top; queued mid-turn sends
  // retain the regular live-edge behavior.
  const seenPendingIdsRef = useRef(new Set<string>())
  useLayoutEffect(() => {
    const seen = seenPendingIdsRef.current
    let hasNewSend = false
    let newestTurnStart: PendingMessage | undefined
    for (const pending of pendingUserMessages ?? []) {
      if (!seen.has(pending.localId)) {
        seen.add(pending.localId)
        hasNewSend = true
        if (!pending.queued) newestTurnStart = pending
      }
    }

    if (hasNewSend) {
      if (newestTurnStart) {
        const viewport = scrollRef.current
        const anchor = Array.from(
          contentBodyRef.current?.querySelectorAll<HTMLElement>('[data-turn-anchor-id]') ?? [],
        ).find((element) => element.dataset.turnAnchorId === newestTurnStart.localId)

        if (viewport && anchor) {
          const anchorTop =
            anchor.getBoundingClientRect().top -
            viewport.getBoundingClientRect().top +
            viewport.scrollTop
          anchoredTurnRef.current = {
            localId: newestTurnStart.localId,
            scrollTop: Math.max(0, anchorTop - TURN_ANCHOR_TOP),
            anchorTop,
          }
        } else {
          anchoredTurnRef.current = null
          setBottomSpacerHeight(0)
        }
      } else {
        anchoredTurnRef.current = null
        setBottomSpacerHeight(0)
      }

      // A send always returns the reader to the thread: re-engage following
      // and travel to the new turn's reading line (the spacer inflates
      // scrollHeight so the live-edge target IS that line). Order differs by
      // mode: the instant write needs the spacer sized first, while the
      // glide must claim the viewport before the reserve sync — its pin
      // would otherwise jump the trip's starting point.
      if (prefersReducedMotion()) {
        syncTurnReserve()
        engageFollow('instant')
      } else {
        engageFollow('glide')
        syncTurnReserve()
      }
      return
    }

    // Materialization renames the anchor: the ghost wrapper (tagged with the
    // localId) unmounts and the persisted row (tagged with the server id)
    // takes over as the element the reserve sync re-measures against.
    const anchored = anchoredTurnRef.current
    if (anchored && !anchored.uuid) {
      const match = (pendingUserMessages ?? []).find((p) => p.localId === anchored.localId)
      if (match?.uuid) anchored.uuid = match.uuid
    }

    syncTurnReserve()
  }, [
    messages,
    pendingUserMessages,
    streamingMessage,
    streamingToolUses,
    thinkingBlocks,
    isCompacting,
    pendingRequestCount,
    activeSubagents,
    syncTurnReserve,
    setBottomSpacerHeight,
    engageFollow,
    bottomInset,
    scrollRef,
  ])

  // Markdown, images, and expanded tool cards can change height without a
  // message-state update — and the spacer math depends on the viewport's
  // clientHeight, so window resizes matter too. Feed both through the same
  // reserve calculation so they cannot make the anchored turn jump.
  useEffect(() => {
    const content = contentBodyRef.current
    const viewport = scrollRef.current
    if (!content || !viewport || typeof ResizeObserver === 'undefined') return
    let frameId = 0
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frameId)
      frameId = requestAnimationFrame(syncTurnReserve)
    })
    observer.observe(content)
    observer.observe(viewport)
    return () => {
      cancelAnimationFrame(frameId)
      observer.disconnect()
    }
  }, [syncTurnReserve, isLoading, error, scrollRef])

  return {
    scrollRef,
    contentRef,
    contentBodyRef,
    bottomSpacerRef,
    isAtBottom,
    scrollToBottom,
    windowedMessages,
    hiddenCount,
    handleScroll,
    handleWheelGesture,
    handlePointerDown,
    handleScrollKey,
    handleTouchStart,
    handleTouchMove,
    handleTouchEnd,
  }
}
