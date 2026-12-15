import { ArrowDown } from 'lucide-react'

/** The pill a scrolled-up reader uses to return to the live edge. Place it in a `relative` box around the scroll container. */
export function ScrollToBottomButton({ onClick, bottomInset = 0 }: { onClick: () => void; bottomInset?: number }) {
  return (
    <button
      onClick={onClick}
      className="absolute bottom-4 left-1/2 -translate-x-1/2 z-10 flex items-center gap-1.5 rounded-full bg-primary text-primary-foreground px-3 py-1.5 text-xs font-medium shadow-lg hover:bg-primary/90 transition-opacity cursor-pointer"
      style={bottomInset > 0 ? { bottom: bottomInset + 16 } : undefined}
    >
      <ArrowDown className="h-3.5 w-3.5" />
      Scroll to bottom
    </button>
  )
}
