'use client'

import * as React from 'react'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Button } from '@open-mercato/ui/primitives/button'
import { Popover, PopoverContent, PopoverTrigger } from '@open-mercato/ui/primitives/popover'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { useCustomerDictionary } from '../../../../../components/detail/hooks/useCustomerDictionary'
import { getDealTypeFilterOptions, isCustomerDictionaryOrganizationRequired } from '../../../../../components/detail/utils'
import { DEAL_TYPE_FILTER_MAX_VALUES, DEAL_TYPE_ROUTE_KIND, parseDealTypeFilterValues } from '../../../../../lib/dealTypeConstants'
import { ChipButton } from './ChipButton'
import { FilterPopoverShell } from './FilterPopoverShell'

export type DealTypeFilter = { mode: 'all' } | { mode: 'tokens'; tokens: string[] } | { mode: 'unspecified' }

export function getDealTypeFilterParams(filter: DealTypeFilter): [string, string][] {
  if (filter.mode === 'unspecified') return [['dealTypeEmpty', 'true']]
  if (filter.mode === 'tokens') return [...filter.tokens]
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    .map((token) => ['dealType', token])
  return []
}

type DealTypeFilterPopoverProps = {
  value: DealTypeFilter
  onApply: (next: DealTypeFilter) => void
  loadedTokens: Iterable<string>
  organizationId?: string | null
}

function FilterChoice({ label, pressed, disabled, onSelect }: {
  label: string
  pressed: boolean
  disabled?: boolean
  onSelect: () => void
}) {
  return (
    <Button
      type="button"
      variant={pressed ? 'secondary' : 'outline'}
      size="2xs"
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onSelect}
      className="h-auto max-w-full whitespace-normal break-all rounded-full"
    >
      {label}
    </Button>
  )
}

export function DealTypeFilterPopover({ value, onApply, loadedTokens, organizationId }: DealTypeFilterPopoverProps) {
  const translate = useT()
  const scopeVersion = useOrganizationScopeVersion()
  const dictionary = useCustomerDictionary(DEAL_TYPE_ROUTE_KIND, scopeVersion, organizationId)
  const organizationRequired = isCustomerDictionaryOrganizationRequired(dictionary.error)
  const [open, setOpen] = React.useState(false)
  const [draft, setDraft] = React.useState(value)
  const options = React.useMemo(
    () => getDealTypeFilterOptions(
      organizationRequired ? [] : dictionary.data?.entries ?? [],
      [...loadedTokens, ...(value.mode === 'tokens' ? value.tokens : [])],
      translate('customers.deals.dealType.notInList'),
    ),
    [organizationRequired, dictionary.data, loadedTokens, value, translate],
  )
  const label = translate('customers.deals.fields.dealType')
  const allLabel = translate('customers.deals.kanban.filter.all')
  const unspecifiedLabel = translate('customers.deals.dealType.unspecified')
  const chipValue = value.mode === 'tokens'
    ? value.tokens.map((token) => options.find((option) => option.value === token)?.label ?? token).join(', ')
    : value.mode === 'unspecified' ? unspecifiedLabel : allLabel

  const toggleToken = (token: string) => {
    setDraft((current) => {
      const tokens = current.mode === 'tokens' ? current.tokens : []
      const next = tokens.includes(token) ? tokens.filter((item) => item !== token) : [...tokens, token]
      const parsed = parseDealTypeFilterValues(next)
      if (!parsed.ok) return current
      return parsed.tokens.length ? { mode: 'tokens', tokens: parsed.tokens } : { mode: 'all' }
    })
  }
  const apply = () => {
    onApply(draft)
    setOpen(false)
  }
  const handleOpenChange = (next: boolean) => {
    if (next) setDraft(value)
    setOpen(next)
  }
  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <ChipButton label={label} value={chipValue} active={value.mode !== 'all'} />
      </PopoverTrigger>
      <PopoverContent
        align="start"
        collisionPadding={8}
        aria-label={label}
        className="w-96 min-w-0 max-w-[var(--radix-popover-content-available-width)] overflow-hidden rounded-xl border-border p-0 shadow-xl"
        onKeyDown={(event) => {
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
            event.preventDefault()
            apply()
          }
        }}
      >
        <FilterPopoverShell
          title={translate('customers.deals.kanban.filter.title', { label })}
          onApply={apply}
          onCancel={() => setOpen(false)}
          onClose={() => setOpen(false)}
        >
          {dictionary.isLoading && <Spinner size="sm" />}
          {organizationRequired && (
            <p className="text-sm text-muted-foreground">{translate('customers.deals.kanban.filter.dealTypes.organizationRequired')}</p>
          )}
          <div className="flex flex-wrap gap-2">
            <FilterChoice label={allLabel} pressed={draft.mode === 'all'} onSelect={() => setDraft({ mode: 'all' })} />
            <FilterChoice label={unspecifiedLabel} pressed={draft.mode === 'unspecified'} onSelect={() => setDraft({ mode: 'unspecified' })} />
            {open && options.map((option) => {
              const pressed = draft.mode === 'tokens' && draft.tokens.includes(option.value)
              return (
                <FilterChoice
                  key={option.value}
                  label={option.label}
                  pressed={pressed}
                  disabled={draft.mode === 'tokens' && draft.tokens.length >= DEAL_TYPE_FILTER_MAX_VALUES && !pressed}
                  onSelect={() => toggleToken(option.value)}
                />
              )
            })}
          </div>
        </FilterPopoverShell>
      </PopoverContent>
    </Popover>
  )
}
