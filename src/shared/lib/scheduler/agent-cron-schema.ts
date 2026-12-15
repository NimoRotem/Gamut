import { z } from 'zod'

export const AGENT_CRON_TASK_TYPE = 'agent.cron'

/** One schedule's local wakeup: which schedule, and the occurrence it was set for. */
export const agentCronPayloadSchema = z.object({
  scheduleId: z.string(),
  scheduledFor: z.number(),
})
export type AgentCronPayload = z.infer<typeof agentCronPayloadSchema>

export function agentCronJobId(scheduleId: string): string {
  return `cron:${scheduleId}`
}

/**
 * How long an overdue session wake keeps retrying (via its wakeup)
 * before being marked failed. Unlike regular one-shot tasks, a wake may be
 * days in the making — a transient failure at fire time (runtime restarting,
 * machine waking from sleep) must not permanently kill it. A session wait's
 * notice that cannot go retries as long.
 */
export const WAKE_RETRY_WINDOW_MS = 6 * 60 * 60 * 1000
