"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { MAX_BLOCK_FILTERS, normalizeBlockQuery } from '@open-mercato/shared/modules/dashboard/blockQuery'
import type {
  DashboardBlockFilter,
  DashboardBlockQuery,
  DashboardGroupSort,
} from '@open-mercato/shared/modules/dashboard/widgets'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import { loadFilterFieldValues, type AnalyticsCatalogEntity } from '../analyticsCatalog'
import { formatGroupValueLabel } from '../valueLabel'
import { FilterPills, type FilterPillField, type KeyedDeclaredFilter } from './FilterPills'
import { PropertyRow } from './PropertyRow'

const SORT_OPTIONS = ['value:desc', 'value:asc', 'label:asc', 'label:desc'] as const
type SortOption = typeof SORT_OPTIONS[number]
const DEFAULT_SORT: SortOption = 'value:desc'

export type BlockDataSectionProps = {
  /** Catalog entries of the entities the block requests that have something to choose. */
  entities: AnalyticsCatalogEntity[]
  query: DashboardBlockQuery | undefined
  /** Date field each entity is counted by right now, as observed from the block's requests. */
  observedDateFields: Record<string, string>
  /** Entities the block groups by a category; only those offer an order. */
  sortableEntityTypes: string[]
  onChange: (query: DashboardBlockQuery | undefined) => void
}

function sortOptionOf(sort: DashboardGroupSort | undefined): SortOption {
  const key = sort ? `${sort.by}:${sort.direction}` : DEFAULT_SORT
  return SORT_OPTIONS.find((option) => option === key) ?? DEFAULT_SORT
}

function sortOf(option: SortOption): DashboardGroupSort | undefined {
  if (option === DEFAULT_SORT) return undefined
  const [by, direction] = option.split(':')
  return { by: by === 'label' ? 'label' : 'value', direction: direction === 'asc' ? 'asc' : 'desc' }
}

export function BlockDataSection({ entities, query, observedDateFields, sortableEntityTypes, onChange }: BlockDataSectionProps) {
  const t = useT()
  const [selectedEntityType, setSelectedEntityType] = React.useState<string | undefined>(query?.entityType)
  const entity = entities.find((candidate) => candidate.entityType === selectedEntityType)
    ?? entities.find((candidate) => candidate.entityType === query?.entityType)
    ?? entities[0]
  const entityType = entity.entityType
  const ownQuery = query?.entityType === entityType ? query : undefined
  const filterFields = React.useMemo(() => entity.filterFields.filter((filterField) => !filterField.via), [entity])

  const emit = React.useCallback((patch: Partial<Omit<DashboardBlockQuery, 'entityType'>>) => {
    const next = normalizeBlockQuery({ ...ownQuery, ...patch, entityType })
    if (JSON.stringify(next ?? null) === JSON.stringify(ownQuery ?? null)) return
    onChange(next)
  }, [entityType, onChange, ownQuery])

  const selectEntity = React.useCallback((nextEntityType: string) => {
    setSelectedEntityType(nextEntityType)
    if (query && query.entityType !== nextEntityType) onChange(undefined)
  }, [onChange, query])

  const pillFields = React.useMemo<FilterPillField[]>(() => filterFields.map((filterField) => ({
    key: filterField.id,
    label: filterField.label,
    kind: filterField.kind,
    loadValues: async () => {
      const values = await loadFilterFieldValues(entityType, filterField.id)
      return filterField.kind === 'option'
        ? values.map((option) => ({ value: option.value, label: formatGroupValueLabel(option.label, t, option.label) }))
        : values
    },
  })), [entityType, filterFields, t])

  const storedFiltersKey = JSON.stringify(ownQuery?.filters ?? [])
  const pillValue = React.useMemo<KeyedDeclaredFilter[]>(
    () => (JSON.parse(storedFiltersKey) as DashboardBlockFilter[]).map(({ filterId, ...filter }) => ({ key: filterId, ...filter })),
    [storedFiltersKey],
  )
  const applyFilters = React.useCallback((next: KeyedDeclaredFilter[]) => {
    emit({ filters: next.slice(0, MAX_BLOCK_FILTERS).map(({ key, ...filter }): DashboardBlockFilter => ({ filterId: key, ...filter })) })
  }, [emit])

  const dateValue = ownQuery?.dateField
    ?? observedDateFields[entityType]
    ?? entity.dateFields.find((dateField) => dateField.isDefault)?.field
    ?? entity.dateFields[0]?.field

  return (
    <div className="space-y-2.5" data-slot="block-data-section">
      {entities.length > 1 ? (
        <PropertyRow label={t('dashboard.v2.block.data.source')}>
          <Select value={entityType} onValueChange={selectEntity}>
            <SelectTrigger size="sm" aria-label={t('dashboard.v2.block.data.source')}><SelectValue /></SelectTrigger>
            <SelectContent>
              {entities.map((candidate) => (
                <SelectItem key={candidate.entityType} value={candidate.entityType}>{candidate.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </PropertyRow>
      ) : null}
      {pillFields.length > 0 ? (
        <PropertyRow label={t('dashboard.v2.block.data.filters')}>
          <FilterPills fields={pillFields} value={pillValue} onChange={applyFilters} max={MAX_BLOCK_FILTERS} />
        </PropertyRow>
      ) : null}
      {entity.dateFields.length > 1 && dateValue ? (
        <PropertyRow label={t('dashboard.v2.block.data.date')}>
          <Select value={dateValue} onValueChange={(value) => emit({ dateField: value })}>
            <SelectTrigger size="sm" aria-label={t('dashboard.v2.block.data.date')}><SelectValue /></SelectTrigger>
            <SelectContent>
              {entity.dateFields.map((dateField) => (
                <SelectItem key={dateField.field} value={dateField.field}>{dateField.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </PropertyRow>
      ) : null}
      {sortableEntityTypes.includes(entityType) ? (
        <PropertyRow label={t('dashboard.v2.block.data.order')}>
          <Select
            value={sortOptionOf(ownQuery?.sort)}
            onValueChange={(value) => emit({ sort: sortOf(SORT_OPTIONS.find((option) => option === value) ?? DEFAULT_SORT) })}
          >
            <SelectTrigger size="sm" aria-label={t('dashboard.v2.block.data.order')}><SelectValue /></SelectTrigger>
            <SelectContent>
              {SORT_OPTIONS.map((option) => (
                <SelectItem key={option} value={option}>{t(`dashboard.v2.block.data.orderOption.${option.replace(':', '.')}`)}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </PropertyRow>
      ) : null}
    </div>
  )
}

export default BlockDataSection
