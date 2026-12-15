import { MAX_AGENT_MEMBERS_BATCH_SIZE, agentMembersBatchResponseSchema } from '@shared/lib/agent-members-schema'
import { createAgentBatchLoader } from './agent-batch-loader'

export const loadAgentMembers = createAgentBatchLoader({
  url: '/api/agents/members/batch',
  maxSize: MAX_AGENT_MEMBERS_BATCH_SIZE,
  error: 'Could not load members',
  schema: agentMembersBatchResponseSchema,
  select: result => result.status === 200 ? result.members : undefined,
})
