import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { apiFetch } from '@renderer/lib/api'
import type { VoiceProvider } from '@shared/lib/voice/provider-types'
import type { VoiceConnectionSave, VoiceConnectionView, VoiceConnectionsResponse } from '@shared/lib/voice/connection-types'

export const VOICE_CONNECTIONS_QUERY_KEY = ['voice-connections']

/** Settings → Voice's connections (admin only): what each can take now, and where its key comes from. */
export function useVoiceConnections({ enabled = true }: { enabled?: boolean } = {}) {
  return useQuery<VoiceConnectionsResponse>({
    queryKey: VOICE_CONNECTIONS_QUERY_KEY,
    enabled,
    queryFn: async () => {
      const res = await apiFetch('/api/voice/connections')
      if (!res.ok) throw new Error(`Voice connections could not be loaded (${res.status}).`)
      return res.json() as Promise<VoiceConnectionsResponse>
    },
  })
}

/**
 * Save one connection's settings. The host checks them first (a new key is
 * tried with the vendor); a refusal rejects with the host's own message.
 */
export function useSaveVoiceConnection() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async ({ id, save }: { id: VoiceProvider; save: VoiceConnectionSave }) => {
      const res = await apiFetch(`/api/voice/connections/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(save),
      })
      const body = await res.json().catch(() => null) as (VoiceConnectionView & { error?: string }) | null
      if (!res.ok) throw new Error(body?.error ?? `Could not save the connection (${res.status}).`)
      return body as VoiceConnectionView
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: VOICE_CONNECTIONS_QUERY_KEY })
      // What members can use (dictation, voices) and the settings' key status follow the save.
      void queryClient.invalidateQueries({ queryKey: ['voice-configured'] })
      void queryClient.invalidateQueries({ queryKey: ['settings'] })
    },
  })
}
