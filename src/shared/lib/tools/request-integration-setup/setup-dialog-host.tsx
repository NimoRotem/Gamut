import { createContext, useContext, useState, type ReactNode } from 'react'
import { ChannelSetupDialog, type ChannelSetupTarget } from '@renderer/components/agent-integrations/channel-setup-dialog'
import { useAgentIntegrations } from '@renderer/hooks/use-agent-integrations'

interface OpenSetup {
  target: ChannelSetupTarget
  prefill?: Record<string, string>
}

const OpenSetupContext = createContext<((setup: OpenSetup) => void) | null>(null)

/**
 * Holds a setup opened from a request card. Connecting answers the request,
 * which removes the card, while some providers still have steps after Connect.
 */
export function IntegrationSetupDialogHost({ agentSlug, children }: { agentSlug: string; children: ReactNode }) {
  const [setup, setSetup] = useState<OpenSetup | null>(null)
  const { data: integrations } = useAgentIntegrations(setup ? agentSlug : null)
  return <OpenSetupContext.Provider value={setSetup}>
    {children}
    {setup && <ChannelSetupDialog agentSlug={agentSlug} target={setup.target} integrations={integrations} initial={setup.prefill} defer={false}
      onClose={() => setSetup(current => current === setup ? null : current)} />}
  </OpenSetupContext.Provider>
}

export function useOpenIntegrationSetup() {
  const open = useContext(OpenSetupContext)
  if (!open) throw new Error('IntegrationSetupDialogHost missing')
  return open
}
