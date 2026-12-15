import { z } from 'zod'

export const slackThreadEntries = z.array(z.union([
  z.string(),
  z.object({ threadKey: z.string(), receiptThread: z.literal(true) }).strict(),
]))

export type SlackThreadEntry = z.infer<typeof slackThreadEntries>[number]
