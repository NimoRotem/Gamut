import { useCallback, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { ScopePolicyEditor } from '@renderer/components/settings/scope-policy-editor'
import { ConnectionSuccessHeader } from '@renderer/components/connections/connection-success-header'
import { scopePoliciesQuery } from '@renderer/components/ui/policy-summary-pill'
import { getProvider } from '@shared/lib/account-providers/service-catalog'
import { useConnectedAccounts } from '@renderer/hooks/use-connected-accounts'
import { useUpdateUserSettings, useUserSettings } from '@renderer/hooks/use-user-settings'
import { ACCOUNT_DEFAULT_SCOPE, isLabelDefaultKey } from '@shared/lib/proxy/policy-sentinels'

interface Asking {
  accountId: string
  displayName: string
  toolkit: string
  done: () => void
}

function hasChosenSetup(policies: Array<{ scope: string }>): boolean {
  return policies.some((p) => p.scope === ACCOUNT_DEFAULT_SCOPE || isLabelDefaultKey(p.scope))
}

export function useAccountSetupPrompt({ onSaved }: { onSaved?: () => void } = {}) {
  const queryClient = useQueryClient()
  const { data: accounts } = useConnectedAccounts()
  const { data: settings } = useUserSettings()
  const updateSettings = useUpdateUserSettings()
  const [asking, setAsking] = useState<Asking | null>(null)
  const latest = useRef({ accounts, settings })
  latest.current = { accounts, settings }
  const queue = useRef(Promise.resolve())
  const answered = useRef(new Set<string>())

  const markAsked = (accountId: string) => {
    answered.current.add(accountId)
    updateSettings.mutate((current) => ({
      accountSetupAsked: [...new Set([...(current.accountSetupAsked ?? []), accountId])],
    }))
  }

  const askOnce = useCallback((accountIds: string[]) => {
    const run = queue.current.then(async () => {
      for (const accountId of accountIds) {
        const account = latest.current.accounts?.accounts.find((a) => a.id === accountId)
        const toolkit = account?.toolkitSlug
        if (!account || !toolkit || answered.current.has(accountId) || latest.current.settings?.accountSetupAsked?.includes(accountId)) continue
        const policies = await queryClient
          .fetchQuery({ ...scopePoliciesQuery(accountId), networkMode: 'always' })
          .then((d) => d.policies, () => null)
        if (!policies || hasChosenSetup(policies)) continue
        await new Promise<void>((done) => setAsking({ accountId, displayName: account.displayName, toolkit, done }))
      }
    })
    queue.current = run
    return run
  }, [queryClient])

  const appName = asking ? getProvider(asking.toolkit)?.displayName ?? asking.toolkit : ''
  const dialog = asking && (
    <ScopePolicyEditor
      accountId={asking.accountId}
      toolkit={asking.toolkit}
      open
      onSaved={onSaved}
      onOpenChange={(open) => {
        if (open) return
        markAsked(asking.accountId)
        setAsking((current) => (current === asking ? null : current))
        asking.done()
      }}
      header={
        <ConnectionSuccessHeader
          toolkit={asking.toolkit}
          displayName={appName}
          account={{ id: asking.accountId, displayName: asking.displayName }}
          title={`Choose what agents can do with this ${appName} account`}
          subtitle="Cancel keeps your default."
        />
      }
    />
  )

  return { askOnce, markAsked, dialog }
}
