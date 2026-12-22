import { useRef } from 'react'
import { toast } from 'sonner'
import { Pencil } from 'lucide-react'
import { ServiceIcon } from '@renderer/components/ui/service-icon'
import { InlineEditableTitle, type InlineEditableTitleHandle } from '@renderer/components/ui/inline-editable-title'
import { useRenameConnectedAccount } from '@renderer/hooks/use-connected-accounts'
import { getProvider } from '@shared/lib/account-providers/service-catalog'

interface ConnectionSuccessHeaderProps {
  toolkit: string
  displayName: string
  account?: { id: string; displayName: string }
  title?: string
  subtitle?: string
}

export function ConnectionSuccessHeader({ toolkit, displayName, account, title, subtitle }: ConnectionSuccessHeaderProps) {
  const rename = useRenameConnectedAccount()
  const nameRef = useRef<InlineEditableTitleHandle>(null)
  const canRename = !getProvider(toolkit)?.fixedName
  return (
    <div className="flex flex-col items-center gap-2 py-2">
      <div className="h-12 w-12 rounded-full bg-green-100 flex items-center justify-center">
        <ServiceIcon slug={toolkit} fallback="oauth" className="h-6 w-6 text-green-600" />
      </div>
      <div className="flex flex-col items-center text-center">
        <p className="text-base font-medium">
          {title ?? <><span className="capitalize">{displayName}</span> Successfully Connected!</>}
        </p>
        {account && (
          <div className="group/name flex h-7 w-full items-center justify-center gap-1">
            <InlineEditableTitle
              ref={nameRef}
              value={account.displayName}
              canEdit={canRename}
              isSaving={rename.isPending}
              onSave={async (value) => { await rename.mutateAsync({ accountId: account.id, displayName: value }) }}
              onError={(error) => toast.error('Could not rename the account', { description: error instanceof Error ? error.message : undefined })}
              readOnlyAs="h2"
              displayClassName="text-sm text-muted-foreground"
              inputClassName="h-7 text-sm"
              editContainerClassName="w-full origin-center"
              saveButtonClassName="h-7 w-7"
              ariaLabel="Account name"
            />
            {canRename && (
              <button
                type="button"
                aria-label="Rename account"
                onClick={() => nameRef.current?.startEditing()}
                className="rounded-sm p-0.5 text-muted-foreground hover:text-foreground group-has-[input]/name:hidden"
              >
                <Pencil className="h-3 w-3" aria-hidden />
              </button>
            )}
          </div>
        )}
        <p className="text-xs text-muted-foreground mt-1">
          {subtitle ?? 'Configure what agents can do with this account.'}
        </p>
      </div>
    </div>
  )
}
