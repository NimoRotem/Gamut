import { useState } from 'react'
import { Button } from '@renderer/components/ui/button'
import { integrationSetupProviders } from './setup-providers'
import { IntegrationStatusCard } from './integration-status-card'
import { IntegrationSettingsCard } from './integration-settings-card'
import { DetailCard } from '@renderer/components/triggers/detail-card'
import { IntegrationModelEffort } from './integration-settings-controls'
import { ProvisionedAppCard } from './provisioned-app-card'
import { setupUnfinished, type PublicAgentIntegration } from '@shared/lib/agent-integrations/public'
import { ChannelSetupDialog } from './channel-setup-dialog'

export interface AgentIntegrationSidePanelProps {
  integration: PublicAgentIntegration
  canManage: boolean
  /** Telegram owner: can gate new conversations behind approval. */
  canManageAccess: boolean
  /** Live connection state from the integration status poll. */
  connected?: boolean
}

export function AgentIntegrationSidePanel({ integration, canManage, canManageAccess, connected }: AgentIntegrationSidePanelProps) {
  const provider = integrationSetupProviders.find(provider => provider.slug === integration.provider)
  const ConnectionSettings = provider?.ConnectionSettings
  const unfinished = setupUnfinished(integration)
  // Held here, not in the card: the setup's last step shows after the card goes away.
  const [finishing, setFinishing] = useState(false)
  return (
    <div className="space-y-3">
      {canManage && unfinished && provider && <FinishSetupCard label={provider.label} onFinish={() => setFinishing(true)} />}
      {finishing && provider && <ChannelSetupDialog agentSlug={integration.agentSlug} target={{ provider, integrationId: integration.id }}
        integrations={[integration]} defer={false} canStartOver={false} onClose={() => setFinishing(false)} />}
      {canManage && !unfinished && ConnectionSettings && <ConnectionSettings integration={integration} />}
      {canManage && !unfinished && integration.provisionedApp && <ProvisionedAppCard integration={integration} />}
      {canManage && <IntegrationStatusCard integration={integration} connected={connected} />}
      {canManage && <IntegrationSettingsCard integration={integration} canManageAccess={canManageAccess} />}
      {canManage && (
        <DetailCard label="Model & Effort">
          <IntegrationModelEffort integration={integration} />
        </DetailCard>
      )}
    </div>
  )
}

function FinishSetupCard({ label, onFinish }: { label: string; onFinish: () => void }) {
  return <DetailCard label="Setup">
    <div className="space-y-3 text-sm">
      <p>{label} setup isn’t finished yet.</p>
      <Button size="sm" variant="outline" onClick={onFinish}>Finish setup</Button>
    </div>
  </DetailCard>
}
