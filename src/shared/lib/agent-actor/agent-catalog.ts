/**
 * Which agents exist and what they are called: the `agents` table, and the
 * slug minting and resolution that go with it. Host level, like the
 * container host — an actor is about one agent, and this is about the set.
 *
 * A local agent's workspace is a directory under the agents data directory.
 * The table is filled from those directories once, by the data migration
 * that runs when the database is opened (`db/data-migrations`), and from then
 * on the table is the authority: a directory placed or removed by hand while
 * the app runs is not picked up. A row placed elsewhere is the only record of
 * its workspace handle.
 */
import { agentReference } from './agent-reference'
import { releaseAgentHandle } from './registry'
import { randomUUID } from 'node:crypto'
import { batch } from '@shared/lib/db/batch'
import { agentCreationReceiptSchema } from '@shared/lib/app-records/record-schemas'
import { serializeRecordValue } from '@shared/lib/app-records/records'
import { and, desc, eq, inArray } from 'drizzle-orm'
import { db } from '@shared/lib/db'
import { inList } from '@shared/lib/db/bound-parameters'
import { agentAcl, agents as agentRows, appRecords, type AgentRow } from '@shared/lib/db/schema'
import { agentAvatarSchema } from '@shared/lib/types/agent-avatar'
import { randomAgentAvatar } from './agent-avatar'
import { AGENT_ID_LENGTH, directoryExists, getAgentDir } from '@shared/lib/utils/file-storage'
import { LOCAL_RUNTIME } from './agent-directories'
import type { AgentCatalog, AgentIdentityChanges, AgentReference, AgentSlug } from './types'
import type { AgentRole } from '@shared/lib/types/agent'

// Built on first use rather than at import: suites that stub file-storage
// with a few names load this module through the auth middleware.
let mintedIdPattern: RegExp | undefined
function isMintedSlug(value: string): boolean {
  mintedIdPattern ??= new RegExp(`^[a-z0-9]{${AGENT_ID_LENGTH}}$`)
  return mintedIdPattern.test(value)
}

/**
 * Path-safety gate for any externally-supplied agent identifier. Display
 * slugs only ever contain [a-z0-9-] and minted slugs [a-z0-9], so a
 * legitimate input never contains anything else. Rejecting everything else
 * also forbids '/', '.', and therefore '..' path traversal.
 */
const SAFE_AGENT_INPUT_RE = /^[a-z0-9-]+$/

function randomSlug(length: number): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789'
  let result = ''
  for (let i = 0; i < length; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length))
  }
  return result
}

function toReference(row: AgentRow): AgentReference {
  return agentReference({
    slug: row.slug,
    name: row.name,
    avatar: agentAvatarSchema.parse({ color: row.avatarColor, shape: row.avatarShape }),
    ...(row.description === null ? {} : { description: row.description }),
    createdAt: row.createdAt,
    placement: { runtime: row.runtime, workspaceHandle: row.workspaceHandle },
  })
}

// An exact match is a bare minted slug or a legacy compound folder name. Otherwise the slug is the
// final hyphen-delimited segment (minted slugs have no hyphen); the prefix is decorative. A display
// slug looks up both forms in one query, and the exact match wins: the slugs come back in that order.
function slugsNamedBy(input: string): string[] {
  if (!input || !SAFE_AGENT_INPUT_RE.test(input)) return []
  const candidate = input.slice(input.lastIndexOf('-') + 1)
  return candidate === input || !isMintedSlug(candidate) ? [input] : [input, candidate]
}

function firstNamed<T>(slugs: readonly string[], rows: readonly T[], slugOf: (row: T) => string): T | undefined {
  for (const slug of slugs) {
    const row = rows.find((candidate) => slugOf(candidate) === slug)
    if (row !== undefined) return row
  }
  return undefined
}

/**
 * `agents.resolveRecord()` and one user's role on the agent it finds, in
 * one statement: the request path reads both on every agent route, and the role
 * is keyed on the slug the resolution produces. `role` is null when the user has
 * no `agent_acl` row for the agent; the result is null when no agent is named.
 */
export async function resolveAgentRecordWithRole(input: string, userId: string): Promise<{ agent: AgentReference; role: AgentRole | null } | null> {
  const slugs = slugsNamedBy(input)
  if (slugs.length === 0) return null
  // At most one role row per agent: agent_acl is unique on (user_id, agent_slug).
  const rows = await db
    .select({ agent: agentRows, role: agentAcl.role })
    .from(agentRows)
    .leftJoin(agentAcl, and(eq(agentAcl.agentSlug, agentRows.slug), eq(agentAcl.userId, userId)))
    .where(slugs.length === 1 ? eq(agentRows.slug, slugs[0]) : inArray(agentRows.slug, slugs))
    .all()
  const row = firstNamed(slugs, rows, (candidate) => candidate.agent.slug)
  return row === undefined ? null : { agent: toReference(row.agent), role: row.role }
}

/**
 * Which of these slugs are agents. The slugs travel as one JSON array read
 * with `json_each`, not as an `IN (?, ?, …)` list: Cloudflare D1 allows 100
 * bound parameters per statement, and a display slug names two candidates.
 * Exported for the test that pins the parameter count.
 */
export function existingAgentSlugsQuery(slugs: readonly string[]) {
  return db
    .select({ slug: agentRows.slug })
    .from(agentRows)
    .where(inList(agentRows.slug, slugs))
}

/**
 * `agents.resolve()` for many inputs, in one statement however many
 * there are: each input, in the order first given, with the slug `resolve()`
 * gives it or null. No statement when no input could name an agent.
 */
