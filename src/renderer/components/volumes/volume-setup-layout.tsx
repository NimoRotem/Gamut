import { createContext, useContext, useEffect, useRef, type ComponentType, type ReactNode } from 'react'
import { ArrowLeft, ChevronRight, Loader2 } from 'lucide-react'
import { useUser } from '@renderer/context/user-context'
import { Button } from '@renderer/components/ui/button'
import { Input } from '@renderer/components/ui/input'
import { Label } from '@renderer/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@renderer/components/ui/select'
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@renderer/components/ui/dialog'
import { VolumeVisibilityLabel, VolumeVisibilitySelect } from './volume-visibility-select'
import type { VolumeDetails } from './volume-details-schema'
import type { VolumeSetupProps } from './volume-setup'

export function VolumeSetupHeader({ title, description, Logo, steps, step }: {
  title: string; description: string; Logo: ComponentType<{ className?: string }>; steps: string[]; step: number
}) {
  const titleRef = useRef<HTMLHeadingElement>(null)
  useEffect(() => { titleRef.current?.focus() }, [step])
  return <DialogHeader className="space-y-4 text-left">
    <ol aria-label="Setup progress" className="flex items-center gap-2 text-xs text-muted-foreground">
      {steps.map((label, index) => <li key={label} aria-current={index === step ? 'step' : undefined} className="flex items-center gap-2">
        {index > 0 && <ChevronRight aria-hidden className="h-3 w-3" />}
        <span className={index === step ? 'font-medium text-foreground' : undefined}>{label}</span>
      </li>)}
    </ol>
    <div className="flex items-center gap-3">
      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-control border bg-muted/40"><Logo className="h-6 w-6" /></div>
      <div className="space-y-1.5"><DialogTitle ref={titleRef} tabIndex={-1} className="outline-none">{title}</DialogTitle><DialogDescription data-volume-setup-description>{description}</DialogDescription></div>
    </div>
  </DialogHeader>
}

/** A host whose drive every member must reach (Team Brain's set-up) makes it Everyone's and leaves out "Who can add this drive?". */
export const VolumeEveryoneOnlyContext = createContext(false)

/**
 * A host that saves the drive itself (Team Brain's set-up) names it, so no set-up asks for a name, and it brings its
 * own Gamut drive screen, which says which drive to use or what to name a new one instead of making it.
 */
export const VolumeHostedSetupContext = createContext<{ GamutDriveScreen: ComponentType<VolumeSetupProps> } | null>(null)

export function VolumeDetailsFields({ value, onChange, disabled, isGlobal = false, children }: {
  value: VolumeDetails; onChange: (value: VolumeDetails) => void; disabled: boolean; isGlobal?: boolean; children: ReactNode
}) {
  const { isAuthMode, isAdmin } = useUser()
  const everyoneOnly = useContext(VolumeEveryoneOnlyContext)
  const hosted = useContext(VolumeHostedSetupContext) !== null
  return <>
    {!hosted && <div className="space-y-2">
      <Label htmlFor="volume-name">Name</Label>
      <Input id="volume-name" value={value.name} onChange={event => onChange({ ...value, name: event.target.value })} maxLength={255} disabled={disabled} required />
    </div>}
    {children}
    {isAuthMode && !everyoneOnly && <div className="space-y-2">
      <Label htmlFor="volume-access">Who can add this drive?</Label>
      {isAdmin ? <VolumeVisibilitySelect id="volume-access" value={value.visibility} disabled={disabled || isGlobal}
        onValueChange={visibility => onChange({ ...value, visibility })} />
        : <p className="text-sm"><VolumeVisibilityLabel value={value.visibility} /></p>}
      {isGlobal && isAdmin && <p className="text-xs text-muted-foreground">Turn off global access before changing visibility.</p>}
    </div>}
    {value.readOnly !== undefined && <div className="space-y-2">
      <Label htmlFor="volume-agent-access">This agent&apos;s access</Label>
      <Select value={value.readOnly ? 'read' : 'write'} disabled={disabled} onValueChange={next => onChange({ ...value, readOnly: next === 'read' })}>
        <SelectTrigger id="volume-agent-access" className="text-sm font-medium"><SelectValue /></SelectTrigger>
        <SelectContent><SelectItem value="write">Can write</SelectItem><SelectItem value="read">Read-only</SelectItem></SelectContent>
      </Select>
    </div>}
  </>
}

export interface VolumeSetupFooterProps {
  onBack?: () => void; onCancel: () => void; isSaving: boolean; disabled: boolean; submitLabel: string
}

/**
 * A host with its own button bar (Team Brain's set-up modal) supplies a footer here,
 * and every drive set-up's Back, Cancel and submit render as that instead of the
 * dialog's footer. It stays inside the set-up's form, so its submit still submits.
 */
export const VolumeSetupFooterContext = createContext<ComponentType<VolumeSetupFooterProps> | null>(null)

export function VolumeSetupFooter(props: VolumeSetupFooterProps) {
  const HostFooter = useContext(VolumeSetupFooterContext)
  if (HostFooter) return <HostFooter {...props} />
  const { onBack, onCancel, isSaving, disabled, submitLabel } = props
  return <DialogFooter className="gap-2 pt-2 sm:space-x-0">
    {onBack && <Button type="button" variant="ghost" className="sm:mr-auto" onClick={onBack} disabled={isSaving}><ArrowLeft className="h-4 w-4" />Back</Button>}
    <Button type="button" variant="outline" onClick={onCancel} disabled={isSaving}>Cancel</Button>
    <Button type="submit" disabled={disabled || isSaving}>{isSaving && <Loader2 className="h-4 w-4 animate-spin" />}{submitLabel}</Button>
  </DialogFooter>
}
