"use client"

import * as React from 'react'
import { MAX_STORED_FILTER_VALUES } from '@open-mercato/shared/modules/dashboard/blockQuery'
import { Link2, Plus, Tag as TagIcon, UserRound, X } from 'lucide-react'
import { cn } from '@open-mercato/shared/lib/utils'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import type { DashboardDeclaredFilter } from '@open-mercato/shared/modules/dashboard/widgets'
import { Button } from '@open-mercato/ui/primitives/button'
import { ButtonGroup } from '@open-mercato/ui/primitives/button-group'
import { Checkbox } from '@open-mercato/ui/primitives/checkbox'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Popover, PopoverContent, PopoverTrigger } from '@open-mercato/ui/primitives/popover'
import { SearchInput } from '@open-mercato/ui/primitives/search-input'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import type { AnalyticsFilterValue } from '../analyticsCatalog'

const SEARCH_THRESHOLD = 8
const COMMIT_DELAY_MS = 350
const FIELD_ICON = { user: UserRound, option: TagIcon, reference: Link2 } as const

/** A declared dashboard filter keyed by the field the pills show it under. */
export type KeyedDeclaredFilter = DashboardDeclaredFilter & { key: string }

export type FilterPillField = {
  key: string
  label: string
  kind: keyof typeof FIELD_ICON
  /** Values the field can offer, with labels; loaded when a pill first opens. */
  loadValues: () => Promise<AnalyticsFilterValue[]>
}

export type FilterPillsProps = {
  fields: FilterPillField[]
  value: KeyedDeclaredFilter[]
  onChange: (next: KeyedDeclaredFilter[]) => void
  /** Most filters the host stores. */
  max: number
  className?: string
  /** Rendered after the add button, for example a reset action. */
  trailing?: React.ReactNode
}

type Selection = { values: string[]; includeEmpty: boolean }

function selectionOf(filter: KeyedDeclaredFilter | undefined): Selection {
  return { values: (filter?.values ?? []).map(String), includeEmpty: filter?.includeEmpty === true }
}

function isEmptySelection(selection: Selection): boolean {
  return selection.values.length === 0 && !selection.includeEmpty
}

function sameSelection(left: Selection, right: Selection): boolean {
  return left.includeEmpty === right.includeEmpty
    && left.values.length === right.values.length
    && left.values.every((entry, index) => entry === right.values[index])
}

/**
 * Applied filters as a row of pills (field, condition, values, remove) with an add button. Every
 * change is applied as it is made; ticking several values in a row is sent as one change.
 */
export function FilterPills({ fields, value, onChange, max, className, trailing }: FilterPillsProps) {
  const t = useT()
  const [draftKey, setDraftKey] = React.useState<string | null>(null)
  const [addOpen, setAddOpen] = React.useState(false)
  const [options, setOptions] = React.useState<Record<string, AnalyticsFilterValue[]>>({})
  const requestedRef = React.useRef(new Set<string>())
  const pickedRef = React.useRef(false)

  const ensureOptions = React.useCallback((field: FilterPillField) => {
    if (requestedRef.current.has(field.key)) return
    requestedRef.current.add(field.key)
    void field.loadValues().then((loaded) => setOptions((current) => ({ ...current, [field.key]: loaded })))
  }, [])

  const fieldKeys = fields.map((field) => field.key).join('|')
  const appliedKeys = value.map((filter) => filter.key).join('|')
  React.useEffect(() => {
    requestedRef.current = new Set()
    setOptions({})
  }, [fieldKeys])
  React.useEffect(() => {
    for (const field of fields) {
      if (appliedKeys.split('|').includes(field.key)) ensureOptions(field)
    }
  }, [appliedKeys, ensureOptions, fieldKeys, fields])

  const shownKeys = [...value.map((filter) => filter.key), ...(draftKey && !value.some((filter) => filter.key === draftKey) ? [draftKey] : [])]
  const unusedFields = fields.filter((field) => !shownKeys.includes(field.key))
  const canAdd = unusedFields.length > 0 && shownKeys.length < max

  const replace = React.useCallback((key: string, operator: KeyedDeclaredFilter['operator'], selection: Selection) => {
    const next: KeyedDeclaredFilter | null = isEmptySelection(selection)
      ? null
      : { key, operator, values: selection.values, ...(selection.includeEmpty ? { includeEmpty: true } : {}) }
    const exists = value.some((filter) => filter.key === key)
    if (!next) {
      if (exists) onChange(value.filter((filter) => filter.key !== key))
      return
    }
    onChange(exists ? value.map((filter) => (filter.key === key ? next : filter)) : [...value, next])
  }, [onChange, value])

  if (fields.length === 0 && value.length === 0) return null

  return (
    <div className={cn('flex min-w-0 flex-wrap items-center gap-2', className)} data-slot="filter-pills">
      {shownKeys.map((key) => {
        const field = fields.find((candidate) => candidate.key === key)
        const filter = value.find((candidate) => candidate.key === key)
        return (
          <FilterPill
            key={key}
            fieldKey={key}
            label={field?.label ?? key}
            kind={field?.kind ?? 'option'}
            filter={filter}
            options={options[key]}
            startOpen={draftKey === key}
            onOpen={() => { if (field) ensureOptions(field) }}
            onCommit={(operator, selection) => replace(key, operator, selection)}
            onClose={() => { if (draftKey === key) setDraftKey(null) }}
            onRemove={() => {
              if (draftKey === key) setDraftKey(null)
              if (filter) onChange(value.filter((candidate) => candidate.key !== key))
            }}
          />
        )
      })}
      {canAdd ? (
        <Popover open={addOpen} onOpenChange={setAddOpen}>
          <PopoverTrigger asChild>
            <Button type="button" variant="ghost" size="sm" className="shrink-0 text-muted-foreground" data-slot="filter-add">
              <Plus className="size-4" aria-hidden="true" />
              {t('dashboard.v2.filters.add')}
            </Button>
          </PopoverTrigger>
          <PopoverContent
            align="start"
            className="w-56 space-y-1 p-1"
            onCloseAutoFocus={(event) => {
              if (!pickedRef.current) return
              pickedRef.current = false
              event.preventDefault()
            }}
          >
            {unusedFields.map((field) => {
              const Icon = FIELD_ICON[field.kind]
              return (
                <Button
                  key={field.key}
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="w-full justify-start font-normal"
                  onClick={() => {
                    pickedRef.current = true
                    setAddOpen(false)
                    ensureOptions(field)
                    setDraftKey(field.key)
                  }}
                >
                  <Icon className="size-4 text-muted-foreground" aria-hidden="true" />
                  <span className="truncate">{field.label}</span>
                </Button>
              )
            })}
          </PopoverContent>
        </Popover>
      ) : null}
      {trailing}
    </div>
  )
}

