import { AgentFace } from '@renderer/components/agents/agent-face'
import type { MemberAgent } from '@shared/lib/types/agent-sharing'
import { cn } from '@shared/lib/utils/cn'
import type { UserSummary } from '@shared/lib/user-profile-schema'
import { UserAvatar } from '@renderer/components/ui/user-avatar'

const SIZES = {
  sm: { face: 18, count: 19, overlap: 8, gap: 0.5, overlapClass: '-ml-2', countText: 'text-[8px]' },
  md: { face: 24, count: 24, overlap: 10, gap: 1.5, overlapClass: '-ml-2.5', countText: 'text-[10px]' },
  // A message sender's avatar, for the typing bubble. A shallower overlap than
  // the smaller sizes: at this size the initials are read.
  lg: { face: 28, count: 28, overlap: 6, gap: 1.5, overlapClass: '-ml-1.5', countText: 'text-[11px]' },
} as const

/**
 * What a face says about its person or agent in the place the stack stands
 * for. `here` has it open now; `away` took part and is not here. A stack that
 * says neither (a member list) leaves its faces `plain`.
 */
export type AvatarFaceKind = 'plain' | 'here' | 'away'

/**
 * How a face of each kind is drawn: the one place to change it. Today: here
 * in full color, away faded. Lists that repeat the stack's faces use it too,
 * so a person looks the same in both.
 */
export const AVATAR_FACE_KIND_CLASS: Record<AvatarFaceKind, string> = {
  plain: '',
  here: '',
  away: 'opacity-40',
}

type StackAgent = Pick<MemberAgent, 'slug' | 'avatar'>

// Cut out the next circle so any surface shows through between faces.
function cutout(face: number, overlap: number, next: number, gap: number) {
  const radius = next / 2 + gap
  return { maskImage: `radial-gradient(circle at ${face - overlap + next / 2}px 50%, transparent ${radius}px, #000 ${radius + 0.5}px)` }
}

/**
 * Overlapping faces, cut out rather than ringed so any row fill shows
 * between them. Decorative: the caller names the people.
 */
export function UserAvatarStack({ users, agents = [], presentPeopleFirst = false, count = users.length + agents.length, maxFaces = 4, size = 'sm', kindOf, className, overflowClassName, overflowTestId }: {
  /** At least the faces to show; more are ignored. */
  users: readonly UserSummary[]
  agents?: readonly StackAgent[]
  /** Keep waiting agents after everyone currently viewing the place. */
  presentPeopleFirst?: boolean
  /** Everyone the stack stands for, when that is more than the supplied faces. */
  count?: number
  /** Total circle limit, including the "+N" circle when not everyone fits. */
  maxFaces?: number
  size?: keyof typeof SIZES
  /**
   * The kind of each face, by a person's id or an agent's slug. Given, the
   * faces that are here come first, so they are the last to fall into the
   * overflow circle. Omitted, every face is plain.
   */
  kindOf?: (face: { userId: string } | { agentSlug: string }) => AvatarFaceKind
  className?: string
  /** The overflow circle's fill and text colour, to suit the surface. */
  overflowClassName?: string
  overflowTestId?: string
}) {
  const circleLimit = Math.max(1, maxFaces)
  const v = SIZES[size]
  const limit = count > circleLimit ? circleLimit - 1 : circleLimit
  const everyone: { face: UserSummary | StackAgent; kind: AvatarFaceKind }[] = []
  const kind = (face: UserSummary | StackAgent): AvatarFaceKind =>
    kindOf ? kindOf('slug' in face ? { agentSlug: face.slug } : { userId: face.id }) : 'plain'
  for (let i = 0; i < Math.max(users.length, agents.length); i++) {
    if (users[i]) everyone.push({ face: users[i], kind: kind(users[i]) })
    if (agents[i]) everyone.push({ face: agents[i], kind: kind(agents[i]) })
  }
  const here = everyone.filter(entry => entry.kind === 'here')
  if (presentPeopleFirst) here.sort((a, b) => Number('slug' in a.face) - Number('slug' in b.face))
  const faces = [...here, ...everyone.filter(entry => entry.kind !== 'here')].slice(0, limit)
  // Everyone the stack stands for and does not draw.
  const hidden = count - faces.length
  const moreInWords = faces.length > 0 ? `${hidden} more` : undefined
  return (
    <span aria-hidden="true" className={cn('pointer-events-none flex items-center', className)}>
      {faces.map(({ face, kind }, i) => {
        const overlap = cn(v.overlapClass, 'first:ml-0', AVATAR_FACE_KIND_CLASS[kind])
        const next = i < faces.length - 1 ? v.face : hidden > 0 ? v.count : 0
        const style = next ? cutout(v.face, v.overlap, next, v.gap) : undefined
        return 'slug' in face
          ? <AgentFace key={`agent:${face.slug}`} agent={face} size={v.face} className={overlap} style={style} />
          : <UserAvatar key={face.id} user={face} size={v.face} className={overlap} style={style} />
      })}
      {/* When the faces don't fit, the last circle says how many are not
          drawn, with a plus sign: a bare total after four faces read as that
          many more. Its tooltip says it in words; it takes the pointer for
          that, which the faces leave to the row. With no face drawn at all (a
          caller that has the count before the people, or one circle of room)
          nothing comes before it to be "more" than, so it is the bare count
          and has no tooltip. It stretches into a pill past two characters,
          keeping its round left end under the cut-out. */}
      {hidden > 0 && (
        <span
          className={cn('pointer-events-auto relative first:ml-0 inline-flex shrink-0 items-center justify-center rounded-full px-[3px] font-medium leading-none tabular-nums', v.overlapClass, v.countText, overflowClassName ?? 'bg-muted text-foreground')}
          style={{ minWidth: v.count, height: v.count }}
          title={moreInWords}
          aria-label={moreInWords}
          data-testid={overflowTestId}
        >{faces.length > 0 ? `+${hidden}` : hidden}</span>
      )}
    </span>
  )
}
