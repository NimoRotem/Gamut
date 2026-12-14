import { useState } from 'react'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@renderer/components/ui/select'
import { useSettings, useUpdateSettings } from '@renderer/hooks/use-settings'
import { usePlatformAuthStatus } from '@renderer/hooks/use-platform-auth'
import type { WebFetchMode, WebProviderId } from '@shared/lib/config/settings'
import { webProviderKey } from '@shared/lib/web-provider/api-keys'
import { ProviderApiKeyInput } from './provider-api-key-input'
import { ProviderCard } from './provider-card'
import { SettingField, SettingsSection } from './setting-row'
import { WebSiteRules } from './web-site-rules'

const WEB_PROVIDERS: {
  value: WebProviderId
  label: string
  note: string
  docsUrl?: string
  platformOnly?: boolean
  supportsFetch?: boolean
  keyHelp?: string
}[] = [
  {
    value: 'platform',
    supportsFetch: true,
    label: 'Gamut',
    note: 'Web search and full page reading, included with your Gamut plan. Nothing to set up.',
    platformOnly: true,
  },
  {
    value: 'exa',
    supportsFetch: true,
    label: 'Exa',
    note: 'Web search and full page reading. Works with every model. No key needed up to Exa’s free limit. Add an API key to use your Exa account’s billing and rate limits.',
    docsUrl: 'https://docs.exa.ai',
  },
  {
    value: 'parallel',
    supportsFetch: true,
    label: 'Parallel',
    note: 'Free web search and full page reading without an API key. Works with every model. Parallel receives search queries and any URLs you choose to read with it.',
    docsUrl: 'https://docs.parallel.ai/integrations/mcp/search-mcp',
  },
  {
    value: 'youcom',
    keyHelp: 'Saving a key runs one search to verify access.',
    label: 'You.com',
    note: 'Up to 100 searches a day without a key. Add an API key to use your You.com account’s billing and rate limits. Agents read pages with native WebFetch.',
    docsUrl: 'https://you.com/docs/agents/mcp-server',
  },
  {
    value: 'tavily',
    supportsFetch: true,
    label: 'Tavily',
    note: 'Web search and full page reading. Works with every model. Free for light use; add an API key to use your Tavily account. Tavily receives search queries and any URLs you choose to read with it.',
    docsUrl: 'https://docs.tavily.com',
  },
  {
    value: 'firecrawl',
    keyHelp: 'Saving a key checks it without using credits.',
    supportsFetch: true,
    label: 'Firecrawl',
    note: 'Free web search and full page reading without an API key, up to a daily limit. Works with every model. Add an API key to use your Firecrawl account’s credits and limits. Firecrawl receives search queries and any URLs you choose to read with it.',
    docsUrl: 'https://docs.firecrawl.dev/rate-limits',
  },
  {
    value: 'keenable',
    supportsFetch: true,
    label: 'Keenable',
    note: 'Web search and full page reading without an API key, rate-limited per IP. Works with every model. Add an API key for higher limits.',
    docsUrl: 'https://docs.keenable.ai',
  },
  {
    value: 'context',
    keyHelp: 'Verification uses one search credit.',
    label: 'Context.dev',
    note: 'Context.dev receives search queries and uses credits from your account. Requires an API key. Agents read pages with native WebFetch.',
    docsUrl: 'https://docs.context.dev/search/overview',
  },
  {
    value: 'native',
    label: 'Native',
    note: 'Uses the model provider’s native search and the agent’s built-in WebFetch. Native search support varies by model.',
  },
]