type FilterPillProps = {
  fieldKey: string
  label: string
  kind: FilterPillField['kind']
  filter: KeyedDeclaredFilter | undefined
  options: AnalyticsFilterValue[] | undefined
  startOpen: boolean
  onOpen: () => void
  onCommit: (operator: KeyedDeclaredFilter['operator'], selection: Selection) => void
  onClose: () => void
  onRemove: () => void
}

function FilterPill({ fieldKey, label, kind, filter, options, startOpen, onOpen, onCommit, onClose, onRemove }: FilterPillProps) {
  const t = useT()
  const Icon = FIELD_ICON[kind]
  const operator = filter?.operator ?? 'in'
  const [valuesOpen, setValuesOpen] = React.useState(startOpen)
  const [conditionOpen, setConditionOpen] = React.useState(false)
  const [query, setQuery] = React.useState('')
  const stored = selectionOf(filter)
  const storedKey = JSON.stringify(stored)
  const [selection, setSelection] = React.useState<Selection>(stored)
  const selectionRef = React.useRef(selection)
  const operatorRef = React.useRef(operator)
  const commitRef = React.useRef(onCommit)
  React.useEffect(() => { operatorRef.current = operator }, [operator])
  React.useEffect(() => { commitRef.current = onCommit }, [onCommit])

  React.useEffect(() => {
    const next = JSON.parse(storedKey) as Selection
    if (!valuesOpen && !sameSelection(next, selectionRef.current)) {
      selectionRef.current = next
      setSelection(next)
    }
  }, [storedKey, valuesOpen])

  React.useEffect(() => {
    if (startOpen) onOpen()
  }, [onOpen, startOpen])

  const timerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const flush = React.useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    commitRef.current(operatorRef.current, selectionRef.current)
  }, [])
  React.useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current) }, [])

  const update = (next: Selection) => {
    selectionRef.current = next
    setSelection(next)
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(flush, COMMIT_DELAY_MS)
  }

  const toggleValue = (optionValue: string) => {
    const has = selection.values.includes(optionValue)
    if (!has && selection.values.length >= MAX_STORED_FILTER_VALUES) return
    update({ ...selection, values: has ? selection.values.filter((entry) => entry !== optionValue) : [...selection.values, optionValue] })
  }

  const known = options ?? []
  const knownValues = new Set(known.map((option) => option.value))
  const allOptions = [...known, ...selection.values.filter((entry) => !knownValues.has(entry)).map((entry) => ({ value: entry, label: entry }))]
  const needle = query.trim().toLowerCase()
  const visibleOptions = needle ? allOptions.filter((option) => option.label.toLowerCase().includes(needle)) : allOptions
  const offersEmpty = kind !== 'option'

  const labelOf = (optionValue: string) => allOptions.find((option) => option.value === optionValue)?.label ?? optionValue
  const picked = [...selection.values.map(labelOf), ...(selection.includeEmpty ? [t('dashboard.v2.filters.noValue')] : [])]
  const summary = picked.length === 0
    ? t('dashboard.v2.filters.select')
    : picked.length === 1 ? picked[0] : `${picked[0]} +${picked.length - 1}`
  const conditionLabel = operator === 'in' ? t('dashboard.v2.filters.is') : t('dashboard.v2.filters.isNot')

  return (
    <ButtonGroup size={32} className="max-w-full shrink-0" aria-label={`${label} ${conditionLabel} ${picked.join(', ')}`} data-slot="filter-pill" data-filter-key={fieldKey}>
      <span className="inline-flex min-w-0 shrink! items-center gap-1.5 text-muted-foreground" title={label}>
        <Icon className="size-4 shrink-0" aria-hidden="true" />
        <span className="truncate">{label}</span>
      </span>
      <Popover open={conditionOpen} onOpenChange={setConditionOpen}>
        <PopoverTrigger asChild>
          <Button type="button" variant="ghost" className="font-normal text-muted-foreground" aria-label={`${t('dashboard.v2.filters.condition')}: ${conditionLabel}`} data-slot="filter-pill-condition">
            {conditionLabel}
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-36 space-y-1 p-1">
          {(['in', 'not_in'] as const).map((candidate) => (
            <Button
              key={candidate}
              type="button"
              variant="ghost"
              size="sm"
              className={cn('w-full justify-start font-normal', candidate === operator && 'bg-muted')}
              onClick={() => {
                setConditionOpen(false)
                if (candidate === operator) return
                operatorRef.current = candidate
                if (!isEmptySelection(selectionRef.current)) flush()
              }}
            >
              {candidate === 'in' ? t('dashboard.v2.filters.is') : t('dashboard.v2.filters.isNot')}
            </Button>
          ))}
        </PopoverContent>
      </Popover>
      <Popover
        open={valuesOpen}
        onOpenChange={(next) => {
          setValuesOpen(next)
          if (next) {
            onOpen()
            return
          }
          setQuery('')
          flush()
          onClose()
        }}
      >
        <PopoverTrigger asChild>
          <Button type="button" variant="ghost" className={cn('min-w-0 font-normal', picked.length === 0 && 'text-muted-foreground')} data-slot="filter-pill-values">
            <span className="max-w-40 truncate">{summary}</span>
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-64 p-0">
          {allOptions.length > SEARCH_THRESHOLD ? (
            <div className="border-b border-border p-2">
              <SearchInput value={query} onChange={setQuery} placeholder={t('dashboard.v2.filters.search')} aria-label={t('dashboard.v2.filters.search')} />
            </div>
          ) : null}
          <div className="max-h-64 space-y-0.5 overflow-y-auto p-1" role="group" aria-label={label}>
            {options === undefined ? (
              <div className="flex justify-center py-4"><Spinner size="sm" className="text-muted-foreground" /></div>
            ) : null}
            {options !== undefined && visibleOptions.length === 0 && !offersEmpty ? (
              <p className="px-2 py-3 text-sm text-muted-foreground">{t('dashboard.v2.filters.noValues')}</p>
            ) : null}
            {visibleOptions.map((option) => (
              <label key={option.value} className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 hover:bg-muted">
                <Checkbox
                  checked={selection.values.includes(option.value)}
                  disabled={selection.values.length >= MAX_STORED_FILTER_VALUES && !selection.values.includes(option.value)}
                  onCheckedChange={() => toggleValue(option.value)}
                />
                <span className="min-w-0 flex-1 truncate text-sm">{option.label}</span>
              </label>
            ))}
            {options !== undefined && offersEmpty && !needle ? (
              <label className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 hover:bg-muted">
                <Checkbox checked={selection.includeEmpty} onCheckedChange={() => update({ ...selection, includeEmpty: !selection.includeEmpty })} />
                <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">{t('dashboard.v2.filters.noValue')}</span>
              </label>
            ) : null}
          </div>
        </PopoverContent>
      </Popover>
      <IconButton type="button" variant="ghost" aria-label={`${t('dashboard.v2.filters.remove')}: ${label}`} title={t('dashboard.v2.filters.remove')} data-slot="filter-pill-remove" onClick={onRemove}>
        <X className="size-4" aria-hidden="true" />
      </IconButton>
    </ButtonGroup>
  )
}

export default FilterPills
