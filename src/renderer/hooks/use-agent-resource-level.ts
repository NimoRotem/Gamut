import { apiFetch } from '@renderer/lib/api'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import type { AgentResourceLevelResponse } from '@shared/lib/container/resource-levels'

const queryKey = (agentSlug: string) => ['agent-resource-level', agentSlug]

export function useAgentResourceLevel(agentSlug: string, enabled = true) {
  return useQuery<AgentResourceLevelResponse>({
    queryKey: queryKey(agentSlug),
    queryFn: async () => {
      const res = await apiFetch(`/api/agents/${agentSlug}/resource-level`)
      if (!res.ok) throw new Error('Failed to fetch the agent resource level')
      return res.json()
    },
    enabled: !!agentSlug && enabled,
  })
}

/** Pick a level by its id. The PUT answers as the GET does, so its response is the refresh. */
export function useUpdateAgentResourceLevel(agentSlug: string) {
  const queryClient = useQueryClient()
  return useMutation<AgentResourceLevelResponse, Error, string>({
    mutationFn: async (levelId) => {
      const res = await apiFetch(`/api/agents/${agentSlug}/resource-level`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ levelId }),
      })
      if (!res.ok) {
        const payload = await res.json().catch(() => null) as { error?: string } | null
        throw new Error(payload?.error || 'Failed to update the agent resource level')
      }
      return res.json()
    },
    onSuccess: (data) => {
      queryClient.setQueryData<AgentResourceLevelResponse>(queryKey(agentSlug), data)
    },
  })
}
