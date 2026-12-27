'use client'

import * as React from 'react'
import { usePathname, useRouter } from 'next/navigation'
import { Check, ChevronDown, SlidersHorizontal, X } from 'lucide-react'
import { Button } from '@open-mercato/storefront-ui/primitives/button'
import { Checkbox } from '@open-mercato/storefront-ui/primitives/checkbox'
import { Input } from '@open-mercato/storefront-ui/primitives/input'
import { Popover } from '@open-mercato/storefront-ui/primitives/popover'
import { Select } from '@open-mercato/storefront-ui/primitives/select'
import { Sheet } from '@open-mercato/storefront-ui/primitives/sheet'
import { PROMOTED_FILTERS, appliedFilters, clearFilters, countActiveFilters, facetLabel, toListingHref, toggleOption, toggleTag, tracksAvailability, usefulOptionFacets, usefulTags, type ListingState } from '@/lib/listing'
import type { StorefrontFacets, StorefrontSort } from '@/lib/types'
import type { MessageKey } from '@/i18n'
import { useT } from './translations'

type FacetValue = { code: string; label: string; count: number }

const CHIP = 'group rounded-sf-chip'
const CHIP_IDLE = 'data-[state=open]:border-foreground data-[state=open]:bg-muted'
const CHIP_CHEVRON = 'size-4 transition-transform group-data-[state=open]:rotate-180'

/** What a filter chip shows once something is chosen: the first value, and how many more. */
function chosenLabel(label: string, chosen: string[]): string {
  if (!chosen.length) return label
  return chosen.length === 1 ? `${label}: ${chosen[0]}` : `${label}: ${chosen[0]} +${chosen.length - 1}`
}

/** A filter chip: outlined while idle, marked while its list is open, filled with the chosen value once it narrows the list. */
function FilterChip({ label, selected, values, onToggle }: { label: string; selected: string[]; values: FacetValue[]; onToggle: (code: string) => void }) {
  const chosen = values.filter((value) => selected.includes(value.code)).map((value) => value.label)
  const active = selected.length > 0
  return (
    <Popover>
      <Popover.Trigger asChild>
        <Button variant={active ? 'default' : 'outline'} size="sm" trailingIcon={<ChevronDown aria-hidden="true" className={CHIP_CHEVRON} />} className={active ? CHIP : `${CHIP} ${CHIP_IDLE}`}>
          {chosenLabel(label, chosen.length ? chosen : selected)}
        </Button>
      </Popover.Trigger>
      <Popover.Content align="start" sideOffset={6} aria-label={label} className="flex max-h-80 w-56 flex-col overflow-y-auto p-1.5">
        {values.map((value) => {
          const checked = selected.includes(value.code)
          return (
            <Checkbox
              key={value.code}
              label={<span className="flex items-baseline gap-2">{value.label}<span className="text-sf-body-xs text-muted-foreground">{value.count}</span></span>}
              checked={checked}
              disabled={!checked && value.count === 0}
              onCheckedChange={() => onToggle(value.code)}
              className="rounded-sf-badge px-2.5 py-1.5 hover:bg-muted"
            />
          )
        })}
      </Popover.Content>
    </Popover>
  )
}

function parsePriceInput(value: string): number | null {
  const normalized = value.trim().replace(',', '.')
  if (!normalized) return null
  const amount = Number(normalized)
  return Number.isFinite(amount) && amount >= 0 ? amount : null
}

function PriceFields({ state, facets, onChange, error }: { state: ListingState; facets: StorefrontFacets; onChange: (min: string, max: string) => void; error?: string }) {
  const t = useT()
  const currency = facets.priceRange?.currencyCode ?? ''
  const [min, setMin] = React.useState(state.priceMin === null ? '' : String(state.priceMin))
  const [max, setMax] = React.useState(state.priceMax === null ? '' : String(state.priceMax))
  return (
    <div className="flex flex-col gap-2">
      <div className="grid grid-cols-2 gap-3">
        <Input.Field label={`${t('filters.priceMin')} ${currency}`.trim()}>
          <Input
            inputMode="decimal"
            value={min}
            placeholder={facets.priceRange ? String(Math.floor(facets.priceRange.min)) : undefined}
            onChange={(event) => { setMin(event.target.value); onChange(event.target.value, max) }}
          />
        </Input.Field>
        <Input.Field label={`${t('filters.priceMax')} ${currency}`.trim()}>
          <Input
            inputMode="decimal"
            value={max}
            placeholder={facets.priceRange ? String(Math.ceil(facets.priceRange.max)) : undefined}
            onChange={(event) => { setMax(event.target.value); onChange(min, event.target.value) }}
          />
        </Input.Field>
      </div>
      {error ? <p role="alert" className="text-sf-body-xs text-status-error-text">{error}</p> : null}
    </div>
  )
}

