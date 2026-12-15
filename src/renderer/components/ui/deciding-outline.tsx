import { useEffect, useState, type CSSProperties } from 'react'

/** Matches the opacity transition of `.deciding-outline` in globals.css. */
const FADE_OUT_MS = 450
/** The tail's length, as a percentage of the way around. */
const TAIL = 42
/** SVG cannot fade a stroke along its path, so the tail is faint strokes of rising length that share a head. */
const STROKES = Array.from({ length: 28 }, (_, i) => (TAIL * (i + 1)) / 28)

/**
 * A gray tail that runs around the edge of the control it is placed in (a
 * `relative` box the control fills) while a decision about it is being made.
 * An answer takes about 0.3 s, so it fades out over the answer, not before it.
 */
export function DecidingOutline({ active }: { active: boolean }) {
  // Removed once faded: a loop nobody can see still costs frames.
  const [shown, setShown] = useState(active)
  useEffect(() => {
    if (active) {
      setShown(true)
      return
    }
    const timer = window.setTimeout(() => setShown(false), FADE_OUT_MS)
    return () => window.clearTimeout(timer)
  }, [active])
  if (!active && !shown) return null
  return (
    <svg className="deciding-outline" data-active={active} data-testid="deciding-outline" aria-hidden="true">
      {STROKES.map((length) => (
        <rect key={length} pathLength={100} style={{ '--tail': `${length}px` } as CSSProperties} />
      ))}
    </svg>
  )
}
