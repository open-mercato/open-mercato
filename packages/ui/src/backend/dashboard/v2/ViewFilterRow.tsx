"use client"

import * as React from 'react'
import { RotateCcw } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { MAX_VIEW_FILTERS } from '@open-mercato/shared/modules/dashboard/blockQuery'
import type { DashboardViewFilter } from '@open-mercato/shared/modules/dashboard/widgets'
import { Button } from '@open-mercato/ui/primitives/button'
import {
  loadDimensionValues,
  type AnalyticsCatalogEntity,
  type AnalyticsCatalogFilterField,
} from '../analyticsCatalog'
import { formatGroupValueLabel } from '../valueLabel'
import { FilterPills, type FilterPillField, type KeyedDeclaredFilter } from './FilterPills'

/** A filter the open view can offer: a shared dimension, or a field of one entity. */
export type ViewDimension = {
  id: string
  label: string
  kind: AnalyticsCatalogFilterField['kind']
  shared: boolean
  /** Entities on the view that own the field directly; their data supplies the values. */
  entityTypes: string[]
}

/**
 * Dimensions offered for a view, from the filter fields of the entities its blocks request.
 * Shared dimensions come first. A field reached through another entity adds no values of its own.
 */
export function listViewDimensions(catalog: AnalyticsCatalogEntity[], entityTypes: string[]): ViewDimension[] {
  const byId = new Map<string, ViewDimension>()
  for (const entityType of entityTypes) {
    const entity = catalog.find((candidate) => candidate.entityType === entityType)
    if (!entity) continue
    for (const filterField of entity.filterFields) {
      if (filterField.via) continue
      const known = byId.get(filterField.dimension)
      if (known) {
        if (!known.entityTypes.includes(entityType)) known.entityTypes.push(entityType)
        continue
      }
      byId.set(filterField.dimension, {
        id: filterField.dimension,
        label: filterField.label,
        kind: filterField.kind,
        shared: filterField.shared,
        entityTypes: [entityType],
      })
    }
  }
  const dimensions = [...byId.values()]
  return [...dimensions.filter((dimension) => dimension.shared), ...dimensions.filter((dimension) => !dimension.shared)]
}

export type ViewFilterRowProps = {
  dimensions: ViewDimension[]
  value: DashboardViewFilter[]
  onChange: (next: DashboardViewFilter[]) => void
  /** Returns a shared view to the filters its owner set; offered only when the viewer changed them. */
  onReset?: () => void
  className?: string
}

/** The filters of the open view as pills, with an add button and, on a changed shared view, a reset. */
export function ViewFilterRow({ dimensions, value, onChange, onReset, className }: ViewFilterRowProps) {
  const t = useT()

  const fields = React.useMemo<FilterPillField[]>(() => dimensions.map((dimension) => ({
    key: dimension.id,
    label: dimension.label,
    kind: dimension.kind,
    loadValues: async () => {
      const values = await loadDimensionValues(dimension.entityTypes, dimension.id)
      return dimension.kind === 'option'
        ? values.map((option) => ({ value: option.value, label: formatGroupValueLabel(option.label, t, option.label) }))
        : values
    },
  })), [dimensions, t])

  const valueKey = JSON.stringify(value)
  const keyed = React.useMemo<KeyedDeclaredFilter[]>(
    () => (JSON.parse(valueKey) as DashboardViewFilter[]).map(({ dimension, ...filter }) => ({ key: dimension, ...filter })),
    [valueKey],
  )

  const handleChange = React.useCallback((next: KeyedDeclaredFilter[]) => {
    onChange(next.map(({ key, ...filter }): DashboardViewFilter => ({ dimension: key, ...filter })))
  }, [onChange])

  if (dimensions.length === 0 && value.length === 0) return null

  return (
    <FilterPills
      fields={fields}
      value={keyed}
      onChange={handleChange}
      max={MAX_VIEW_FILTERS}
      className={className}
      trailing={onReset ? (
        <Button type="button" variant="ghost" size="sm" className="shrink-0 text-muted-foreground" data-slot="view-filters-reset" onClick={onReset}>
          <RotateCcw className="size-4" aria-hidden="true" />
          {t('dashboard.v2.filters.reset')}
        </Button>
      ) : null}
    />
  )
}

export default ViewFilterRow
