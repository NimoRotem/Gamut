import { useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { Button } from '@renderer/components/ui/button'
import { DetailCard } from '@renderer/components/triggers/detail-card'
import { useAgentIntegration, useAgentIntegrationAccess, useCreateAgentIntegration, useSetRequireApproval, useUpdateAgentIntegration } from '@renderer/hooks/use-agent-integrations'
import { useWebhookRelay } from '@renderer/hooks/use-webhook-relay'
import type { PublicAgentIntegration } from '@shared/lib/agent-integrations/public'
import { ATLASSIAN_SCOPES } from '@shared/lib/task-manager-integrations/atlassian/config-schema'
import { isPublicAtlassianIntegration } from '@shared/lib/task-manager-integrations/atlassian/public'
import { IntegrationSetupFeedback, IntegrationSetupField, IntegrationSetupNote } from './integration-setup-layout'
import { IntegrationSetupWizard, IntegrationSetupWizardLink } from './integration-setup-wizard'
import { CopyTextButton } from './slack-delivery-card'
import { AccessActions } from './access-actions'
import { buildChatRows } from './chat-inbox-model'
import { ToggleRow } from './integration-settings-controls'
import type { IntegrationSetupProps } from './setup-types'

function CredentialFields({ site, clientId, clientSecret, busy, onChange }: { site: string; clientId: string; clientSecret: string; busy: boolean; onChange: (field: 'site' | 'clientId' | 'clientSecret', value: string) => void }) {
  return <>
    <IntegrationSetupField id="atlassian-site" label="Site" placeholder="acme.atlassian.net" value={site} onChange={event => onChange('site', event.target.value)} disabled={busy} hint="Jira events from this site reach the agent." />
    <IntegrationSetupField id="atlassian-client-id" label="Client ID" placeholder="Paste Client ID" autoComplete="off" value={clientId} onChange={event => onChange('clientId', event.target.value)} disabled={busy} />
    <IntegrationSetupField id="atlassian-client-secret" label="Client secret" placeholder="Paste Client secret" type="password" autoComplete="new-password" value={clientSecret} onChange={event => onChange('clientSecret', event.target.value)} disabled={busy} />
  </>
}
function useCredentials(initialSite = '') {
  const [values, setValues] = useState({ site: initialSite, clientId: '', clientSecret: '' })
  const complete = !!values.site.trim() && !!values.clientId.trim() && !!values.clientSecret.trim()
  return { values, complete, set: (field: keyof typeof values, value: string) => setValues(current => ({ ...current, [field]: value })), clearSecret: () => setValues(current => ({ ...current, clientSecret: '' })) }
}
export function AtlassianSetup({ agentSlug, initial, onClose, onIntegrationCreated }: IntegrationSetupProps) {
  const navigate = useNavigate()
  const create = useCreateAgentIntegration()
  const update = useUpdateAgentIntegration()
  const { data: relay } = useWebhookRelay()
  const [step, setStep] = useState(0)
  const [createdId, setCreatedId] = useState<string | null>(null)
  const { data: created } = useAgentIntegration(createdId)
  const [secret, setSecret] = useState('')
  const credentials = useCredentials(initial?.site)
  // Assignments and mentions arrive only through a Jira webhook, so it is the step after Connect while the relay can deliver.
  const webhooksOffered = !!relay?.available || !!createdId
  const webhook = created && isPublicAtlassianIntegration(created) ? created.settings.webhook : undefined
  const done = (id: string) => {
    onClose()
    if (onIntegrationCreated) onIntegrationCreated(id)
    else void navigate({ to: '/agents/$slug/chat/$integrationId', params: { slug: agentSlug, integrationId: id } })
  }
  const connect = async () => {
    const saved = await create.mutateAsync({ agentSlug, provider: 'atlassian', name: initial?.name, config: credentials.values }).catch(() => null)
    if (!saved) return
    if (!webhooksOffered) return done(saved.id)
    setCreatedId(saved.id); setStep(3)
    enableWebhooks(saved.id)
  }
  const enableWebhooks = (id: string) => update.mutate({ id, settings: { webhooks: true } })
  const finishWebhooks = (settings: Record<string, unknown>) => {
    if (createdId) update.mutate({ id: createdId, settings }, { onSuccess: () => done(createdId) })
  }
  const connectAction = { label: 'Connect', busyLabel: 'Connecting…', busy: create.isPending, disabled: create.isPending || !credentials.complete, onClick: () => void connect() }
  const failure = create.error ?? update.error
  return <IntegrationSetupWizard provider="atlassian" label="Atlassian (Jira + Confluence)" description="Assign this agent Jira issues, or mention it in comments."
    step={step} onStepChange={setStep} complete={!!createdId}
    feedback={failure && <IntegrationSetupFeedback state="error">{failure.message}</IntegrationSetupFeedback>}
    steps={[
      { label: 'Create the service account',
        subtitle: <>In <IntegrationSetupWizardLink href="https://admin.atlassian.com/">Atlassian administration</IntegrationSetupWizardLink>, open <strong>Directory → Service accounts → Create service account</strong>. Give it <strong>Jira User</strong> and <strong>Confluence User</strong> app access on the sites it should use.</>,
        content: <IntegrationSetupNote>The first person to use it is approved automatically, and you approve anyone after that. Everyone approved can use everything this account can reach, so give it only the projects and spaces they should all see.</IntegrationSetupNote> },
      { label: 'Create the credential',
        subtitle: <>On the service account, create an <strong>OAuth 2.0 credential</strong> with these 17 scopes. Scopes can’t change after creation.</>,
        content: <>
          <ul className="space-y-1 break-all font-mono text-xs">{ATLASSIAN_SCOPES.map(scope => <li key={scope}>{scope}</li>)}</ul>
          <IntegrationSetupNote>The credential can access every site granted to this account. Rovo search uses your organization’s credits.</IntegrationSetupNote>
        </> },
      { label: 'Paste the keys',
        subtitle: <>Copy the credential’s <strong>Client ID</strong> and <strong>Client secret</strong>.</>,
        content: <CredentialFields {...credentials.values} busy={create.isPending || !!createdId} onChange={credentials.set} />,
        action: createdId ? undefined : connectAction },
      ...(webhooksOffered ? [{ label: 'Send Jira events', disabled: !createdId,
        subtitle: webhooksPurpose,
        content: webhook && <>
          <JiraWebhookSteps url={webhook.url} />
          <WebhookSecretField value={secret} onChange={setSecret} disabled={update.isPending} />
        </>,
        action: createdId && !webhook && update.isError ? { label: 'Try again', onClick: () => enableWebhooks(createdId) } : undefined,
        secondary: { label: 'Set up later (tools only)', disabled: update.isPending, onClick: () => finishWebhooks({ webhooks: false }) } }] : []),
    ]}
    finish={{ label: 'Save', busyLabel: 'Saving…', busy: update.isPending && !!update.variables?.settings?.webhookSecret, disabled: update.isPending || !webhook || !secret.trim(), onClick: () => finishWebhooks({ webhookSecret: secret.trim() }) }}
  />
}
const warning = 'text-xs text-amber-700 dark:text-amber-400'
export function AtlassianConnectionSettings({ integration }: { integration: PublicAgentIntegration }) {
  const update = useUpdateAgentIntegration()
  const [open, setOpen] = useState(false)
  const credentials = useCredentials(isPublicAtlassianIntegration(integration) ? integration.settings.site : '')
  if (!isPublicAtlassianIntegration(integration)) return null
  const { site, displayName } = integration.settings
  const required = !!integration.reconnectRequired
  return <DetailCard label="Atlassian Account">
    <div className="space-y-3 text-sm">
      <p>{displayName} · {site}</p>
      {required && integration.healthMessage && <p role="alert" className={warning}>{integration.healthMessage}</p>}
      <details open={required || open} onToggle={event => setOpen(event.currentTarget.open)}><summary className="cursor-pointer">Reconnect service account</summary>
        <form className="space-y-3 pt-3" onSubmit={event => {
          event.preventDefault()
          // A revoked credential paused the integration; reconnecting resumes it, as the OAuth providers' callback does.
          void update.mutateAsync({ id: integration.id, settings: { credentials: credentials.values }, ...(required ? { status: 'active' as const } : {}) })
            .then(() => { credentials.clearSecret(); setOpen(false) }).catch(() => {})
        }}>
          <CredentialFields {...credentials.values} busy={update.isPending} onChange={credentials.set} />
          <Button type="submit" size="sm" disabled={update.isPending || !credentials.complete}>{update.isPending ? 'Verifying…' : 'Reconnect account'}</Button>
        </form>
      </details>
      {update.error && <p role="alert" className="text-xs text-destructive">{update.error.message}</p>}
    </div>
  </DetailCard>
}
const webhooksPurpose = 'Needed for Jira assignments and mentions to start work. Jira and Confluence tools work without them.'
function WebhookSecretField({ value, onChange, disabled, placeholder }: { value: string; onChange: (value: string) => void; disabled: boolean; placeholder?: string }) {
  return <IntegrationSetupField id="atlassian-webhook-secret" label="Webhook secret from Jira" type="password" autoComplete="new-password" placeholder={placeholder} value={value} onChange={event => onChange(event.target.value)} disabled={disabled} />
}
const steps = 'list-decimal list-outside ml-5 space-y-1.5 text-xs text-muted-foreground'
function JiraWebhookSteps({ url }: { url: string }) {
  return <>
    <div className="space-y-1.5">
      <p className="break-all select-all font-mono text-xs">{url}</p>
      <CopyTextButton text={url} label="Copy URL" />
    </div>
    <ol className={steps}>
      <li>In Jira, open <strong className="font-medium text-foreground">System → Webhooks</strong>. Create a webhook with this URL and click <strong className="font-medium text-foreground">Generate secret</strong>.</li>
      <li>Tick <strong className="font-medium text-foreground">Comment created</strong>, <strong className="font-medium text-foreground">Issue created</strong>, <strong className="font-medium text-foreground">Issue updated</strong> and <strong className="font-medium text-foreground">Issue deleted</strong>.</li>
      <li>Use JQL such as <code>project in (ENG, SUPPORT)</code> to select projects. Leave assignee and mention conditions out so follow-up comments and unassignments arrive.</li>
    </ol>
  </>
}
export function AtlassianDeliverySettings({ integration }: { integration: PublicAgentIntegration }) {
  const update = useUpdateAgentIntegration()
  const { data: relay } = useWebhookRelay()
  const [secret, setSecret] = useState('')
  const [error, setError] = useState<string | null>(null)
  if (!isPublicAtlassianIntegration(integration)) return null
  const { webhook } = integration.settings
  const save = (settings: Record<string, unknown>) => {
    setError(null)
    update.mutate({ id: integration.id, settings }, { onSuccess: () => setSecret(''), onError: failure => setError(failure.message) })
  }
  return <DetailCard label="Event Delivery">
    <div className="space-y-3 text-sm">
      {relay && !relay.available && <p role="status" className="text-xs text-muted-foreground">{webhook
        ? 'The webhook relay is unavailable. Jira events wait until it’s back.' : 'Jira events need the webhook relay. Connect your Gamut account to set it up.'}</p>}
      {!webhook ? relay?.available && <>
        <p className="text-xs text-muted-foreground">{webhooksPurpose}</p>
        <Button size="sm" variant="outline" disabled={update.isPending} onClick={() => save({ webhooks: true })}>Set up webhooks</Button>
      </> : <>
        {!webhook.secretSaved ? <p role="alert" className={warning}>Paste the secret from Jira to receive events.</p>
          : webhook.status === 'rejected' ? <p role="alert" className={warning}>Jira deliveries don’t match this secret. Paste the secret from Jira again.</p>
          : <p role="status" className="text-xs text-muted-foreground">{webhook.status === 'verified' ? 'Webhook verified.' : 'Waiting for the first signed Jira delivery.'}</p>}
        <JiraWebhookSteps url={webhook.url} />
        <form className="flex items-end gap-2" onSubmit={event => { event.preventDefault(); save({ webhookSecret: secret.trim() }) }}>
          <div className="flex-1"><WebhookSecretField placeholder={webhook.secretSaved ? 'Saved securely' : undefined} value={secret} onChange={setSecret} disabled={update.isPending} /></div>
          <Button type="submit" size="sm" disabled={update.isPending || !secret.trim()}>Save</Button>
        </form>
        <p className="text-xs text-muted-foreground">To disable inbound, remove this webhook in Jira too.</p>
        <Button size="sm" variant="ghost" disabled={update.isPending} onClick={() => save({ webhooks: false })}>Remove webhooks</Button>
      </>}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </div>
  </DetailCard>
}
const PERSON_STATUS = { pending: 'Waiting for approval', denied: 'Blocked', allowed: undefined } as const
/** Who may start this agent from Jira: the agent works with the service account's access, so the owner approves each person. */
export function AtlassianPeopleSettings({ integration, canManageAccess }: { integration: PublicAgentIntegration; canManageAccess?: boolean }) {
  const setRequireApproval = useSetRequireApproval()
  const { data: access } = useAgentIntegrationAccess(integration.id, !!canManageAccess)
  if (!canManageAccess || !isPublicAtlassianIntegration(integration)) return null
  const { requireApproval } = integration.settings
  const people = buildChatRows(undefined, access)
  return <DetailCard label="People">
    <div className="-mx-4 divide-y divide-border/50">
      <ToggleRow label="Require approval for new people"
        helperText={setRequireApproval.isError ? 'Could not update. Try again.' : requireApproval ? undefined : 'When off, anyone on the Jira site can start this agent.'}
        checked={requireApproval} disabled={setRequireApproval.isPending}
        onCheckedChange={checked => setRequireApproval.mutate({ id: integration.id, requireApproval: checked })} />
      {people.map(person => <div key={person.externalChatId} className="flex items-center justify-between gap-2 px-4 py-2.5 text-xs">
        <div className="min-w-0">
          <p className="truncate">{person.title}{person.status && PERSON_STATUS[person.status] && <span className="ml-2 text-muted-foreground">{PERSON_STATUS[person.status]}</span>}</p>
          {person.status === 'pending' && person.firstMessagePreview && <p className="truncate text-muted-foreground">{person.firstMessagePreview}</p>}
        </div>
        <div className="flex shrink-0 gap-1"><AccessActions row={person} integrationId={integration.id} /></div>
      </div>)}
    </div>
  </DetailCard>
}
