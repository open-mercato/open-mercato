"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Label } from '@open-mercato/ui/primitives/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import { ValuesMultiSelect, type ValueOption, useDatasetFieldValues, valueOptionKey } from '../../../../components/ValuesMultiSelect'
import type { DashboardFilterInput } from '../../../../data/validators'

export type FilterOption = ValueOption

/** Date range tokens offered by the dashboard date filter picker. */
export const DASHBOARD_DATE_TOKENS = ['today', 'last_7_days', 'last_30_days', 'mtd', 'last_month', 'qtd', 'last_quarter', 'ytd', 'last_year'] as const

const ALL = '__all__'

const optionKey = valueOptionKey

/** Distinct values for a filter: static options, or `GET /api/reports/datasets/:id/values`. */
export function useFilterOptions(filter: DashboardFilterInput): { options: FilterOption[]; loading: boolean } {
  const source = filter.source
  const loaded = useDatasetFieldValues(
    source.type === 'field' ? source.datasetId : null,
    source.type === 'field' ? source.field : null,
    source.type === 'field' && filter.mode !== 'date_range',
  )
  const staticOptions = React.useMemo(
    () => (source.type === 'static' ? source.options.map((option) => ({ value: option.value, label: option.label ?? String(option.value) })) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [source.type === 'static' ? JSON.stringify(source.options) : ''],
  )
  return staticOptions ? { options: staticOptions, loading: false } : loaded
}

function FilterPicker({ filter, value, onChange }: { filter: DashboardFilterInput; value: unknown; onChange: (value: unknown) => void }) {
  const t = useT()
  const { options, loading } = useFilterOptions(filter)
  const id = `dashboard-filter-${filter.id}`

  if (filter.mode === 'date_range') {
    const current = typeof value === 'string' ? value : ALL
    return (
      <Select value={current} onValueChange={(next) => onChange(next === ALL ? undefined : next)}>
        <SelectTrigger id={id} className="h-9 min-w-44"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value={ALL}>{t('reports.dashboard.filters.any', 'Any')}</SelectItem>
          {DASHBOARD_DATE_TOKENS.map((token) => (
            <SelectItem key={token} value={token}>{t(`reports.detail.filters.dateRangeToken.${token}`, token)}</SelectItem>
          ))}
        </SelectContent>
      </Select>
    )
  }

  if (filter.mode === 'single') {
    const current = value === undefined || value === null || value === '' ? ALL : optionKey(value as FilterOption['value'])
    return (
      <Select
        value={current}
        onValueChange={(next) => onChange(next === ALL ? undefined : options.find((option) => optionKey(option.value) === next)?.value ?? undefined)}
      >
        <SelectTrigger id={id} className="h-9 min-w-44" disabled={loading}><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value={ALL}>{t('reports.dashboard.filters.all', 'All')}</SelectItem>
          {options.map((option) => (
            <SelectItem key={optionKey(option.value)} value={optionKey(option.value)}>{option.label}</SelectItem>
          ))}
        </SelectContent>
      </Select>
    )
  }

  return (
    <ValuesMultiSelect
      id={id}
      options={options}
      value={Array.isArray(value) ? value : []}
      onChange={(next) => onChange(next.length ? next : undefined)}
      loading={loading}
      placeholder={t('reports.dashboard.filters.all', 'All')}
      className="h-9 min-w-44 justify-between font-normal"
    />
  )
}

export function DashboardFiltersBar({
  filters,
  values,
  onChange,
}: {
  filters: readonly DashboardFilterInput[]
  values: Record<string, unknown>
  onChange: (filterId: string, value: unknown) => void
}) {
  const t = useT()
  if (!filters.length) return null
  return (
    <section
      className="flex flex-wrap items-end gap-4 rounded-md border border-border bg-card px-4 py-3"
      aria-label={t('reports.dashboard.filters.bar', 'Dashboard filters')}
    >
      {filters.map((filter) => (
        <div key={filter.id} className="flex flex-col gap-1">
          <Label htmlFor={`dashboard-filter-${filter.id}`} className="text-xs text-muted-foreground">{filter.label}</Label>
          <FilterPicker filter={filter} value={values[filter.id]} onChange={(value) => onChange(filter.id, value)} />
        </div>
      ))}
    </section>
  )
}
