import { useEffect, useRef, useState } from 'react'
import { Plus, X } from 'lucide-react'
import { z } from 'zod'
import { Button } from '@renderer/components/ui/button'
import { Label } from '@renderer/components/ui/label'
import { Input } from '@renderer/components/ui/input'
import { useUpdateSettings } from '@renderer/hooks/use-settings'
import { SettingsCard, SettingsSection } from './setting-row'

const hostname = z.hostname()
const EMPTY_SITES: string[] = []

function isSitePattern(site: string) {
  const host = site.replace(/^\*\./, '').toLowerCase()
  const bracketedAddress = site.startsWith('[') && site.endsWith(']')
  if (!bracketedAddress && !hostname.safeParse(host).success) return false
  // The matcher compares URL hostnames literally. An alias like 127.1 would
  // never match the 127.0.0.1 that the URL parser returns for that address.
  try {
    return new URL(`https://${host}`).hostname === host
  } catch {
    return false
  }
}

function sameSites(left: string[], right: string[]) {
  return left.length === right.length && left.every((site, index) => site === right[index])
}

function siteKey(site: string) {
  return site.toLowerCase().replace(/\.+$/, '')
}

function useSiteList(saved: string[] = EMPTY_SITES) {
  const [draft, setDraft] = useState<string[]>()
  const [input, setInput] = useState('')
  const [error, setError] = useState('')
  const sites = draft ?? saved

  // Follow settings refreshes once the server confirms this list's edits.
  useEffect(() => {
    setDraft(current => current && sameSites(current, saved) ? undefined : current)
  }, [saved])

  function edit(text: string) {
    setInput(text)
    setError('')
  }

  function stage(next: string[]) {
    setDraft(sameSites(next, saved) ? undefined : next)
  }

  function add() {
    if (!input.trim()) return sites
    const patterns = input.split(/[\s,]+/).filter(Boolean)
    const invalid = patterns.find(site => !isSitePattern(site))
    if (invalid) {
      setError(`Enter a hostname such as example.com or *.example.com in place of “${invalid}”.`)
      return
    }
    const existing = new Set(sites.map(siteKey))
    const additions = [...new Set(patterns.map(siteKey))].filter(site => !existing.has(site))
    const next = [...sites, ...additions]
    stage(next)
    edit('')
    return next
  }

  const changed = !sameSites(sites, saved) || !!input.trim()
  function remove(site: string) {
    stage(sites.filter(value => value !== site))
  }
  return { sites, saved, input, error, changed, edit, add, remove }
}

function SiteListField({ id, label, addLabel, hint, list, disabled }: {
  id: string
  label: string
  addLabel: string
  hint: string
  list: ReturnType<typeof useSiteList>
  disabled: boolean
}) {
  const inputRef = useRef<HTMLInputElement>(null)
  return (
    <div className="min-w-0 space-y-2">
      <Label htmlFor={id} className="text-xs">{label}</Label>
      <p id={`${id}-hint`} className="text-[11px] text-muted-foreground">{hint}</p>
      <form
        className="flex items-center gap-2"
        onSubmit={event => {
          event.preventDefault()
          list.add()
          inputRef.current?.focus()
        }}
      >
        <Input
          ref={inputRef}
          id={id}
          className="h-8 min-w-0 bg-background md:text-xs"
          autoCapitalize="none"
          autoComplete="off"
          spellCheck={false}
          placeholder="example.com"
          disabled={disabled}
          value={list.input}
          onChange={event => list.edit(event.target.value)}
          onPaste={event => {
            const pasted = event.clipboardData.getData('text')
            if (!/[\r\n]/.test(pasted)) return
            // Single-line inputs otherwise strip newlines and join two hosts into one.
            event.preventDefault()
            const { value, selectionStart, selectionEnd } = event.currentTarget
            const before = value.slice(0, selectionStart ?? value.length)
            const after = value.slice(selectionEnd ?? value.length)
            list.edit(before + pasted.replace(/[\r\n]+/g, ', ') + after)
          }}
          aria-invalid={!!list.error}
          aria-describedby={`web-site-format ${id}-hint${list.error ? ` ${id}-error` : ''}`}
        />
        <Button type="submit" size="sm" variant="soft" aria-label={addLabel} disabled={disabled || !list.input.trim()}>
          <Plus aria-hidden="true" /> Add
        </Button>
      </form>
      {list.error && <p id={`${id}-error`} role="alert" className="break-words text-xs text-destructive">{list.error}</p>}
      {list.sites.length > 0 && (
        <ul aria-label={label} className="flex flex-wrap gap-1.5">
          {[...new Set(list.sites)].map(site => (
            <li key={site} className="inline-flex max-w-full items-center gap-1 rounded-full border border-border/60 bg-muted/60 py-0.5 pl-2.5 pr-0.5">
              <span className="min-w-0 break-all font-mono text-[11px]">{site}</span>
              <button
                type="button"
                aria-label={`Remove ${site} from ${label.toLowerCase()}`}
                title={`Remove ${site}`}
                disabled={disabled}
                onClick={() => {
                  list.remove(site)
                  inputRef.current?.focus()
                }}
                className="grid size-6 shrink-0 place-items-center rounded-full text-muted-foreground hover:bg-foreground/10 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                <X aria-hidden="true" className="size-3" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

export function WebSiteRules({ allowedSites, blockedSites, disabled }: {
  allowedSites?: string[]
  blockedSites?: string[]
  disabled: boolean
}) {
  const allowed = useSiteList(allowedSites)
  const blocked = useSiteList(blockedSites)
  const update = useUpdateSettings()
  const locked = disabled || update.isPending
  const changed = allowed.changed || blocked.changed
  const save = () => {
    const webAllowedSites = allowed.add()
    const webBlockedSites = blocked.add()
    if (!webAllowedSites || !webBlockedSites) return
    const patch = {
      ...(!sameSites(webAllowedSites, allowed.saved) && { webAllowedSites }),
      ...(!sameSites(webBlockedSites, blocked.saved) && { webBlockedSites }),
    }
    if (Object.keys(patch).length) update.mutate(patch)
  }

  return (
    <SettingsSection title="Site rules">
      <SettingsCard>
        <div className="space-y-3 px-4 py-3">
          <p className="text-xs text-muted-foreground">
            These rules apply to searches and page reads handled by a web provider. Native web tools skip these rules.
          </p>
          <p id="web-site-format" className="text-[11px] text-muted-foreground">
            Use <code>example.com</code> for the domain itself and <code>*.example.com</code> for its subdomains.
          </p>
          <div className="grid gap-4 sm:grid-cols-2">
            <SiteListField id="web-allowed-sites" label="Allowed sites" addLabel="Add allowed site" list={allowed} disabled={locked}
              hint="Leave empty to allow all sites except blocked ones." />
            <SiteListField id="web-blocked-sites" label="Blocked sites" addLabel="Add blocked site" list={blocked} disabled={locked}
              hint="Blocked sites take precedence over allowed sites." />
          </div>
          <div className="flex items-center justify-end gap-3">
            {update.isError && <p role="alert" className="text-xs text-destructive">{update.error?.error || 'Could not save site rules. Try again.'}</p>}
            {update.isSuccess && !changed && <span role="status" className="text-xs text-muted-foreground">Saved</span>}
            <Button type="button" size="sm" disabled={locked || !changed} onClick={save}>
              {update.isPending ? 'Saving…' : 'Save site rules'}
            </Button>
          </div>
        </div>
      </SettingsCard>
    </SettingsSection>
  )
}
