import { useState } from 'react'
import { Dialog, DialogContent } from '@renderer/components/ui/dialog'
import { useSetChannelDeferred } from '@renderer/hooks/use-finished-setup'
import { INTEGRATION_SETUP_INTROS, IntegrationSetupIntroScreen } from './integration-setup-intro'
import { SetUpLaterContext, StartOverContext, type SetUpLater } from './integration-setup-wizard'
import type { IntegrationSetupProps, IntegrationSetupProvider } from './setup-types'

interface AgentIntegrationSetupDialogProps extends Pick<IntegrationSetupProps, 'initial' | 'onIntegrationCreated' | 'integration'> {
  agentSlug: string
  /** Non-null opens the dialog for that provider; null is closed. */
  provider: IntegrationSetupProvider | null
  /** Offer "Set this up later", which saves the provider as a reminder and closes. */
  allowDefer?: boolean
  onOpenChange: (open: boolean) => void
  /** Offered with a setup left halfway: drops it so the steps start again. */
  startOver?: SetUpLater
}

/**
 * Shared shell; each provider owns its steps, and the stepper inside sizes the
 * dialog. It opens on the provider's intro, what the integration gets you, and
 * Get started moves on to the steps. Closing it and opening it again starts at
 * the intro.
 */
export function AgentIntegrationSetupDialog({ agentSlug, provider, onOpenChange, initial, onIntegrationCreated, allowDefer, integration, startOver }: AgentIntegrationSetupDialogProps) {
  // The provider whose steps are showing; any other one opens on its intro. A setup left halfway skips it, also once started over.
  const [started, setStarted] = useState<string | null>(integration?.provider ?? null)
  const close = (open: boolean) => { if (!open) setStarted(null); onOpenChange(open) }
  const intro = provider ? INTEGRATION_SETUP_INTROS[provider.slug] : undefined
  const defer = useSetChannelDeferred(agentSlug)
  // The intro and the steps place it in their own footers, so it never hangs below the dialog.
  const later: SetUpLater | null = allowDefer && provider
    ? { busy: defer.isPending, onClick: () => defer.mutate({ provider: provider.slug, deferred: true }, { onSuccess: () => close(false) }) }
    : null
  return (
    <Dialog open={!!provider} onOpenChange={close}>
      <DialogContent className="w-auto max-w-none max-h-[calc(100dvh-2rem)] gap-0 overflow-y-auto p-0">
        <SetUpLaterContext.Provider value={later}><StartOverContext.Provider value={startOver ?? null}>
          {provider && (intro && started !== provider.slug
            ? <IntegrationSetupIntroScreen agentSlug={agentSlug} intro={intro} onStart={() => setStarted(provider.slug)} />
            : <provider.Setup key={integration?.id ?? provider.slug} agentSlug={agentSlug} onClose={() => close(false)} initial={initial}
              onIntegrationCreated={onIntegrationCreated} integration={integration} />)}
        </StartOverContext.Provider></SetUpLaterContext.Provider>
      </DialogContent>
    </Dialog>
  )
}
