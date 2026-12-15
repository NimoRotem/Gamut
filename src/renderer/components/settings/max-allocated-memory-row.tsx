import { buttonVariants } from '@renderer/components/ui/button'
import { GIB, type CapacityManagement } from '@shared/lib/container/resource-levels'
import { SettingRow } from './setting-row'

interface MaxAllocatedMemoryRowProps {
  memoryBytes: number
  /** Where the limit is changed: the host app names the place and the link. */
  manage: CapacityManagement
}

/**
 * The memory all of a runtime's containers share, for a runtime that sets it
 * outside this app (Docker Desktop): the value as read, and the way to where
 * it is changed.
 */
export function MaxAllocatedMemoryRow({ memoryBytes, manage }: MaxAllocatedMemoryRowProps) {
  return (
    <SettingRow
      name="Max allocated memory"
      status={manage.hint}
      right={
        <>
          <span className="text-xs text-muted-foreground" data-testid="max-allocated-memory-value">
            {Math.round(memoryBytes / GIB)} GB
          </span>
          <a
            className={buttonVariants({ variant: 'soft', size: 'sm' })}
            href={manage.url}
            onClick={(event) => {
              // The desktop app opens the link through the main process; a browser follows it itself.
              if (window.electronAPI) {
                event.preventDefault()
                void window.electronAPI.openExternal(manage.url)
              }
            }}
          >
            {manage.label}
          </a>
        </>
      }
    />
  )
}
