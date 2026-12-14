import { useEffect, useState } from 'react'
import { channelSetupComplete, setupUnfinished, type PublicAgentIntegration } from '@shared/lib/agent-integrations/public'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { useDeleteAgentIntegration } from '@renderer/hooks/use-agent-integrations'
import { AgentIntegrationSetupDialog } from './agent-integration-setup-dialog'
import type { IntegrationSetupProvider } from './setup-types'

export interface ChannelSetupTarget {
  provider: IntegrationSetupProvider
  integrationId?: string
}

export function channelSetupTarget(provider: IntegrationSetupProvider, integrations?: PublicAgentIntegration[]): ChannelSetupTarget {
  const existing = integrations?.find(row => row.provider === provider.slug && setupUnfinished(row))
  return { provider, integrationId: existing?.id }
}

/** A provider's setup steps; a setup left halfway reopens in them where it stopped. */
export function ChannelSetupDialog({ agentSlug, target, integrations, onClose, initial, onIntegrationCreated, defer = true, canStartOver = true }: {
  agentSlug: string
  target: ChannelSetupTarget
  integrations?: PublicAgentIntegration[]
  onClose: () => void
  /** Prefill for a new setup. */
  initial?: Record<string, string>
  onIntegrationCreated?: (id: string) => void
  defer?: boolean
  /** Off where the page shows the integration itself: deleting it would take the page down. */
  canStartOver?: boolean
}) {
  const { provider } = target
  const deleteIntegration = useDeleteAgentIntegration()
  const [confirming, setConfirming] = useState(false)
  // Start over drops the unfinished installation and continues as a new setup.
  const [startedOver, setStartedOver] = useState(false)
  const integrationId = startedOver ? undefined : target.integrationId
  const integration = integrations?.find(row => row.id === integrationId)
  const allowDefer = defer && !integrations?.some(row => row.provider === provider.slug && channelSetupComplete(row))
  // Deleted elsewhere while open.
  useEffect(() => {
    if (integrationId && integrations && !integration) onClose()
  }, [integrationId, integrations, integration, onClose])

  if (integrationId && !integration) return null
  const startOver = async () => {
    if (!integration) return
    await deleteIntegration.mutateAsync({ id: integration.id, agentSlug: integration.agentSlug })
    setStartedOver(true)
  }
  return <>
    <AgentIntegrationSetupDialog agentSlug={agentSlug} provider={provider} initial={initial} integration={integration}
      allowDefer={allowDefer} onIntegrationCreated={onIntegrationCreated ?? onClose} onOpenChange={open => { if (!open) onClose() }}
      startOver={integration && canStartOver ? { busy: deleteIntegration.isPending, onClick: () => setConfirming(true) } : undefined} />
    <AlertDialog open={confirming} onOpenChange={setConfirming}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Start {provider.label} setup over?</AlertDialogTitle>
          <AlertDialogDescription>
            {integration?.provisionedApp
              ? `This removes the unfinished setup and the ${provider.label} app Gamut created for it.`
              : `This removes the unfinished setup from Gamut. Anything it already created in ${provider.label}, such as an app, stays there.`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={() => void startOver()} disabled={deleteIntegration.isPending}
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90">
            {deleteIntegration.isPending ? 'Deleting...' : 'Start over'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </>
}
