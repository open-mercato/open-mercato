"use client"

import * as React from 'react'
import { Trash2 } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Label } from '@open-mercato/ui/primitives/label'
import { SegmentedControl, SegmentedControlItem } from '@open-mercato/ui/primitives/segmented-control'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import { compareCodeUnits } from '../lib/resolution'
import { createRestrictionRow, type ScopeRestrictionRow } from '../lib/scopeDraft'
import { DimensionValuePicker } from './DimensionValuePicker'
import { dimensionLabel, useScopeDimensions } from './useScopeDimensions'

export type RestrictionsEditorProps = {
  idPrefix: string
  rows: ScopeRestrictionRow[]
  onChange: (rows: ScopeRestrictionRow[]) => void
  disabled: boolean
  canManage: boolean
  dimensionLabels?: Record<string, string>
  restrictionValueLabels?: Record<string, Record<string, string>>
}

export function RestrictionsEditor({
  idPrefix,
  rows,
  onChange,
  disabled,
  canManage,
  dimensionLabels,
  restrictionValueLabels,
}: RestrictionsEditorProps) {
  const t = useT()
  const { items, isLoading, loadFailed } = useScopeDimensions(canManage)
  const labels = React.useMemo(() => {
    const map = new Map<string, string>(Object.entries(dimensionLabels ?? {}))
    for (const item of items) map.set(item.code, dimensionLabel(item, t))
    return map
  }, [dimensionLabels, items, t])
  const available = React.useMemo(() => {
    const used = new Set(rows.map((row) => row.code))
    return items
      .filter((item) => !used.has(item.code))
      .map((item) => ({ code: item.code, label: dimensionLabel(item, t) }))
      .sort((left, right) => compareCodeUnits(left.label, right.label) || compareCodeUnits(left.code, right.code))
  }, [items, rows, t])

  const patchRow = React.useCallback((key: string, patch: Partial<ScopeRestrictionRow>) => {
    onChange(rows.map((row) => (row.key === key ? { ...row, ...patch } : row)))
  }, [onChange, rows])

  const addDimension = React.useCallback((code: string) => {
    if (!code || rows.some((row) => row.code === code)) return
    onChange([...rows, createRestrictionRow(code)])
  }, [onChange, rows])

  return (
    <div className="space-y-2" data-testid="access-scope-restrictions">
      <Label>{t('access_scopes.restrictions.title', 'Restrictions')}</Label>
      <p className="text-xs text-muted-foreground">
        {t('access_scopes.restrictions.hint', 'Limit records by data dimensions. A dimension that is not listed keeps the access of the other grants.')}
      </p>
      {rows.map((row) => (
        <div key={row.key} className="space-y-2 rounded-md bg-muted/40 p-3" data-testid="access-scope-restriction">
          <div className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 flex-1 text-sm font-medium">{labels.get(row.code) ?? row.code}</span>
            <SegmentedControl
              size="sm"
              value={row.mode}
              onValueChange={(value) => patchRow(row.key, { mode: value === 'all' ? 'all' : 'values' })}
              disabled={disabled}
              aria-label={t('access_scopes.restrictions.modeLabel', 'Values of {dimension}', { dimension: labels.get(row.code) ?? row.code })}
            >
              <SegmentedControlItem value="values">{t('access_scopes.restrictions.mode.values', 'Specific values')}</SegmentedControlItem>
              <SegmentedControlItem value="all">{t('access_scopes.restrictions.mode.all', 'All values')}</SegmentedControlItem>
            </SegmentedControl>
            {canManage ? (
              <IconButton
                type="button"
                variant="ghost"
                size="sm"
                aria-label={t('access_scopes.restrictions.remove', 'Remove restriction')}
                onClick={() => onChange(rows.filter((entry) => entry.key !== row.key))}
                disabled={disabled}
              >
                <Trash2 className="size-4" />
              </IconButton>
            ) : null}
          </div>
          {row.mode === 'values' ? (
            <DimensionValuePicker
              id={`${idPrefix}-${row.key}`}
              code={row.code}
              value={row.values}
              onChange={(values) => patchRow(row.key, { values })}
              disabled={disabled}
              canSearch={canManage}
              initialLabels={restrictionValueLabels?.[row.code]}
            />
          ) : (
            <p className="text-xs text-muted-foreground">
              {t('access_scopes.restrictions.allHint', 'Every value of this dimension is allowed, even when other grants list specific values.')}
            </p>
          )}
        </div>
      ))}
      {canManage && !isLoading ? (
        loadFailed ? (
          <p className="text-xs text-muted-foreground">
            {t('access_scopes.restrictions.unavailable', 'Dimensions could not be loaded, so restrictions cannot be added.')}
          </p>
        ) : available.length ? (
          <Select value="" onValueChange={addDimension} disabled={disabled}>
            <SelectTrigger aria-label={t('access_scopes.restrictions.add', 'Add restriction')} className="w-full sm:w-64">
              <SelectValue placeholder={t('access_scopes.restrictions.add', 'Add restriction')} />
            </SelectTrigger>
            <SelectContent>
              {available.map((item) => (
                <SelectItem key={item.code} value={item.code}>{item.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : rows.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {t('access_scopes.restrictions.none', 'No dimensions are defined yet.')}
          </p>
        ) : null
      ) : null}
    </div>
  )
}

export default RestrictionsEditor
