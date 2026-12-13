import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useAgents, useStopAgent } from './use-agents'

/**
 * Stop every agent whose container runs, through the sidebar's own stop, then
 * ask again whether any still run. Reads the full agent list, so it also stops
 * the Team Brain agent, which the agent lists hide and no page can stop.
 */
export function useStopRunningAgents() {
  const { data: agents = [] } = useAgents()
  const stopAgent = useStopAgent()
  const queryClient = useQueryClient()
  const [isStopping, setIsStopping] = useState(false)

  // A failed stop leaves its agent running, so the lock and this button stay.
  const stopAll = async () => {
    setIsStopping(true)
    const running = agents.filter((a) => a.status === 'running')
    await Promise.allSettled(running.map((a) => stopAgent.mutateAsync(a.slug)))
    await queryClient.invalidateQueries({ queryKey: ['settings', 'running-agents'] })
    setIsStopping(false)
  }

  return { stopAll, isStopping }
}
