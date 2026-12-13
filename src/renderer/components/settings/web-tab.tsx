import { useEffect, useState } from 'react'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@renderer/components/ui/select'
import { useSettings, useUpdateSettings, useContextSetupSaving } from '@renderer/hooks/use-settings'
import { usePlatformAuthStatus } from '@renderer/hooks/use-platform-auth'
import type { WebFetchMode, WebProviderId } from '@shared/lib/config/settings'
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
}[] = [
  {
    value: 'platform',
    label: 'Gamut',
    note: 'Web search and full page reading, included with your Gamut plan. Nothing to set up.',
    platformOnly: true,
  },
  {
    value: 'exa',
    label: 'Exa',
    note: 'Web search and full page reading. Works with every model. No key needed up to Exa’s free limit. Add an API key to use your Exa account’s billing and rate limits.',
    docsUrl: 'https://docs.exa.ai',
  },
  {
    value: 'parallel',
    label: 'Parallel',
    note: 'Free web search and full page reading without an API key. Works with every model. Parallel receives search queries and any URLs you choose to read with it.',
    docsUrl: 'https://docs.parallel.ai/integrations/mcp/search-mcp',
  },
  {
    value: 'youcom',
    label: 'You.com',
    note: 'Up to 100 searches a day without a key. Add an API key to use your You.com account’s billing and rate limits. Agents read pages with native WebFetch.',
    docsUrl: 'https://you.com/docs/agents/mcp-server',
  },
  {
    value: 'tavily',
    label: 'Tavily',
    note: 'Web search and full page reading. Works with every model. Free for light use; add an API key to use your Tavily account. Tavily receives search queries and any URLs you choose to read with it.',
    docsUrl: 'https://docs.tavily.com',
  },
  {
    value: 'firecrawl',
    label: 'Firecrawl',
    note: 'Free web search and full page reading without an API key, up to a daily limit. Works with every model. Add an API key to use your Firecrawl account’s credits and limits. Firecrawl receives search queries and any URLs you choose to read with it.',
    docsUrl: 'https://docs.firecrawl.dev/rate-limits',
  },
  {
    value: 'keenable',
    label: 'Keenable',
    note: 'Web search and full page reading without an API key, rate-limited per IP. Works with every model. Add an API key for higher limits.',
    docsUrl: 'https://docs.keenable.ai',
  },
  {
    value: 'context',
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
  const updateSettings = useUpdateSettings()
  const { isSaving: contextSetupSaving, isSavingNow: isContextSetupSaving } = useContextSetupSaving()
  const { data: platformAuth } = usePlatformAuthStatus()
  const isPlatformConnected = platformAuth?.connected ?? false

  const selected: WebProviderId = settings?.webProvider ?? 'native'
  const isDefault = settings?.webProviderIsDefault ?? true
  const [settingUpContext, setSettingUpContext] = useState(false)
  const contextConfigured = settings?.apiKeyStatus?.context?.isConfigured
  useEffect(() => {
    if (contextConfigured || selected === 'context') setSettingUpContext(false)
  }, [contextConfigured, selected])

  function selectProvider(provider: WebProviderId) {
    if (isContextSetupSaving()) return
    if (provider === 'context' && !contextConfigured) {
      setSettingUpContext(true)
      return
    }
    setSettingUpContext(false)
    if (settingUpContext && provider === selected) return
    updateSettings.mutate({ webProvider: provider })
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
                expanded={isSelected || (provider.value === 'context' && settingUpContext)}
                disabled={gated || isLoading || contextSetupSaving}
                disabledReason={gated ? 'Requires Gamut account' : undefined}
                onSelect={() => selectProvider(provider.value)}
              >
                {provider.value !== 'native' && (
                  <div className="space-y-4">
                    {provider.value !== 'youcom' && provider.value !== 'context' && (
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
                    {provider.value === 'exa' ? (
                      <ProviderApiKeyInput
                        providerId="exa"
                        label="Exa API Key (optional)"
                        apiKeySettingsField="exaApiKey"
                        apiKeyStatusKey="exa"
                        validationEndpoint="/api/settings/validate-web-key"
                        validationBody={(apiKey) => ({ provider: 'exa', apiKey })}
                        envVarName="EXA_API_KEY"
                        placeholder="Enter your Exa API key"
                        showNotConfiguredAlert={false}
                      />
                    ) : provider.value === 'context' ? (
                      <ProviderApiKeyInput
                        providerId="context"
                        label="Context.dev API Key"
                        apiKeySettingsField="contextApiKey"
                        validationEndpoint="/api/settings/validate-web-key"
                        settingsOnSave={isSelected ? undefined : { webProvider: 'context' }}
                        validateButtonLabel={isSelected ? 'Save' : 'Save and switch'}
                        envVarName="CONTEXT_DEV_API_KEY"
                        showNotConfiguredAlert={isSelected}
                        helpText={isSelected
                          ? 'Saving a key runs a one-result search and uses a credit.'
                          : 'Your current provider stays active until you save a valid key. Verification uses one search credit.'}
                        removeDescription="Web search will use the CONTEXT_DEV_API_KEY environment variable if set. Otherwise it will return to the default provider."
                        placeholder="Enter your Context.dev API key"
                      />
                    ) : provider.value === 'youcom' ? (
                      <ProviderApiKeyInput
                        providerId="youcom"
                        label="You.com API Key (optional)"
                        apiKeySettingsField="ydcApiKey"
                        apiKeyStatusKey="youcom"
                        validationEndpoint="/api/settings/validate-web-key"
                        validationBody={(apiKey) => ({ provider: 'youcom', apiKey })}
                        envVarName="YDC_API_KEY"
                        helpText="Saving a key runs one search to verify access."
                        placeholder="Enter your You.com API key"
                        showNotConfiguredAlert={false}
                      />
                    ) : provider.value === 'tavily' ? (
                      <ProviderApiKeyInput
                        providerId="tavily"
                        label="Tavily API Key (optional)"
                        apiKeySettingsField="tavilyApiKey"
                        apiKeyStatusKey="tavily"
                        validationEndpoint="/api/settings/validate-web-key"
                        validationBody={(apiKey) => ({ provider: 'tavily', apiKey })}
                        envVarName="TAVILY_API_KEY"
                        placeholder="Enter your Tavily API key"
                        showNotConfiguredAlert={false}
                      />
                    ) : provider.value === 'firecrawl' ? (
                      <ProviderApiKeyInput
                        providerId="firecrawl"
                        label="Firecrawl API Key (optional)"
                        apiKeySettingsField="firecrawlApiKey"
                        apiKeyStatusKey="firecrawl"
                        validationEndpoint="/api/settings/validate-web-key"
                        validationBody={(apiKey) => ({ provider: 'firecrawl', apiKey })}
                        envVarName="FIRECRAWL_API_KEY"
                        helpText="Saving a key checks it without using credits."
                        placeholder="Enter your Firecrawl API key"
                        showNotConfiguredAlert={false}
                      />
                    ) : provider.value === 'keenable' ? (
                      <ProviderApiKeyInput
                        providerId="keenable"
                        label="Keenable API Key (optional)"
                        apiKeySettingsField="keenableApiKey"
                        apiKeyStatusKey="keenable"
                        validationEndpoint="/api/settings/validate-web-key"
                        validationBody={(apiKey) => ({ provider: 'keenable', apiKey })}
                        envVarName="KEENABLE_API_KEY"
                        placeholder="Enter your Keenable API key"
                        showNotConfiguredAlert={false}
                      />
                    ) : null}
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