export async function resolveAgentSlugs(inputs: readonly string[]): Promise<Map<string, AgentSlug | null>> {
  const named = new Map(inputs.map((input) => [input, slugsNamedBy(input)]))
  const candidates = [...new Set([...named.values()].flat())]
  const rows = candidates.length === 0 ? [] : await existingAgentSlugsQuery(candidates).all()
  const existing = new Set(rows.map((row) => row.slug))
  // The exact match wins over the final segment, as in resolve(): the candidates are in that order.
  return new Map([...named].map(([input, slugs]) => [input, slugs.find((slug) => existing.has(slug)) ?? null]))
}

export function createAgentCatalog(): AgentCatalog {
  const rowFor = async (slug: AgentSlug): Promise<AgentRow | undefined> =>
    db.select().from(agentRows).where(eq(agentRows.slug, slug)).get()

  const get = async (slug: AgentSlug) => {
    const row = await rowFor(slug)
    return row === undefined ? null : toReference(row)
  }

  const resolveRow = async (input: string): Promise<AgentRow | undefined> => {
    const slugs = slugsNamedBy(input)
    if (slugs.length === 0) return undefined
    if (slugs.length === 1) return rowFor(slugs[0])
    const rows = await db.select().from(agentRows).where(inArray(agentRows.slug, slugs)).all()
    return firstNamed(slugs, rows, (row) => row.slug)
  }

  const list = async (): Promise<AgentReference[]> =>
    (await db.select().from(agentRows).orderBy(desc(agentRows.createdAt), agentRows.slug).all()).map(toReference)

  const mint = async (): Promise<AgentSlug> => {
    // Checked against the table and against every directory, legacy folders
    // included, so a slug never collides with a workspace the table does not
    // know.
    const maxAttempts = 10
    for (let i = 0; i < maxAttempts; i++) {
      const slug = randomSlug(AGENT_ID_LENGTH)
      if ((await rowFor(slug)) === undefined && !(await directoryExists(getAgentDir(slug)))) {
        return slug
      }
    }
    // Fallback: timestamp + random, still a bare [a-z0-9] string.
    return `${Date.now().toString(36)}${randomSlug(4)}`
  }

  return {
    list,
    get,
    require: async (slug) => {
      const agent = await get(slug)
      if (!agent) throw new Error(`Agent not found: ${slug}`)
      return agent
    },
    getMany: async (slugs) => {
      if (slugs.length === 0) return []
      const rows = await db
        .select()
        .from(agentRows)
        .where(inList(agentRows.slug, slugs))
        .orderBy(desc(agentRows.createdAt), agentRows.slug)
        .all()
      return rows.map(toReference)
    },
    exists: async (slug) => (await rowFor(slug)) !== undefined,
    mint,
    insert: async ({ slug, name, description, avatar: chosen, createdAt }, request) => {
      const avatar = chosen ? agentAvatarSchema.parse(chosen) : randomAgentAvatar()
      const insertAgent = db.insert(agentRows).values({
        slug,
        name,
        avatarColor: avatar.color,
        avatarShape: avatar.shape,
        description: description ?? null,
        createdAt,
        runtime: LOCAL_RUNTIME,
        workspaceHandle: null,
      })
      if (request) {
        const { receiptKey, ownerId } = request
        await batch([
          db.insert(appRecords).values({
            key: receiptKey,
            value: serializeRecordValue(receiptKey, { slug, ready: false }, agentCreationReceiptSchema),
            revision: 1, updatedAt: createdAt,
          }),
          insertAgent,
          ...(ownerId ? [db.insert(agentAcl).values({ id: randomUUID(), userId: ownerId, agentSlug: slug, role: 'owner', createdAt })] : []),
        ])
      } else {
        await insertAgent.run()
      }
      return toReference((await rowFor(slug))!)
    },
    update: async (slug, changes: AgentIdentityChanges) => {
      const values: Partial<AgentRow> = {}
      if (changes.name !== undefined) values.name = changes.name
      if (changes.description !== undefined) values.description = changes.description
      if (changes.avatar !== undefined) {
        const avatar = agentAvatarSchema.parse(changes.avatar)
        values.avatarColor = avatar.color
        values.avatarShape = avatar.shape
      }
      if (Object.keys(values).length > 0) {
        await db.update(agentRows).set(values).where(eq(agentRows.slug, slug)).run()
      }
      const row = await rowFor(slug)
      return row === undefined ? null : toReference(row)
    },
    resourceLevel: async (slug) => {
      const row = await db.select({ resourceLevel: agentRows.resourceLevel }).from(agentRows).where(eq(agentRows.slug, slug)).get()
      return row?.resourceLevel ?? null
    },
    setResourceLevel: async (slug, levelId) => {
      await db.update(agentRows).set({ resourceLevel: levelId }).where(eq(agentRows.slug, slug)).run()
    },
    resolve: async (input) => (await resolveRow(input))?.slug ?? null,
    resolveMany: async (inputs) => {
      const named = new Map(inputs.map((input) => [input, slugsNamedBy(input)]))
      const slugs = [...new Set([...named.values()].flat())]
      const rows = slugs.length ? await db.select().from(agentRows).where(inList(agentRows.slug, slugs)).all() : []
      const references = new Map(rows.map((row) => [row.slug, toReference(row)]))
      return new Map([...named].map(([input, candidates]) => [
        input, candidates.map((slug) => references.get(slug)).find((agent) => agent !== undefined) ?? null,
      ]))
    },
    resolveRecord: async (input) => {
      const row = await resolveRow(input)
      return row === undefined ? null : toReference(row)
    },
    remove: async (slug) => {
      await db.delete(agentRows).where(eq(agentRows.slug, slug)).run()
      await releaseAgentHandle(slug)
    },
  }
}

export const agents: AgentCatalog = createAgentCatalog()