export function WebTab() {
  const { data: settings, isLoading } = useSettings()
  // Keep selections in click order even if the tab remounts during a save.
  const updateSettings = useUpdateSettings({ scope: { id: 'web-provider' } })
  const { data: platformAuth } = usePlatformAuthStatus()
  const isPlatformConnected = platformAuth?.connected ?? false

  const selected: WebProviderId = settings?.webProvider ?? 'native'
  const isDefault = settings?.webProviderIsDefault ?? true
  const [setupProvider, setSetupProvider] = useState<WebProviderId>()

  function selectProvider(id: WebProviderId) {
    const key = webProviderKey(id)
    if (key?.requiresApiKey && !settings?.apiKeyStatus?.[key.id]?.isConfigured) {
      setSetupProvider(id === selected ? undefined : id)
      return
    }
    setSetupProvider(undefined)
    // Closing setup by clicking the current default should leave it automatic.
    if (setupProvider && id === selected) return
    updateSettings.mutate({ webProvider: id })
  }

  return (
    <div className="space-y-6">
      <SettingsSection title="Web provider">
        <p className="text-[11px] text-muted-foreground px-1">
          Gamut is the default search provider when you&apos;re signed in. Otherwise, agents use Native.
        </p>
        <div role="radiogroup" aria-label="Web provider" className="space-y-3 pt-1">
          {WEB_PROVIDERS.map((provider) => {
            const gated = !!provider.platformOnly && !isPlatformConnected
            const isSelected = selected === provider.value
            const key = webProviderKey(provider.value)
            const settingUp = !isSelected && setupProvider === provider.value
            return (
              <ProviderCard
                key={provider.value}
                id={provider.value}
                testIdPrefix="web-provider-card"
                name={provider.label}
                nameSuffix={
                  isSelected && isDefault ? (
                    <span className="text-xs text-muted-foreground">(default)</span>
                  ) : undefined
                }
                description={
                  <>
                    {provider.note}
                    {provider.docsUrl && (
                      <>
                        {' '}
                        <a
                          href={provider.docsUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="underline hover:text-foreground"
                          onClick={(e) => e.stopPropagation()}
                        >
                          View {provider.label} docs
                        </a>
                      </>
                    )}
                  </>
                }
                selected={isSelected}
                expanded={isSelected || settingUp}
                disabled={gated || isLoading || updateSettings.isPending}
                disabledReason={gated ? 'Requires Gamut account' : undefined}
                onSelect={() => selectProvider(provider.value)}
              >
                {(provider.supportsFetch || key) && (
                  <div className="space-y-4">
                    {provider.supportsFetch && isSelected && (
                      <SettingField
                        name="Read pages with"
                        htmlFor="web-fetch-mode"
                        right={
                          <Select
                            variant="row"
                            value={settings?.webFetchMode ?? 'provider'}
                            disabled={gated || updateSettings.isPending}
                            onValueChange={(mode) => updateSettings.mutate({ webFetchMode: mode as WebFetchMode })}
                          >
                            <SelectTrigger id="web-fetch-mode">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="provider">{provider.label}</SelectItem>
                              <SelectItem value="native">Native WebFetch</SelectItem>
                            </SelectContent>
                          </Select>
                        }
                      />
                    )}
                    {key && (
                      <ProviderApiKeyInput
                        providerId={provider.value}
                        label={`${provider.label} API Key${key.requiresApiKey ? '' : ' (optional)'}`}
                        apiKeySettingsField={key.field}
                        validationEndpoint="/api/settings/validate-web-key"
                        envVarName={key.env}
                        placeholder={`Enter your ${provider.label} API key`}
                        showNotConfiguredAlert={isSelected && key.requiresApiKey}
                        helpText={settingUp
                          ? `Your current provider stays active until you save a valid key. ${provider.keyHelp ?? ''}`.trim()
                          : provider.keyHelp}
                        removeDescription={key.requiresApiKey
                          ? `Web search will use the ${key.env} environment variable if set. Otherwise it will return to the default provider.`
                          : undefined}
                        validateButtonLabel={settingUp ? 'Save and switch' : 'Save'}
                        onSaveKey={settingUp ? async (apiKeys) => {
                          await updateSettings.mutateAsync({ webProvider: provider.value, apiKeys })
                          setSetupProvider(undefined)
                        } : undefined}
                      />
                    )}
                  </div>
                )}
              </ProviderCard>
            )
          })}
        </div>
      </SettingsSection>
      <WebSiteRules allowedSites={settings?.webAllowedSites} blockedSites={settings?.webBlockedSites} disabled={!settings} />
    </div>
  )
}
