import { createHash, randomUUID } from 'node:crypto'
import { IntegrationSetupError, type IntegrationProviderSetup } from '../../agent-integrations/setup-types'
import { z } from 'zod'
import { listAgentIntegrations } from '../../services/agent-integration-service'
import { logAuditEvent } from '../../services/audit-log-service'
import { githubAuthorizationInputSchema, githubConfigSchema, githubSetupInputSchema, parseGitHubConfig, type GitHubConfig } from './config-schema'
import { githubAccountSchema, githubInstallationSchema, githubInstallCallbackSchema, githubManifestResultSchema } from './api-schema'
import { GitHubApiError, githubAppJwt, githubRequest } from './client'
import { deleteUnchangedGitHubIntegration, readGitHubIntegration, updateGitHubConfig, updateUnpausedGitHubConfig } from './store'

const hash = (state: string) => createHash('sha256').update(state).digest('hex')
const EXPIRES_MS = 15 * 60 * 1000
const expired = () => new IntegrationSetupError('This setup link expired or was already used. Start again in Gamut.')
const UNFINISHED = 'GitHub setup could not finish. Start again to retry app installation.'

async function attempt(state: string) {
  const id = state.split('.')[0]
  if (!/^[0-9a-f-]{36}$/.test(id) || state.length > 200) throw expired()
  let value
  try { value = await readGitHubIntegration(id) } catch { throw expired() }
  if (!value.config.pending || value.config.pending.stateHash !== hash(state) || value.config.pending.expiresAt <= Date.now() || value.config.pending.claimed) throw expired()
  return value
}
/** Nothing exists on GitHub yet. Unreadable settings stay listed, where the list offers to delete them. */
function isAttempt(record: { config: string }) {
  try { return !parseGitHubConfig(record.config).app } catch { return false }
}
function installationUrl(app: NonNullable<GitHubConfig['app']>, state: string) {
  return `https://github.com/apps/${encodeURIComponent(app.slug)}/installations/new?state=${encodeURIComponent(state)}`
}
/** The installation, read as this app, is on the app's owning account with write access. The relay then checks GitHub's signature. */
async function verifyInstallation(app: NonNullable<GitHubConfig['app']>, relay: NonNullable<GitHubConfig['relay']>, installation: z.infer<typeof githubInstallationSchema>) {
  if (String(installation.app_id) !== app.id || installation.account.login.toLowerCase() !== app.owner.toLowerCase()) throw new IntegrationSetupError('Choose the account that owns this GitHub App')
  if (installation.suspended_at) throw new IntegrationSetupError('Unsuspend this GitHub App installation before reconnecting')
  for (const permission of ['contents', 'issues', 'pull_requests']) {
    if (installation.permissions[permission] !== 'write') throw new IntegrationSetupError('Approve Contents, Issues and Pull requests write permissions in GitHub')
  }
  const bot = await githubRequest(`/users/${encodeURIComponent(`${app.slug}[bot]`)}`, githubAccountSchema)
  if (bot.type !== 'Bot') throw new IntegrationSetupError('GitHub did not return the app bot identity')
  // Provider registration must not initialize the relay and its runtime dependencies.
  const { getWebhookRelay } = await import('../../webhook-relay')
  await getWebhookRelay().updateEndpoint(relay.scope, relay.endpointId, { verification: {
    algorithm: 'hmac-sha256', encoding: 'hex', header: 'x-hub-signature-256', prefix: 'sha256=', template: '{body}', secret: app.webhookSecret,
  } })
  return { id: installation.id, account: installation.account.login, botId: bot.id }
}

