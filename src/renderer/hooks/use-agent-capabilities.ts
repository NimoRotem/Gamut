import { apiFetch } from '@renderer/lib/api'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import type {
  AgentCapabilityOverride,
  AgentCapabilityOverridePatch,
  AgentCapabilitySettings,
} from '@shared/lib/config/capability-policy-schema'

export interface AgentCapabilitiesResponse {
  global: AgentCapabilitySettings
  override: AgentCapabilityOverride
  effective: AgentCapabilitySettings
}

const queryKey = (agentSlug: string) => ['agent-capabilities', agentSlug]

export function useAgentCapabilities(agentSlug: string, enabled = true) {
  return useQuery<AgentCapabilitiesResponse>({
    queryKey: queryKey(agentSlug),
    queryFn: async () => {
      const res = await apiFetch(`/api/agents/${agentSlug}/capabilities`)
      if (!res.ok) throw new Error('Failed to fetch agent launch policies')
      return res.json()
    },
    enabled: !!agentSlug && enabled,
  })
}

export function useUpdateAgentCapabilities(agentSlug: string) {
  const queryClient = useQueryClient()
  return useMutation<AgentCapabilitiesResponse, Error, AgentCapabilityOverridePatch>({
    mutationFn: async (patch) => {
      const res = await apiFetch(`/api/agents/${agentSlug}/capabilities`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      })
      if (!res.ok) {
        const payload = await res.json().catch(() => null) as { error?: string } | null
        throw new Error(payload?.error || 'Failed to update agent launch policies')
      }
      return res.json()
    },
    onSuccess: (data) => {
      queryClient.setQueryData<AgentCapabilitiesResponse>(queryKey(agentSlug), data)
    },
  })
}
