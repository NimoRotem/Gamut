import { useEffect, useRef, type MutableRefObject, type ReactNode } from 'react'
import { AgentMembersPane } from './agent-members-pane'
import { CREATE_STEP_FADE_MASK, CREATE_STEP_LIST_TOP_SPACE } from './create-agent-layout'

/**
 * The create flow's last step, in Cloud: who else gets this agent. The same
 * members pane the Share popover has (people only: there is nothing to
 * publish or export before setup ends), laid out for a page. An invite goes
 * out when it is made, so a teammate is in the list as soon as they have
 * access; anyone still only picked goes out with Done (`invitePendingRef`).
 */
export function AgentTeammatesStep({ header, agentSlug, invitePendingRef }: {
  header: ReactNode
  agentSlug: string
  invitePendingRef: MutableRefObject<(() => Promise<boolean>) | null>
}) {
  // The step is one field and its results: typing goes there on arrival.
  const inputRef = useRef<HTMLInputElement>(null)
  useEffect(() => { inputRef.current?.focus({ preventScroll: true }) }, [])

  return (
    // The add-ons step's scroller: 8px either side for focus rings at the
    // column's edge, and edges that fade (CREATE_STEP_FADE_MASK) once a long
    // list of teammates runs under Back and Done.
    <div className="-mx-2 h-full overflow-y-auto px-2" style={{ maskImage: CREATE_STEP_FADE_MASK, WebkitMaskImage: CREATE_STEP_FADE_MASK }} data-testid="agent-teammates-step">
      <div aria-hidden className="shrink-0" style={{ height: CREATE_STEP_LIST_TOP_SPACE }} />
      <div className="flex w-full flex-col pb-8">
        {header}
        <AgentMembersPane agentSlug={agentSlug} size="page" inputRef={inputRef} invitePendingRef={invitePendingRef} />
      </div>
    </div>
  )
}
