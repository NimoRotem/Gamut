import { useState } from 'react'
import { ImageOff } from 'lucide-react'
import { cn } from '@shared/lib/utils/cn'
import { openableProps } from '@renderer/lib/openable'

const THUMB_BOX = 'float-left mb-1 mr-3 mt-1 size-24'

interface LoadingImageProps {
  /** Ready for an <img> src: a data: URL, or a URL that is fetched. */
  src: string
  /** Fetched rather than inline: only a fetched image has a gap worth covering, or a URL a retry can bust. */
  isRef: boolean
  alt: string
  /** Intrinsic pixel size when known, so the box is held before the bytes arrive. */
  width?: number
  height?: number
  /** A picture in a reply: drawn as a plain reply image is, its row height set by CSS (globals.css). A
   * thumbnail is a small square beside its list item's text. */
  variant?: 'reply' | 'thumb'
  /** Opens the picture's file. The failed state never opens, so its Retry stays a plain button. */
  onOpen?: () => void
}

/** A fetched or inline image with its loading and failure states.
 *
 * An <img> error event carries no reason: offline, a 5xx, a decode failure and
 * an actually-deleted image all arrive the same way. So the failure state says
 * only that it didn't load and offers a retry, rather than asserting the image
 * no longer exists.
 *
 * Spans throughout, since Markdown draws an image inside a paragraph. */
export function LoadingImage({ src, isRef, alt, width, height, variant, onOpen }: LoadingImageProps) {
  const [failed, setFailed] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [attempt, setAttempt] = useState(0)

  if (failed) {
    const retry = (
      <button
        type="button"
        onClick={(event) => {
          // Inside a linked picture, Retry is not a click on the link.
          event.preventDefault()
          event.stopPropagation()
          setFailed(false)
          setLoaded(false)
          setAttempt((n) => n + 1)
        }}
        className="underline underline-offset-2 hover:text-foreground transition-colors"
      >
        Retry
      </button>
    )
    const box = 'rounded-item border border-dashed border-border/70 text-xs text-muted-foreground'
    // A thumbnail keeps its square, so the item's text stays beside it.
    if (variant === 'thumb') {
      return (
        <span role="status" aria-live="polite" className={cn(THUMB_BOX, box, 'flex flex-col items-center justify-center gap-1')}>
          <ImageOff className="h-3.5 w-3.5 shrink-0" />
          <span className="sr-only">Couldn&apos;t load image</span>
          {retry}
        </span>
      )
    }
    return (
      <span role="status" aria-live="polite" className={cn(box, 'flex items-center gap-2 px-3 py-2', variant && 'w-fit whitespace-nowrap')}>
        <ImageOff className="h-3.5 w-3.5 shrink-0" />
        <span>Couldn&apos;t load image</span>
        {retry}
      </span>
    )
  }

  // Cache-busting is for the fetched kind only: a query suffix on a data: URL
  // becomes part of the base64 payload and breaks an image that was fine. An
  // inline retry is just a remount, which `key` below already forces.
  const url = isRef && attempt > 0 ? `${src}${src.includes('?') ? '&' : '?'}retry=${attempt}` : src

  const pending = isRef && !loaded
  const sized = width !== undefined && height !== undefined

  return (
    <span
      {...(onOpen && openableProps(onOpen, { stopPropagation: true }))}
      data-picture-frame={variant === 'reply' ? '' : undefined}
      data-pending={variant === 'reply' && pending ? '' : undefined}
      className={cn(
        'relative block overflow-hidden',
        variant === 'reply' ? cn('mb-1 max-w-full rounded-card', pending ? 'w-full' : 'w-fit') : 'rounded-item border',
        variant === 'thumb' && THUMB_BOX,
        onOpen && 'cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
      )}
      style={
        sized
          ? // The exact box, held from first paint: the width the image will
            // actually occupy, and its own aspect ratio for the height. Without
            // this the element is a 2px sliver until the bytes land and then
            // displaces everything below it.
            { width, maxWidth: '100%', aspectRatio: `${width} / ${height}` }
          : // Nothing to go on — reserve enough that the frame doesn't collapse.
            { minHeight: pending && variant !== 'thumb' ? '8rem' : undefined }
      }
    >
      {pending && <span className="absolute inset-0 block animate-pulse bg-primary/10" />}
      <img
        key={attempt}
        src={url}
        alt={alt}
        {...(sized ? { width, height } : {})}
        loading="lazy"
        decoding="async"
        onLoad={() => setLoaded(true)}
        onError={() => setFailed(true)}
        className={cn(
          'block max-w-full',
          sized ? 'h-full w-full' : 'h-auto',
          // Held invisible rather than unmounted, so the browser is actually
          // fetching it while the skeleton shows.
          pending && 'opacity-0',
          variant && 'not-prose',
          // A portrait stays within a screen. A landscape picture is width-bound before it gets here.
          variant === 'reply' && 'max-h-[30rem] w-auto',
          variant === 'thumb' && 'size-full object-cover',
        )}
      />
    </span>
  )
}