function usePriceDraft(state: ListingState) {
  const [draft, setDraft] = React.useState<{ min: string; max: string } | null>(null)
  const resolved = React.useMemo(() => {
    const priceMin = draft ? parsePriceInput(draft.min) : state.priceMin
    const priceMax = draft ? parsePriceInput(draft.max) : state.priceMax
    return { priceMin, priceMax, invalid: priceMin !== null && priceMax !== null && priceMin > priceMax }
  }, [draft, state.priceMax, state.priceMin])
  return { resolved, setDraft }
}

function priceLabel(t: ReturnType<typeof useT>, min: number | null, max: number | null): string {
  if (min !== null && max !== null) return t('filters.applied.priceBetween', { min, max })
  return min !== null ? t('filters.applied.priceFrom', { min }) : t('filters.applied.priceTo', { max: max ?? 0 })
}

function PriceChip({ state, facets, onApply }: { state: ListingState; facets: StorefrontFacets; onApply: (min: number | null, max: number | null) => void }) {
  const t = useT()
  const [open, setOpen] = React.useState(false)
  const { resolved, setDraft } = usePriceDraft(state)
  const active = state.priceMin !== null || state.priceMax !== null
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <Button variant={active ? 'default' : 'outline'} size="sm" trailingIcon={<ChevronDown aria-hidden="true" className={CHIP_CHEVRON} />} className={active ? CHIP : `${CHIP} ${CHIP_IDLE}`}>
          {active ? `${t('filters.price')}: ${priceLabel(t, state.priceMin, state.priceMax)}` : t('filters.price')}
        </Button>
      </Popover.Trigger>
      <Popover.Content align="start" sideOffset={6} aria-label={t('filters.price')} className="w-72 p-3">
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            if (resolved.invalid) return
            onApply(resolved.priceMin, resolved.priceMax)
            setOpen(false)
          }}
        >
          <PriceFields state={state} facets={facets} onChange={(min, max) => setDraft({ min, max })} error={resolved.invalid ? t('filters.priceInvalid') : undefined} />
          <Button type="submit" fullWidth disabled={resolved.invalid}>{t('filters.apply')}</Button>
        </form>
      </Popover.Content>
    </Popover>
  )
}

const VISIBLE_CHOICES = 5

/** Shows the first five choices; the rest open on request, and a chosen one is never hidden. */
function ChoiceGroup<Choice extends { key: string; checked: boolean }>({ legend, choices, render }: { legend: string; choices: Choice[]; render: (choice: Choice) => React.ReactNode }) {
  const t = useT()
  const [expanded, setExpanded] = React.useState(false)
  const hidden = expanded ? [] : choices.slice(VISIBLE_CHOICES).filter((choice) => !choice.checked)
  const visible = expanded ? choices : choices.filter((choice) => !hidden.includes(choice))
  return (
    <fieldset className="flex flex-wrap gap-2">
      <legend className="mb-3 text-sf-body-sm">{legend}</legend>
      {visible.map((choice) => <React.Fragment key={choice.key}>{render(choice)}</React.Fragment>)}
      {hidden.length ? (
        <Button type="button" variant="link" className="px-1" onClick={() => setExpanded(true)}>{t('filters.showMore', { count: hidden.length })}</Button>
      ) : null}
    </fieldset>
  )
}

