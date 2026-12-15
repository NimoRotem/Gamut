import { Check } from 'lucide-react'
import { PickerTrigger } from '@renderer/components/ui/picker-trigger'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Separator } from '@renderer/components/ui/separator'
import { cn } from '@shared/lib/utils/cn'
import { useUser } from '@renderer/context/user-context'
import { useAgentResourceLevel, useUpdateAgentResourceLevel } from '@renderer/hooks/use-agent-resource-level'
import type { ResourceLevel } from '@shared/lib/container/resource-levels'
import { formatResourceSize } from '@renderer/lib/format-resource-level'
import { useHomeCardLook } from './home-collapsible'

const LABEL = 'Resources'
const TEST_ID = 'home-resource-level'

function tierLabel(level: ResourceLevel, levels: ResourceLevel[]) {
  if (level.id === 'default') return 'Default'
  const sameSize = levels.filter((other) => other.cpu === level.cpu && other.memory === level.memory)
  if (sameSize.length === 1) return undefined
  if (level.instance && sameSize.every((other) => other === level || other.instance !== level.instance)) return level.instance
  return sameSize.length === 2 && sameSize[0].id === 'default' ? 'Fixed' : level.id
}

/**
 * The agent's resource level: the CPU and memory its container starts with,
 * as a line item in the HomeExtras preferences card. The host app sends the
 * levels of the container runtime in use and the warning for each; this only
 * shows them. Only the agent's owners see the row, since only they may change
 * it, and it is left out where the runtime has no level to pick besides its
 * default.
 */
export function HomeResourceLevel({ agentSlug }: { agentSlug: string }) {
  const look = useHomeCardLook()
  const { canAdminAgent } = useUser()
  const isOwner = canAdminAgent(agentSlug)
  const { data } = useAgentResourceLevel(agentSlug, isOwner)
  const update = useUpdateAgentResourceLevel(agentSlug)
  if (!isOwner || !data || data.levels.length < 2) return null

  const defaultLevel = data.levels[0]
  const selected = data.levels.find((level) => level.id === data.levelId) ?? defaultLevel
  const label = tierLabel(selected, data.levels)
  const triggerLabel = label ? `${label} (${formatResourceSize(selected)})` : formatResourceSize(selected)

  return (
    <div className="flex items-center justify-between gap-2 py-2 px-4" data-testid={`${TEST_ID}-card`}>
      <span className={look.label}>{LABEL}</span>
      <Popover>
        <PopoverTrigger asChild>
          <PickerTrigger
            type="button"
            variant={look.grouped ? 'row' : 'outline'}
            disabled={update.isPending}
            className={look.grouped ? look.value : 'min-w-0 justify-between'}
            aria-label={`${LABEL}: ${triggerLabel}. Click to change.`}
            data-testid={`${TEST_ID}-trigger`}
          >
            <span className="truncate">{triggerLabel}</span>
          </PickerTrigger>
        </PopoverTrigger>
        <PopoverContent
          className="flex w-64 flex-col px-1 py-2"
          align="end"
          collisionPadding={8}
          onOpenAutoFocus={(e) => e.preventDefault()}
        >
          <div className="flex flex-col" role="listbox" aria-label={LABEL}>
            {data.levels.map((level) => {
              const tier = tierLabel(level, data.levels)
              const isSelected = level.id === data.levelId
              return (
                <button
                  key={level.id}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  disabled={update.isPending}
                  onClick={() => { if (!isSelected) update.mutate(level.id) }}
                  data-testid={`${TEST_ID}-option-${level.id}`}
                  className={cn(
                    'flex flex-col gap-0.5 rounded-item px-2 py-1.5 text-left text-xs hover:bg-accent hover:text-accent-foreground',
                    isSelected ? 'text-foreground' : 'text-muted-foreground'
                  )}
                >
                  <span className="flex w-full items-center gap-2 whitespace-nowrap">
                    <span className="shrink-0">{formatResourceSize(level)}</span>
                    <span className="ml-auto flex min-w-0 items-center gap-2 text-muted-foreground">
                      {tier && <span className="truncate" title={tier}>{tier}</span>}
                      {level.extraCost && <span className="truncate tabular-nums" title={level.extraCost}>{level.extraCost}</span>}
                    </span>
                    <Check className={cn('h-3.5 w-3.5 shrink-0', !isSelected && 'invisible')} aria-hidden="true" />
                  </span>
                  {level.warning && (
                    <span className="text-[11px] text-yellow-600 dark:text-yellow-400" data-testid={`${TEST_ID}-warning-${level.id}`}>
                      {level.warning}
                    </span>
                  )}
                </button>
              )
            })}
          </div>
          <Separator className="my-2 bg-border/50" />
          <p className="px-2 py-1 text-xs text-muted-foreground">Applies when the agent next starts.</p>
        </PopoverContent>
      </Popover>
    </div>
  )
}
