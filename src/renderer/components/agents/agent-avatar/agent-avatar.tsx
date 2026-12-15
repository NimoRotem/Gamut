import type { ApiAgent } from '@shared/lib/types/api'
import { avatarSource, type AvatarSource } from './avatar-source'
import { useAvatarAddons } from './avatar-addons'
import type { AvatarAddon } from './avatar-addon-art'
import { OrbAvatar, type AvatarMotionState } from './orb-avatar'

export type { AvatarMotionState } from './orb-avatar'

// FNV-1a followed by MurmurHash3's finaliser spreads similar slugs across
// gaze angles and accessory variants.
function hashSeed(seed: string): number {
  let h = 2166136261
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i)
    h = Math.imul(h, 16777619) >>> 0
  }
  h ^= h >>> 16
  h = Math.imul(h, 0x85ebca6b) >>> 0
  h ^= h >>> 13
  h = Math.imul(h, 0xc2b2ae35) >>> 0
  h ^= h >>> 16
  return h >>> 0
}

/** An orb's resting gaze, degrees (0 = right): stable per seed, any direction. */
export function orbRestingPhi(seed: string): number {
  return (hashSeed(`${seed}:gaze`) % 300) - 240
}

interface AvatarViewProps {
  /** Diameter in px. */
  size?: number
  state?: AvatarMotionState
  /** Follow the cursor: `true` anywhere in the window, or a selector for an ancestor region to follow within. */
  followPointer?: boolean | string
  /** Roll the face round the rim as the nearest element matching this selector scrolls. */
  rollWithScroll?: string
  /** Hold the state's still frame. */
  still?: boolean
  /** Off, only the body is drawn: the outer shape without its inner face. */
  showsFace?: boolean
  className?: string
}

/**
 * An agent's persisted colour and shape. `state` drives motion (typing dots while
 * working, knocking while awaiting input, and so on). Decorative — status text
 * elsewhere carries the accessible status, since motion alone isn't one.
 */
export function AgentAvatar({ agent, size = 20, ...rest }: {
  agent: Pick<ApiAgent, 'slug' | 'avatar' | 'teamBrain' | 'teamBrainSettingUp'>
} & AvatarViewProps) {
  const { pack, enabled } = useAvatarAddons()
  if (!agent.avatar) return null
  // The slug survives renames. Include the pack so agents that match this season can differ next time.
  const addon = enabled && pack && size >= 28 && rest.showsFace !== false && !agent.teamBrain && !agent.teamBrainSettingUp
    ? pack.variants[hashSeed(`${pack.id}:${agent.slug}`) % pack.variants.length]
    : undefined
  return <AvatarView source={avatarSource(agent.avatar)} restingPhi={orbRestingPhi(agent.slug)} size={size} addon={addon} {...rest} />
}

/** Draws an avatar source. */
export function AvatarView({
  source,
  restingPhi = -90,
  size = 20,
  ...rest
}: { source: AvatarSource; restingPhi?: number; addon?: AvatarAddon } & AvatarViewProps) {
  return <OrbAvatar orb={source.orb} shape={source.shape} diameter={size} restingPhi={restingPhi} {...rest} />
}

/**
 * An agent's orb as its outer shape alone, still, in its colours and without
 * its face: a ghost to keep behind the orb's other forms (voice mode's
 * working dots), as on the iOS call screen.
 */
export function AgentOrbSilhouette({ agent, size, className }: { agent: Pick<ApiAgent, 'slug' | 'avatar'>; size: number; className?: string }) {
  return <AgentAvatar agent={agent} size={size} state="idle" still showsFace={false} className={className} />
}