function FilterSheet({ state, facets, categorySlug, onApply, trigger, side }: { state: ListingState; facets: StorefrontFacets; categorySlug: string | null; onApply: (next: ListingState) => void; trigger: React.ReactNode; side: 'bottom' | 'right' }) {
  const t = useT()
  const [open, setOpen] = React.useState(false)
  const [draft, setDraft] = React.useState(state)
  const [count, setCount] = React.useState<number | null>(null)
  const { resolved, setDraft: setPriceDraft } = usePriceDraft(state)
  const effective = React.useMemo<ListingState>(
    () => ({ ...draft, priceMin: resolved.invalid ? null : resolved.priceMin, priceMax: resolved.invalid ? null : resolved.priceMax, page: 1 }),
    [draft, resolved],
  )

  React.useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    const timer = setTimeout(async () => {
      const href = toListingHref('/api/listing-count', effective)
      const separator = href.includes('?') ? '&' : '?'
      const url = categorySlug ? `${href}${separator}categorySlug=${encodeURIComponent(categorySlug)}` : href
      try {
        const response = await fetch(url, { signal: controller.signal })
        const body = (await response.json()) as { total: number | null }
        setCount(body.total)
      } catch {
        setCount(null)
      }
    }, 300)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [categorySlug, effective, open])

  const showLabel = count === null ? t('filters.show') : count === 1 ? t('filters.showCountOne') : t('filters.showCount', { count })

  return (
    <Sheet open={open} onOpenChange={(next) => { setOpen(next); if (next) setDraft(state) }}>
      <Sheet.Trigger asChild>{trigger}</Sheet.Trigger>
      <Sheet.Content side={side} closeLabel={t('nav.close')}>
        <Sheet.Header>
          <Sheet.Title>{t('filters.title')}</Sheet.Title>
        </Sheet.Header>
        <Sheet.Body className="flex flex-col gap-6">
          {usefulOptionFacets(facets, draft).map((option) => (
            <ChoiceGroup
              key={option.code}
              legend={facetLabel(option.code, option.label)}
              choices={option.values.map((value) => ({ key: value.code, checked: draft.options[option.code]?.includes(value.code) ?? false, value }))}
              render={({ checked, value }) => (
                <Checkbox
                  variant="chip"
                  label={value.label}
                  trailing={String(value.count)}
                  checked={checked}
                  unavailable={!checked && value.count === 0}
                  onCheckedChange={() => setDraft((current) => toggleOption(current, option.code, value.code))}
                />
              )}
            />
          ))}
          {usefulTags(facets, draft).length ? (
            <ChoiceGroup
              legend={t('filters.tags')}
              choices={facets.tags.map((tag) => ({ key: tag.slug, checked: draft.tagSlugs.includes(tag.slug), tag }))}
              render={({ checked, tag }) => (
                <Checkbox
                  variant="chip"
                  label={tag.label}
                  trailing={String(tag.count)}
                  checked={checked}
                  unavailable={!checked && tag.count === 0}
                  onCheckedChange={() => setDraft((current) => toggleTag(current, tag.slug))}
                />
              )}
            />
          ) : null}
          {facets.priceRange ? (
            <fieldset>
              <legend className="mb-3 text-sf-body-sm">{t('filters.price')}</legend>
              <PriceFields state={state} facets={facets} onChange={(min, max) => setPriceDraft({ min, max })} error={resolved.invalid ? t('filters.priceInvalid') : undefined} />
            </fieldset>
          ) : null}
          {tracksAvailability(facets, draft) ? (
            <fieldset className="flex flex-wrap gap-2">
              <legend className="mb-3 text-sf-body-sm">{t('filters.availability')}</legend>
              <Checkbox
                variant="chip"
                label={t('filters.inStock')}
                checked={draft.availability === 'in_stock'}
                onCheckedChange={(checked) => setDraft((current) => ({ ...current, availability: checked ? 'in_stock' : 'all' }))}
              />
            </fieldset>
          ) : null}
        </Sheet.Body>
        <Sheet.Footer className="grid grid-cols-2">
          <Button
            variant="outline"
            fullWidth
            onClick={() => {
              setDraft(clearFilters(state))
              setPriceDraft({ min: '', max: '' })
            }}
          >
            {t('filters.clear')}
          </Button>
          <Sheet.Close asChild>
            <Button fullWidth disabled={resolved.invalid} onClick={() => onApply(effective)}>{showLabel}</Button>
          </Sheet.Close>
        </Sheet.Footer>
      </Sheet.Content>
    </Sheet>
  )
}

const BAR_BUTTON = 'flex h-10 cursor-pointer items-center gap-2 rounded-sf-button px-4 text-sf-body-sm outline-none focus-visible:shadow-focus'

function sortLabelKey(sort: StorefrontSort): MessageKey {
  return `sort.${sort}` as MessageKey
}

function SortSelect({ sorts, applied, onChange }: { sorts: StorefrontSort[]; applied: StorefrontSort; onChange: (sort: StorefrontSort) => void }) {
  const t = useT()
  return (
    <div className="flex shrink-0 items-center gap-2">
      <span id="listing-sort-label" className="text-sf-body-sm text-muted-foreground">{t('sort.label')}</span>
      <Select value={applied} onValueChange={(value) => onChange(value as StorefrontSort)}>
        <Select.Trigger size="sm" aria-labelledby="listing-sort-label listing-sort-value" className="w-auto gap-2 rounded-sf-chip border-border px-3">
          <span id="listing-sort-value"><Select.Value /></span>
        </Select.Trigger>
        <Select.Content align="end">
          {sorts.map((sort) => <Select.Item key={sort} value={sort}>{t(sortLabelKey(sort))}</Select.Item>)}
        </Select.Content>
      </Select>
    </div>
  )
}

