import { createContext, useContext, useMemo, type ReactNode } from 'react'
import { format } from 'date-fns'
import { useMinuteClock } from '@renderer/hooks/use-minute-clock'
import type { AvatarAddon } from './avatar-addon-art'

interface AvatarAddonPack {
  id: string
  /** Inclusive local calendar dates, YYYY-MM-DD. First matching pack wins. */
  from: string
  to: string
  variants: readonly AvatarAddon[]
}

function bothSides(...items: AvatarAddon['item'][]): AvatarAddon[] {
  return items.flatMap((item): AvatarAddon[] => [{ item, side: 'left' }, { item, side: 'right' }])
}

const packs: readonly AvatarAddonPack[] = [
  {
    id: 'holidays',
    from: '2026-12-01',
    to: '2026-12-27',
    variants: bothSides('santa', 'beanie', 'carrot', 'antlers'),
  },
  {
    id: 'new-year',
    from: '2026-12-28',
    to: '2027-01-02',
    variants: bothSides('year2027', 'party', 'crown', 'topHat'),
  },
]

export function avatarAddonPack(date: Date) {
  const day = format(date, 'yyyy-MM-dd')
  return packs.find(pack => pack.from <= day && day <= pack.to)
}

interface AvatarAddons {
  pack?: AvatarAddonPack
  enabled: boolean
}

const AvatarAddonsContext = createContext<AvatarAddons>({ enabled: false })

// Subscribe once. Clock ticks only reach avatars when the active pack changes.
export function AvatarAddonsProvider({ enabled, children }: { enabled: boolean | undefined; children: ReactNode }) {
  useMinuteClock()
  // A missing preference means settings are loading or the server predates the
  // switch. Only offer decorations where the user can turn them off.
  const pack = enabled === undefined ? undefined : avatarAddonPack(new Date())
  const value = useMemo(() => ({ pack, enabled: enabled === true }), [pack, enabled])
  return <AvatarAddonsContext.Provider value={value}>{children}</AvatarAddonsContext.Provider>
}

export function useAvatarAddons() {
  return useContext(AvatarAddonsContext)
}