export const githubSetup: IntegrationProviderSetup = {
  agentGuide: `The agent's own GitHub App: mentioning it in an issue or pull request starts work, and it acts as its own bot.
By default hand this setup to the user with request_integration_setup (prefill {name}, the app name up to 34 characters, and {organization} for an organization's repositories): in their own browser, where they are already logged in to GitHub, it is two steps with nothing to copy.
Do it yourself instead when the user asks you to, or your browser is already logged in to GitHub. If a login page appears, ask the user to log in with request_browser_input.
1. add_agent_integration with \`name\` (the app name, up to 34 characters) and config {organization} to use an organization's repositories (config {} for the user's own).
2. authorize_agent_integration, open the link it returns, create the preconfigured app, then install it on the repositories the user chooses.`,
  isAttempt,
  async prepare(input, context) {
    const { organization } = githubSetupInputSchema.parse(input)
    // An attempt holds nothing on GitHub. Once its link can no longer create the app, it goes.
    const { releaseIntegrationTransport } = await import('../../agent-integrations/relay-transport')
    for (const row of await listAgentIntegrations(context.agentSlug, undefined, { setupAttempts: true })) {
      if (row.provider !== 'github' || !isAttempt(row)) continue
      const config = parseGitHubConfig(row.config)
      const stale = config.pending ? config.pending.expiresAt <= Date.now() : row.updatedAt.getTime() <= Date.now() - EXPIRES_MS
      if (config.pending?.claimed || !stale || !await deleteUnchangedGitHubIntegration(row.id, row.config)) continue
      // Nothing runs and nothing exists on GitHub: only its webhook address is left to release.
      await releaseIntegrationTransport(row)
      await logAuditEvent({ userId: context.userId, object: 'chat_integration', objectId: row.id, action: 'deleted', details: { reason: 'expired-setup-attempt' } })
    }
    return { config: githubConfigSchema.parse({ redirectUri: context.callbackUrl, organization }), status: 'disconnected' }
  },
  authorize: {
    inputSchema: githubAuthorizationInputSchema,
    async run(record, _input, context) {
      const state = `${record.id}.${randomUUID()}`
      const config = await updateGitHubConfig(record.id, latest => {
        if (!latest.relay) throw new IntegrationSetupError('This integration needs a webhook relay')
        return { ...latest, redirectUri: context.callbackUrl, authorizationVersion: randomUUID(), authorizationError: undefined,
          pending: { stateHash: hash(state), expiresAt: Date.now() + EXPIRES_MS, phase: latest.app ? 'installation' : 'manifest', claimed: false } }
      })
      // An app with no installation may already be installed, or approved after a request: the callback asks GitHub.
      if (config.app && !config.installation) return { url: `${context.callbackUrl}?state=${encodeURIComponent(state)}` }
      return { url: config.app ? installationUrl(config.app, state) : `${context.callbackUrl.replace(/\/callback$/, '/launch')}?state=${encodeURIComponent(state)}` }
    },
  },
  async launch(state) {
    const { row, config } = await attempt(state)
    if (config.pending?.phase !== 'manifest' || !config.relay) throw expired()
    const url = config.organization
      ? `https://github.com/organizations/${encodeURIComponent(config.organization)}/settings/apps/new`
      : 'https://github.com/settings/apps/new'
    return { url: `${url}?state=${encodeURIComponent(state)}`, fields: { manifest: JSON.stringify({
      name: (row.name ?? row.agentSlug).slice(0, 34), url: 'https://gamutagents.com',
      description: 'An agent with its own GitHub identity, managed in Gamut.', public: false,
      hook_attributes: { url: config.relay.url, active: true },
      redirect_url: config.redirectUri,
      // Each installation attempt supplies fresh state in installationUrl.
      setup_url: config.redirectUri, setup_on_update: true,
      request_oauth_on_install: false,
      default_permissions: { contents: 'write', issues: 'write', pull_requests: 'write', metadata: 'read' },
      default_events: ['issues', 'issue_comment', 'pull_request', 'pull_request_review', 'pull_request_review_comment'],
    }) } }
  },
  async callback({ state, code, error, parameters }) {
    const { row, config } = await attempt(state)
    if (error) {
      await updateGitHubConfig(row.id, latest => latest.pending?.stateHash === hash(state)
        ? { ...latest, pending: undefined, installationRequested: undefined, authorizationError: 'GitHub setup was cancelled. Start again when ready.' } : latest)
      return { cancelled: true }
    }
    await updateGitHubConfig(row.id, latest => {
      if (latest.pending?.stateHash !== hash(state) || latest.pending.claimed || latest.pending.expiresAt <= Date.now()) throw expired()
      return { ...latest, pending: { ...latest.pending, claimed: true } }
    })
    try {
      if (config.pending?.phase === 'manifest') {
        if (!code || !/^[a-zA-Z0-9_-]{1,256}$/.test(code)) throw new IntegrationSetupError('GitHub did not return an app creation code')
        const app = await githubRequest(`/app-manifests/${encodeURIComponent(code)}/conversions`, githubManifestResultSchema, undefined, {})
        if (config.organization && app.owner.login.toLowerCase() !== config.organization.toLowerCase()) throw new IntegrationSetupError('The app belongs to a different GitHub organization')
        const saved = await updateGitHubConfig(row.id, latest => {
          if (latest.authorizationVersion !== config.authorizationVersion || latest.pending?.stateHash !== hash(state)) throw expired()
          return { ...latest, app: { id: String(app.id), slug: app.slug, name: app.name, owner: app.owner.login, privateKey: app.pem, webhookSecret: app.webhook_secret },
            pending: { ...latest.pending, phase: 'installation', claimed: false } }
        })
        return { redirectUrl: installationUrl(saved.app!, state) }
      }
      if (!config.app || !config.relay) throw expired()
      if (parameters?.setup_action === 'request') {
        await updateGitHubConfig(row.id, latest => {
          if (latest.authorizationVersion !== config.authorizationVersion || latest.pending?.stateHash !== hash(state)) throw expired()
          return { ...latest, pending: undefined, installation: undefined, connectedAt: latest.connectedAt ?? (latest.installation ? Date.now() : undefined), installationRequested: true, mcp: undefined }
        })
        return { waiting: true, integrationId: row.id }
      }
      // Never trust the callback's installation ID: authenticate as this app and
      // require the private app's owning account. Reinstallation may get a new ID.
      // Without one, the private app's installations can only be on its owner.
      const jwt = githubAppJwt(config.app)
      const [installation] = parameters?.installation_id
        ? [await githubRequest(`/app/installations/${githubInstallCallbackSchema.parse(parameters).installation_id}`, githubInstallationSchema, jwt)]
        : await githubRequest('/app/installations', z.array(githubInstallationSchema), jwt)
      if (!installation) {
        await updateGitHubConfig(row.id, latest => {
          if (latest.authorizationVersion !== config.authorizationVersion || latest.pending?.stateHash !== hash(state)) throw expired()
          return { ...latest, pending: { ...latest.pending, claimed: false } }
        })
        return { redirectUrl: installationUrl(config.app, state) }
      }
      const verified = await verifyInstallation(config.app, config.relay, installation)
      await updateGitHubConfig(row.id, latest => {
        if (latest.authorizationVersion !== config.authorizationVersion || latest.pending?.stateHash !== hash(state)) throw expired()
        return { ...latest, installation: verified, connectedAt: latest.connectedAt ?? Date.now(), pending: undefined, authorizationError: undefined, installationRequested: undefined, mcp: undefined }
      })
      // The shared callback resumes the integration and refreshes its MCP projection.
      return { integrationId: row.id }
    } catch (failure) {
      await updateGitHubConfig(row.id, latest => latest.authorizationVersion === config.authorizationVersion && latest.pending?.stateHash === hash(state)
        ? { ...latest, pending: undefined, authorizationError: UNFINISHED } : latest)
      throw failure
    }
  },
  async finish(row) {
    let config
    try { config = parseGitHubConfig(row.config) } catch { return 'waiting' }
    if (!config.installationRequested || config.installation || !config.app || !config.relay || row.status === 'paused') return 'waiting'
    let found
    try {
      [found] = await githubRequest('/app/installations', z.array(githubInstallationSchema), githubAppJwt(config.app))
    } catch (failure) {
      // The app was deleted or its key no longer works: nothing can approve it, so the wait ends as a failed callback does.
      if (!(failure instanceof GitHubApiError) || ![401, 404].includes(failure.status)) throw failure
      await updateUnpausedGitHubConfig(row.id, row.config, { ...config, installationRequested: undefined, authorizationError: UNFINISHED })
      return 'waiting'
    }
    if (!found) return 'waiting'
    let installation
    try { installation = await verifyInstallation(config.app, config.relay, found) } catch (failure) {
      // An owner may still fix the install's account or permissions.
      if (failure instanceof IntegrationSetupError) return 'waiting'
      throw failure
    }
    return await updateUnpausedGitHubConfig(row.id, row.config, { ...config, installation, connectedAt: config.connectedAt ?? Date.now(),
      pending: undefined, authorizationError: undefined, installationRequested: undefined, mcp: undefined }) ? 'finished' : 'waiting'
  },
}