function SortSheet({ sorts, applied, onChange }: { sorts: StorefrontSort[]; applied: StorefrontSort; onChange: (sort: StorefrontSort) => void }) {
  const t = useT()
  return (
    <Sheet>
      <Sheet.Trigger asChild>
        <button type="button" aria-label={t('sort.prefix', { label: t(sortLabelKey(applied)) })} className={BAR_BUTTON}>
          {t(sortLabelKey(applied))}
          <ChevronDown aria-hidden="true" className="size-4" />
        </button>
      </Sheet.Trigger>
      <Sheet.Content side="bottom" closeLabel={t('nav.close')}>
        <Sheet.Header>
          <Sheet.Title>{t('sort.label')}</Sheet.Title>
        </Sheet.Header>
        <Sheet.Body>
          <ul className="flex flex-col divide-y divide-border">
            {sorts.map((sort) => (
              <li key={sort}>
                <Sheet.Close asChild>
                  <button
                    type="button"
                    aria-current={sort === applied ? 'true' : undefined}
                    onClick={() => onChange(sort)}
                    className="flex w-full cursor-pointer items-center justify-between rounded-sf-badge py-4 text-left text-sf-body outline-none focus-visible:shadow-focus"
                  >
                    {t(sortLabelKey(sort))}
                    {sort === applied ? <Check aria-hidden="true" className="size-5" /> : null}
                  </button>
                </Sheet.Close>
              </li>
            ))}
          </ul>
        </Sheet.Body>
      </Sheet.Content>
    </Sheet>
  )
}

export type ListingToolbarProps = {
  state: ListingState
  facets: StorefrontFacets
  availableSorts: StorefrontSort[]
  appliedSort: StorefrontSort
  categorySlug: string | null
}

function useListingNavigation(state: ListingState, availableSorts: StorefrontSort[], appliedSort: StorefrontSort) {
  const router = useRouter()
  const pathname = usePathname()
  const [pending, startTransition] = React.useTransition()
  const [optimistic, setOptimistic] = React.useOptimistic(state)

  const navigate = React.useCallback((next: ListingState) => {
    startTransition(() => {
      setOptimistic(next)
      router.push(toListingHref(pathname, next), { scroll: false })
    })
  }, [pathname, router, setOptimistic])

  const sorts = availableSorts.includes(appliedSort) ? availableSorts : [appliedSort, ...availableSorts]
  const changeSort = (sort: StorefrontSort) => navigate({ ...optimistic, sort, page: 1 })
  return { pending, optimistic, navigate, sorts, changeSort }
}

/**
 * Desktop filter row: at most three filters that can still narrow the list, then one button for the full panel.
 * Phones use `ListingMobileBar`, which must render after the product grid so it can stick to the bottom.
 */
export function ListingFilters({ state, facets, availableSorts, appliedSort, categorySlug }: ListingToolbarProps) {
  const t = useT()
  const { pending, optimistic, navigate, sorts, changeSort } = useListingNavigation(state, availableSorts, appliedSort)
  const options = usefulOptionFacets(facets, optimistic)
  const tags = usefulTags(facets, optimistic)
  const showPrice = facets.priceRange !== null || optimistic.priceMin !== null || optimistic.priceMax !== null
  const chips: Array<{ key: string; active: boolean; node: React.ReactNode }> = [
    ...options.map((option) => {
      const selected = optimistic.options[option.code] ?? []
      return {
        key: option.code,
        active: selected.length > 0,
        node: <FilterChip key={option.code} label={facetLabel(option.code, option.label)} selected={selected} values={option.values} onToggle={(code) => navigate(toggleOption(optimistic, option.code, code))} />,
      }
    }),
    ...(tags.length ? [{
      key: 'tags',
      active: optimistic.tagSlugs.length > 0,
      node: <FilterChip key="tags" label={t('filters.tags')} selected={optimistic.tagSlugs} values={tags.map((tag) => ({ code: tag.slug, label: tag.label, count: tag.count }))} onToggle={(slug) => navigate(toggleTag(optimistic, slug))} />,
    }] : []),
    ...(showPrice ? [{
      key: 'price',
      active: optimistic.priceMin !== null || optimistic.priceMax !== null,
      node: <PriceChip key="price" state={optimistic} facets={facets} onApply={(priceMin, priceMax) => navigate({ ...optimistic, priceMin, priceMax, page: 1 })} />,
    }] : []),
  ]
  const shown = chips.filter((chip, index) => index < PROMOTED_FILTERS || chip.active)
  const hasFilters = chips.length > 0 || tracksAvailability(facets, optimistic)
  const stockFiltered = optimistic.availability !== 'all'
  const anyActive = stockFiltered || chips.some((chip) => chip.active)

  return (
    <div role="group" aria-label={t('filters.toolbar')} aria-busy={pending || undefined} className="hidden h-14 items-center gap-6 lg:flex">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {shown.map((chip) => chip.node)}
        {hasFilters ? (
          <FilterSheet
            side="right"
            state={optimistic}
            facets={facets}
            categorySlug={categorySlug}
            onApply={navigate}
            trigger={(
              <Button variant={stockFiltered ? 'default' : 'ghost'} size="sm" leadingIcon={<SlidersHorizontal aria-hidden="true" className="size-4" />} className="rounded-sf-chip">
                {stockFiltered ? `${t('filters.all')}: ${t('filters.inStock')}` : t('filters.all')}
              </Button>
            )}
          />
        ) : null}
        {anyActive ? <Button variant="link" size="sm" className="ml-2" onClick={() => navigate(clearFilters(optimistic))}>{t('filters.clear')}</Button> : null}
      </div>
      <SortSelect sorts={sorts} applied={appliedSort} onChange={changeSort} />
    </div>
  )
}

