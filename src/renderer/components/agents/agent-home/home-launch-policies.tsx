import { Check, RotateCcw } from 'lucide-react'
import { PickerTrigger } from '@renderer/components/ui/picker-trigger'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Separator } from '@renderer/components/ui/separator'
import { cn } from '@shared/lib/utils/cn'
import { useUser } from '@renderer/context/user-context'
import { useAgentCapabilities, useUpdateAgentCapabilities } from '@renderer/hooks/use-agent-capabilities'
import type { CapabilityPolicy } from '@shared/lib/config/capability-policy-schema'
import { useHomeCardLook } from './home-collapsible'

const POLICY_LABELS: Record<CapabilityPolicy, string> = { allow: 'Allow', review: 'Review', block: 'Block' }
const POLICIES = Object.keys(POLICY_LABELS) as CapabilityPolicy[]

/**
 * The agent's own launch policies for subagents and workflows, as line items in
 * the HomeExtras preferences card. Unset follows the global policy in Settings;
 * only the agent's owners see the rows, since only they may change them.
 */
export function HomeLaunchPolicies({ agentSlug }: { agentSlug: string }) {
  const { canAdminAgent } = useUser()
  const isOwner = canAdminAgent(agentSlug)
  const { data } = useAgentCapabilities(agentSlug, isOwner)
  const update = useUpdateAgentCapabilities(agentSlug)
  if (!isOwner || !data) return null

  return (
    <>
      {(['subagents', 'workflows'] as const).map((capability) => (
        <PolicyRow
          key={capability}
          label={capability === 'subagents' ? 'Subagents' : 'Workflows'}
          testId={`home-capability-${capability}`}
          value={data.override[capability]}
          globalValue={data.global[capability]}
          disabled={update.isPending}
          onChange={(policy) => update.mutate({ [capability]: policy })}
        />
      ))}
    </>
  )
}

interface PolicyRowProps {
  label: string
  testId: string
  /** The agent's own override; undefined = following the global policy. */
  value: CapabilityPolicy | undefined
  globalValue: CapabilityPolicy
  disabled?: boolean
  /** A policy sets the override; null clears it back to the global policy. */
  onChange: (policy: CapabilityPolicy | null) => void
}

function PolicyRow({ label, testId, value, globalValue, disabled, onChange }: PolicyRowProps) {
  const look = useHomeCardLook()
  const isOverride = value !== undefined
  const triggerLabel = POLICY_LABELS[value ?? globalValue]

  return (
    <div className="flex items-center justify-between gap-2 py-2 px-4" data-testid={`${testId}-card`}>
      <span className={look.label}>{label}</span>
      <Popover>
        <PopoverTrigger asChild>
          <PickerTrigger
            type="button"
            variant={look.grouped ? 'row' : 'outline'}
            disabled={disabled}
            className={look.grouped ? look.value : 'w-20 justify-between'}
            aria-label={`${label}: ${triggerLabel}. Click to change.`}
            data-testid={`${testId}-trigger`}
          >
            <span className="truncate">{triggerLabel}</span>
          </PickerTrigger>
        </PopoverTrigger>
        <PopoverContent
          className="flex w-56 flex-col px-1 py-2"
          align="end"
          collisionPadding={8}
          onOpenAutoFocus={(e) => e.preventDefault()}
        >
          <div className="flex flex-col" role="listbox" aria-label={label}>
            {POLICIES.map((policy) => {
              const isSelected = isOverride && policy === value
              return (
                <button
                  key={policy}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  onClick={() => onChange(policy)}
                  data-testid={`${testId}-option-${policy}`}
                  className={cn(
                    'flex items-center justify-between gap-2 rounded-item px-2 py-1.5 text-left text-xs hover:bg-accent hover:text-accent-foreground',
                    isSelected ? 'text-foreground' : 'text-muted-foreground'
                  )}
                >
                  <span>{POLICY_LABELS[policy]}</span>
                  {isSelected && <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
                </button>
              )
            })}
          </div>
          <Separator className="my-2 bg-border/50" />
          <button
            type="button"
            disabled={!isOverride}
            onClick={() => onChange(null)}
            data-testid={`${testId}-global-default`}
            className="flex min-w-0 items-center gap-1.5 rounded-item px-2 py-1 text-left text-xs text-muted-foreground enabled:hover:bg-accent enabled:hover:text-foreground disabled:opacity-50"
          >
            <RotateCcw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">Reset to Global Default ({POLICY_LABELS[globalValue]})</span>
          </button>
        </PopoverContent>
      </Popover>
    </div>
  )
}
