"use client"

import * as React from 'react'
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { DATE_GRANULARITIES, type DateGranularity } from '@open-mercato/shared/modules/reports/dsl'

const DATE_KINDS = new Set(['date', 'datetime'])

const UNIT_LABELS: Record<DateGranularity, string> = {
  day: 'Day',
  week: 'Week',
  month: 'Month',
  quarter: 'Quarter',
  year: 'Year',
}

/** Whether a group key can be bucketed by date (the server's rule: date or datetime, not encrypted). */
export function isDateGroupField(field: { kind: string; encrypted?: boolean } | undefined): boolean {
  return !!field && DATE_KINDS.has(field.kind) && field.encrypted !== true
}

type DateGranularitySelectProps = {
  fieldLabel: string
  value: DateGranularity | undefined
  disabled?: boolean
  onChange: (next: DateGranularity | null) => void
  t: TranslateFn
}

/**
 * Date bucket picker shown on a date group key chip: exact value, or one row
 * per day / week / month / quarter / year.
 */
export function DateGranularitySelect({ fieldLabel, value, disabled, onChange, t }: DateGranularitySelectProps) {
  return (
    <select
      value={value ?? ''}
      onChange={(event) => {
        const raw = event.target.value
        onChange((DATE_GRANULARITIES as readonly string[]).includes(raw) ? (raw as DateGranularity) : null)
      }}
      disabled={disabled}
      aria-label={t('reports.authoring.granularity.label', 'Date grouping for {name}', { name: fieldLabel })}
      data-testid="reports-granularity-select"
      className="h-7 rounded-md border border-input bg-background px-2 text-xs"
    >
      <option value="">{t('reports.authoring.granularity.exact', 'Exact value')}</option>
      {DATE_GRANULARITIES.map((unit) => (
        <option key={unit} value={unit}>{t(`reports.authoring.granularity.${unit}`, UNIT_LABELS[unit])}</option>
      ))}
    </select>
  )
}
