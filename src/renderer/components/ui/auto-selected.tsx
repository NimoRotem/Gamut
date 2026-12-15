import type { ReactNode } from 'react'
import { cn } from '@shared/lib/utils/cn'
import { DecidingOutline } from './deciding-outline'

interface AutoSelectedProps {
  /** A decision is being made: a tail runs around the control. */
  deciding: boolean
  /** The control's value was picked for the person: it carries the tag until they pick one themselves. */
  selected: boolean
  children: ReactNode
  className?: string
  tagClassName?: string
  tagTestId?: string
}

/** Around a picker whose value the app may choose: the todo dialog's agent, Agent Home's model. */
export function AutoSelected({ deciding, selected, children, className, tagClassName, tagTestId }: AutoSelectedProps) {
  return (
    <div className={cn('relative inline-flex', className)} aria-busy={deciding}>
      {children}
      <DecidingOutline active={deciding} />
      {selected && (
        <span
          className={cn(
            'pointer-events-none absolute -top-2 left-2 whitespace-nowrap rounded-full border bg-background px-1.5 text-[10px] leading-[14px] text-muted-foreground duration-200 animate-in fade-in motion-reduce:animate-none',
            tagClassName,
          )}
          data-testid={tagTestId}
        >
          Auto selected
        </span>
      )}
    </div>
  )
}
