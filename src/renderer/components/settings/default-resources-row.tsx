import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@renderer/components/ui/select'
import { formatResourceSize } from '@renderer/lib/format-resource-level'
import type { ResourceLevel } from '@shared/lib/container/resource-levels'
import { SettingRow } from './setting-row'

const CUSTOM = 'custom'

interface DefaultResourcesRowProps {
  /** The sizes the container runtime lists, as the host app sends them. */
  sizes: readonly ResourceLevel[]
  /** The app-wide limit as the form holds it. */
  cpu: string
  memory: string
  onChange: (cpu: string, memory: string) => void
  disabled?: boolean
}

/**
 * The default resource level: what an agent's container gets unless the agent
 * picks its own level. It is one of the runtime's sizes; a limit saved before
 * that equals none of them stays as "Custom" until a size is picked.
 */
export function DefaultResourcesRow({ sizes, cpu, memory, onChange, disabled }: DefaultResourcesRowProps) {
  const selected = sizes.find((size) => String(size.cpu) === cpu && size.memory === memory)
  const pick = (id: string) => {
    const size = sizes.find((candidate) => candidate.id === id)
    if (size) onChange(String(size.cpu), size.memory)
  }
  return (
    <SettingRow
      name="Default resources"
      help="An agent gets this unless it picks its own level in its settings."
      htmlFor="default-resources"
      right={
        <Select variant="row" value={selected?.id ?? CUSTOM} onValueChange={pick} disabled={disabled}>
          <SelectTrigger id="default-resources">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {!selected && (
              <SelectItem value={CUSTOM}>Custom ({formatResourceSize({ cpu: Number(cpu), memory })})</SelectItem>
            )}
            {sizes.map((size) => (
              <SelectItem key={size.id} value={size.id}>
                {size.label} ({formatResourceSize(size)})
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      }
    >
      {selected?.warning && (
        <p className="mt-2 text-[11px] text-yellow-600 dark:text-yellow-400">{selected.warning}</p>
      )}
    </SettingRow>
  )
}