/** Chosen filters as removable chips with one "clear all", for phones and tablets; the desktop chips carry their own choice. */
export function ListingApplied({ state, facets, availableSorts, appliedSort }: ListingToolbarProps) {
  const t = useT()
  const { pending, optimistic, navigate } = useListingNavigation(state, availableSorts, appliedSort)
  const entries = appliedFilters(optimistic, facets, {
    inStock: t('filters.inStock'),
    price: (min, max) => (min !== null && max !== null ? t('filters.applied.priceBetween', { min, max }) : min !== null ? t('filters.applied.priceFrom', { min }) : t('filters.applied.priceTo', { max: max ?? 0 })),
  })
  if (!entries.length) return null
  return (
    <ul aria-label={t('filters.applied')} aria-busy={pending || undefined} className="flex flex-wrap items-center gap-2 px-sf-gutter-sm py-3 sm:px-sf-gutter-md lg:hidden">
      {entries.map((entry) => (
        <li key={entry.key}>
          <button
            type="button"
            aria-label={t('filters.remove', { label: entry.label })}
            onClick={() => navigate(entry.next)}
            className="flex h-8 cursor-pointer items-center gap-1.5 rounded-sf-chip bg-sf-surface pl-3 pr-2 text-sf-body-sm outline-none hover:bg-sf-surface-tint focus-visible:shadow-focus"
          >
            {entry.label}
            <X aria-hidden="true" className="size-3.5" />
          </button>
        </li>
      ))}
      <li>
        <Button variant="link" size="sm" onClick={() => navigate(clearFilters(optimistic))}>{t('filters.clear')}</Button>
      </li>
    </ul>
  )
}

export function ListingMobileBar({ state, facets, availableSorts, appliedSort, categorySlug }: ListingToolbarProps) {
  const t = useT()
  const { pending, optimistic, navigate, sorts, changeSort } = useListingNavigation(state, availableSorts, appliedSort)
  const activeCount = countActiveFilters(optimistic)

  return (
    <div aria-busy={pending || undefined} className="pointer-events-none sticky bottom-4 z-sticky flex justify-center pt-4 lg:hidden">
      <div className="pointer-events-auto flex h-12 items-center rounded-sf-card bg-primary px-2 text-primary-foreground shadow-lg">
        <FilterSheet
          side="bottom"
          state={optimistic}
          facets={facets}
          categorySlug={categorySlug}
          onApply={navigate}
          trigger={(
            <button type="button" aria-label={activeCount ? t('filters.buttonCount', { count: activeCount }) : undefined} className={BAR_BUTTON}>
              {t('filters.button')}
              {activeCount ? <span aria-hidden="true" className="flex size-5 items-center justify-center rounded-full bg-primary-foreground text-sf-body-xs text-primary">{activeCount}</span> : null}
            </button>
          )}
        />
        <span aria-hidden="true" className="h-6 w-px bg-sf-primary-soft" />
        <SortSheet sorts={sorts} applied={appliedSort} onChange={changeSort} />
      </div>
    </div>
  )
}
