"use client"

import * as React from 'react'
import { X } from 'lucide-react'
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import type { RelativeDateFilter } from '@open-mercato/shared/modules/reports/dsl'
import { Input } from '@open-mercato/ui/primitives/input'
import { cn } from '@open-mercato/shared/lib/utils'
import {
  RELATIVE_DATE_ANCHORS,
  RELATIVE_DATE_MAX_OFFSET,
  RELATIVE_DATE_OPS,
  RELATIVE_DATE_UNITS,
} from '../../../../lib/relative-dates'
import { buildRelativeDateFilter, checkFilterLogic } from './authoring-helpers'

type FilterLogicInputProps = {
  value: string
  filterCount: number
  canEdit: boolean
  onChange: (next: string) => void
  t: TranslateFn
}

/**
 * "Add filter logic" input (e.g. `1 AND (2 OR 3)`), validated live against
 * the numbered filters with the same parser the server uses.
 */
export function FilterLogicInput({ value, filterCount, canEdit, onChange, t }: FilterLogicInputProps) {
  const [open, setOpen] = React.useState(() => value.trim().length > 0)
  React.useEffect(() => {
    if (value.trim()) setOpen(true)
  }, [value])
  const check = React.useMemo(() => checkFilterLogic(value, filterCount, t), [filterCount, t, value])
  const inputId = React.useId()
  const errorId = `${inputId}-error`

  if (!open) {
    return (
      <button
        type="button"
        className="text-sm font-medium text-primary hover:underline disabled:opacity-50"
        onClick={() => setOpen(true)}
        disabled={!canEdit || filterCount === 0}
        data-testid="reports-filter-logic-add"
      >
        {t('reports.authoring.filterLogic.add', 'Add filter logic')}
      </button>
    )
  }

  return (
    <div className="space-y-1" data-testid="reports-filter-logic">
      <div className="flex items-center gap-2">
        <label htmlFor={inputId} className="text-xs font-medium text-muted-foreground">
          {t('reports.authoring.filterLogic.label', 'Filter logic')}
        </label>
        <Input
          id={inputId}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          disabled={!canEdit}
          placeholder={t('reports.authoring.filterLogic.placeholder', 'e.g. 1 AND (2 OR 3)')}
          aria-invalid={!check.ok}
          aria-describedby={!check.ok ? errorId : undefined}
          className={cn('h-8 max-w-md font-mono text-xs', !check.ok ? 'border-status-error-border' : '')}
          data-testid="reports-filter-logic-input"
        />
        <button
          type="button"
          className="rounded-sm p-1 hover:bg-muted disabled:opacity-50"
          onClick={() => { onChange(''); setOpen(false) }}
          disabled={!canEdit}
          aria-label={t('reports.authoring.filterLogic.clear', 'Remove filter logic')}
        >
          <X className="size-3.5" aria-hidden />
        </button>
      </div>
      {check.ok ? (
        <p className="text-xs text-muted-foreground">
          {t('reports.authoring.filterLogic.hint', 'Refer to filters by number. Use AND, OR, NOT and parentheses; every filter must be used.')}
        </p>
      ) : (
        <p id={errorId} className="text-xs text-status-error-text" role="alert" data-testid="reports-filter-logic-error">
          {check.message}
        </p>
      )}
    </div>
  )
}

type RelativeDateEditorProps = {
  filter: RelativeDateFilter
  canEdit: boolean
  onChange: (next: RelativeDateFilter) => void
  t: TranslateFn
}

/** Op / anchor / offset / unit pickers producing a `relative_date` filter. */
export function RelativeDateEditor({ filter, canEdit, onChange, t }: RelativeDateEditorProps) {
  const current = {
    op: filter.op,
    anchor: filter.anchor,
    offset: filter.offset ?? 0,
    unit: filter.unit ?? 'day',
  }
  const update = (patch: Partial<typeof current>) => onChange(buildRelativeDateFilter(filter.field, { ...current, ...patch }))
  const selectClass = 'h-8 rounded-md border border-input bg-background px-2 text-xs'
  return (
    <span className="flex flex-wrap items-center gap-1" data-testid="reports-relative-date-editor">
      <select
        value={current.op}
        onChange={(event) => update({ op: event.target.value as RelativeDateFilter['op'] })}
        disabled={!canEdit}
        className={selectClass}
        aria-label={t('reports.authoring.relativeDate.opLabel', 'Condition')}
      >
        {RELATIVE_DATE_OPS.map((op) => (
          <option key={op} value={op}>{t(`reports.relativeDate.op.${op}`, op)}</option>
        ))}
      </select>
      <select
        value={current.anchor}
        onChange={(event) => update({ anchor: event.target.value as RelativeDateFilter['anchor'] })}
        disabled={!canEdit}
        className={selectClass}
        aria-label={t('reports.authoring.relativeDate.anchorLabel', 'Anchor')}
      >
        {RELATIVE_DATE_ANCHORS.map((anchor) => (
          <option key={anchor} value={anchor}>{t(`reports.relativeDate.anchor.${anchor}`, anchor)}</option>
        ))}
      </select>
      <Input
        type="number"
        value={String(current.offset)}
        min={-RELATIVE_DATE_MAX_OFFSET}
        max={RELATIVE_DATE_MAX_OFFSET}
        step={1}
        onChange={(event) => update({ offset: event.target.value === '' || event.target.value === '-' ? 0 : Number(event.target.value) })}
        disabled={!canEdit}
        className="h-8 w-20 text-xs"
        aria-label={t('reports.authoring.relativeDate.offsetLabel', 'Offset')}
      />
      <select
        value={current.unit}
        onChange={(event) => update({ unit: event.target.value as NonNullable<RelativeDateFilter['unit']> })}
        disabled={!canEdit}
        className={selectClass}
        aria-label={t('reports.authoring.relativeDate.unitLabel', 'Unit')}
      >
        {RELATIVE_DATE_UNITS.map((unit) => (
          <option key={unit} value={unit}>{t(`reports.relativeDate.unit.${unit}`, unit)}</option>
        ))}
      </select>
    </span>
  )
}

/** 1-based number badge shown in front of each filter (referenced by filter logic). */
export function FilterNumberBadge({ index, t }: { index: number; t: TranslateFn }) {
  return (
    <span
      className="flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-medium text-muted-foreground"
      aria-label={t('reports.authoring.filterNumber', 'Filter {number}', { number: index + 1 })}
      data-testid="reports-filter-number"
    >
      {index + 1}
    </span>
  )
}
