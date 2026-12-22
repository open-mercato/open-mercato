"use client"

import * as React from 'react'
import { ChevronDown } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { Button } from '@open-mercato/ui/primitives/button'
import { Checkbox } from '@open-mercato/ui/primitives/checkbox'
import { Popover, PopoverContent, PopoverTrigger } from '@open-mercato/ui/primitives/popover'

export type ValueOption = { value: string | number | boolean | null; label: string }

export function valueOptionKey(value: ValueOption['value']): string {
  return value === null ? '__null__' : String(value)
}

type DistinctValuesResponse = { items?: Array<{ value: ValueOption['value']; label: string | null; labelKey?: string }> }

/**
 * Distinct values of one dataset field (`GET /api/reports/datasets/:id/values`,
 * capped server-side), labelled the way the result grid labels them.
 * `enabled: false` skips the request (the caller already has static options).
 */
export function useDatasetFieldValues(
  datasetId: string | null | undefined,
  field: string | null | undefined,
  enabled = true,
): { options: ValueOption[]; loading: boolean } {
  const t = useT()
  const [options, setOptions] = React.useState<ValueOption[]>([])
  const [loading, setLoading] = React.useState(false)
  React.useEffect(() => {
    if (!enabled || !datasetId || !field) {
      setOptions([])
      return
    }
    let active = true
    setLoading(true)
    const search = new URLSearchParams({ field, limit: '200' })
    apiCall<DistinctValuesResponse>(
      `/api/reports/datasets/${encodeURIComponent(datasetId)}/values?${search.toString()}`,
      undefined,
      { fallback: { items: [] } },
    )
      .then((call) => {
        if (!active) return
        const items = call.ok && Array.isArray(call.result?.items) ? call.result!.items! : []
        setOptions(items.map((item) => ({
          value: item.value,
          label: item.labelKey
            ? t(item.labelKey, item.label ?? String(item.value))
            : item.label ?? t('reports.dashboard.filters.empty', '(empty)'),
        })))
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => { active = false }
  }, [datasetId, field, enabled, t])
  return { options, loading }
}

export type ValuesMultiSelectProps = {
  id?: string
  options: readonly ValueOption[]
  value: readonly unknown[]
  onChange: (next: Array<ValueOption['value']>) => void
  loading?: boolean
  disabled?: boolean
  /** Trigger text when nothing is picked. */
  placeholder: string
  className?: string
  'data-testid'?: string
}

/** Checkbox list in a popover: picks any number of values from a fixed list. */
export function ValuesMultiSelect({
  id,
  options,
  value,
  onChange,
  loading,
  disabled,
  placeholder,
  className,
  'data-testid': testId,
}: ValuesMultiSelectProps) {
  const t = useT()
  const selected = React.useMemo(
    () => new Set(value.map((entry) => valueOptionKey(entry as ValueOption['value']))),
    [value],
  )
  const toggle = (option: ValueOption, checked: boolean) => {
    const key = valueOptionKey(option.value)
    onChange(options
      .filter((candidate) => (valueOptionKey(candidate.value) === key ? checked : selected.has(valueOptionKey(candidate.value))))
      .map((candidate) => candidate.value))
  }
  const pickedLabels = options.filter((option) => selected.has(valueOptionKey(option.value))).map((option) => option.label)
  const summary = pickedLabels.length === 0
    ? placeholder
    : pickedLabels.length <= 2
      ? pickedLabels.join(', ')
      : t('reports.dashboard.filters.selectedCount', '{count} selected', { count: pickedLabels.length })
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          id={id}
          type="button"
          variant="outline"
          size="sm"
          className={className ?? 'h-8 min-w-44 justify-between font-normal'}
          disabled={disabled || loading}
          aria-haspopup="listbox"
          data-testid={testId}
        >
          <span className={pickedLabels.length ? 'truncate' : 'truncate text-muted-foreground'}>{summary}</span>
          <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="max-h-72 w-64 overflow-y-auto p-2">
        {options.length === 0 ? (
          <p className="px-2 py-1 text-sm text-muted-foreground">{t('reports.dashboard.filters.noValues', 'No values')}</p>
        ) : (
          <ul className="space-y-1" role="listbox" aria-multiselectable="true">
            {options.map((option) => {
              const key = valueOptionKey(option.value)
              return (
                <li key={key} role="option" aria-selected={selected.has(key)}>
                  <label className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 text-sm hover:bg-muted">
                    <Checkbox checked={selected.has(key)} onCheckedChange={(checked) => toggle(option, checked === true)} />
                    <span className="truncate">{option.label}</span>
                  </label>
                </li>
              )
            })}
          </ul>
        )}
      </PopoverContent>
    </Popover>
  )
}
