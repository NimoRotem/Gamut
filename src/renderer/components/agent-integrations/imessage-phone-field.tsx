import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { Check, ChevronDown, Search } from 'lucide-react'
import { Button } from '@renderer/components/ui/button'
import { Input } from '@renderer/components/ui/input'
import { Label } from '@renderer/components/ui/label'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { PHONE_COUNTRIES, parseInternationalPhoneNumber, type PhoneCountry } from '@renderer/lib/phone-country'
import { cn } from '@shared/lib/utils/cn'
import './imessage-phone-field.css'

export interface IMessagePhoneValue {
  country: PhoneCountry
  nationalNumber: string
}

function searchText(text: string) {
  return text.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase()
}

const countryAliases: Partial<Record<string, string>> = { US: 'USA America', GB: 'UK Great Britain' }

export function IMessagePhoneField({ value, onChange, disabled }: {
  value: IMessagePhoneValue
  onChange: (value: IMessagePhoneValue) => void
  disabled?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)
  const listId = useId()
  const phoneId = useId()
  const { country, nationalNumber } = value

  const needle = searchText(query.trim())
  const options = needle ? PHONE_COUNTRIES.filter(option => (
    searchText(option.name).includes(needle) || option.isoCode.toLowerCase() === needle ||
    searchText(countryAliases[option.isoCode] ?? '').includes(needle) ||
    option.callingCode.startsWith(needle.startsWith('+') ? needle : `+${needle}`)
  )) : PHONE_COUNTRIES
  const activeCountry = options[active]

  useEffect(() => {
    if (open) listRef.current?.querySelector('[data-active=true]')?.scrollIntoView?.({ block: 'nearest' })
  }, [open, activeCountry])

  const changeOpen = (next: boolean) => {
    setOpen(next)
    setQuery('')
    setActive(next ? PHONE_COUNTRIES.indexOf(country) : 0)
  }

  const selectCountry = (selected: PhoneCountry) => {
    onChange({ country: selected, nationalNumber })
    changeOpen(false)
  }

  const onSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (options.length === 0) return
      const direction = event.key === 'ArrowDown' ? 1 : -1
      setActive(index => (index + direction + options.length) % options.length)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      if (activeCountry) selectCountry(activeCountry)
    }
  }

  return <div>
    <Label htmlFor={phoneId} className="text-xs font-normal">Your phone number</Label>
    <div className="mt-1.5 flex items-center gap-2">
      <Popover open={open} onOpenChange={changeOpen} modal>
        <PopoverTrigger asChild>
          <Button type="button" variant="outline" disabled={disabled}
            aria-label={`Country code, ${country.name} ${country.callingCode}`}
            className="shrink-0 gap-1.5 px-2.5 font-normal shadow-none">
            <span aria-hidden="true" className="imessage-country-flag text-base leading-none">{country.flag}</span>
            <span className="tabular-nums">{country.callingCode}</span>
            <ChevronDown aria-hidden="true" className="opacity-60" />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" collisionPadding={8} aria-label="Select a country code"
          className="w-[min(20rem,calc(100vw-1rem))] overflow-hidden p-0" onWheel={event => event.stopPropagation()}>
          <div className="flex items-center gap-2 border-b px-3">
            <Search aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
            <input role="combobox" aria-label="Search countries" aria-expanded aria-autocomplete="list"
              aria-controls={listId} aria-activedescendant={activeCountry ? `${listId}-${activeCountry.isoCode}` : undefined}
              placeholder="Search country or code…" value={query} autoComplete="off" spellCheck={false}
              onChange={event => { setQuery(event.target.value); setActive(0) }} onKeyDown={onSearchKeyDown}
              className="h-9 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground" />
          </div>
          {options.length === 0 && <p role="status" className="px-3 py-5 text-center text-sm text-muted-foreground">No countries found.</p>}
          <div ref={listRef} id={listId} role="listbox" aria-label="Countries and calling codes"
            className="max-h-[min(15rem,calc(var(--radix-popover-content-available-height)_-_2.5rem))] overflow-y-auto overscroll-contain p-1">
            {options.map((option, index) => {
              const selected = country.isoCode === option.isoCode
              return <button key={option.isoCode} id={`${listId}-${option.isoCode}`} type="button" role="option" tabIndex={-1}
                aria-label={`${option.name} ${option.callingCode}`} aria-selected={selected}
                data-active={index === active} onClick={() => selectCountry(option)}
                onMouseMove={() => setActive(index)} onMouseDown={event => event.preventDefault()}
                className={cn('flex w-full items-center gap-2 rounded-item px-2 py-1.5 text-left text-sm', index === active && 'bg-accent text-accent-foreground')}>
                <span aria-hidden="true" className="imessage-country-flag w-6 shrink-0 text-center text-base leading-none">{option.flag}</span>
                <span className="min-w-0 flex-1 truncate">{option.name}</span>
                <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{option.callingCode}</span>
                <Check aria-hidden="true" className={cn('size-4 shrink-0', !selected && 'invisible')} />
              </button>
            })}
          </div>
        </PopoverContent>
      </Popover>
      <Input id={phoneId} type="tel" autoComplete="tel" disabled={disabled} value={nationalNumber}
        placeholder={country.isoCode === 'US' ? '(555) 123-4567' : undefined}
        onChange={event => {
          const number = event.target.value
          onChange(parseInternationalPhoneNumber(number, country) ?? { country, nationalNumber: number })
        }}
        className="min-w-0 flex-1 bg-background shadow-none" />
    </div>
  </div>
}
