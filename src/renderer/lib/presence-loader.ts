import type { QueryClient } from '@tanstack/react-query'
import { MAX_PRESENCE_BATCH_SIZE, presenceBatchResponseSchema } from '@shared/lib/presence/presence-schema'
import { createAgentBatchLoader } from './agent-batch-loader'

const loadBatch = createAgentBatchLoader({
  url: '/api/agents/presence/batch',
  maxSize: MAX_PRESENCE_BATCH_SIZE,
  error: 'Could not load who is here',
  schema: presenceBatchResponseSchema,
  select: result => result.status === 200 ? result.here : undefined,
})

export function loadAgentPresence(client: QueryClient, agentSlug: string, signal: AbortSignal) {
  // Polls and queued moves share this read. A hung request must let Query retry.
  return loadBatch(client, agentSlug, AbortSignal.any([signal, AbortSignal.timeout(10_000)]))
}
