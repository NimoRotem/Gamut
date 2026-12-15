import { MAX_PRESENCE_BATCH_SIZE, presenceBatchResponseSchema } from '@shared/lib/presence/presence-schema'
import { createAgentBatchLoader } from './agent-batch-loader'

export const loadAgentPresence = createAgentBatchLoader({
  url: '/api/agents/presence/batch',
  maxSize: MAX_PRESENCE_BATCH_SIZE,
  error: 'Could not load who is here',
  schema: presenceBatchResponseSchema,
  select: result => result.status === 200 ? result.here : undefined,
})
