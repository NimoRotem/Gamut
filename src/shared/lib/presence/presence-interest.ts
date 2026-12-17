import { z } from 'zod'
import { appState, defineTopic, digestKeyPart } from '@shared/lib/app-state'
import { background } from '@shared/lib/background'
import { presenceLocationAgent, type PresenceReport } from './presence-schema'

// A routing hint for one login and tab. It never authorizes a read or goes to SSE.
export const interestSchema = z.object({
  type: z.literal('presence_interest'),
  agent: z.string().min(1).max(255).nullable(),
  sequence: z.number().int().nonnegative(),
  until: z.number().int(),
})
const topic = defineTopic({ name: 'events:presence:interest', schema: interestSchema })

export function interestChannel(user: string, login: string, tab: string) {
  return topic.channel(digestKeyPart(JSON.stringify([user, login, tab])))
}

export function announceInterest(user: string, login: string, report: PresenceReport, until: number) {
  if (report.sequence === undefined) return
  const channel = interestChannel(user, login, report.tabId)
  const agent = report.state === 'here' ? presenceLocationAgent(report.location) : null
  background(appState().publish(channel, { type: 'presence_interest', agent, sequence: report.sequence, until }),
    { name: 'presence.interest' })
}
