import type { AnalyticsFilterField } from '@open-mercato/shared/modules/analytics'
import type { AnalyticsRegistry } from '../services/analyticsRegistry'
import type { WidgetDataRequest, WidgetDataResponse } from '../services/widgetDataService'
import { listFilterFields, viewDimensionOf } from './declaredFilters'

export const FILTER_VALUES_GROUP_LIMIT = 100
export const FILTER_VALUES_RESPONSE_LIMIT = 100

export type FilterValueItem = { value: string; label: string }

export type FilterValuesResult = {
  items: FilterValueItem[]
  truncated: boolean
}

export type CollectFilterValuesInput = {
  registry: AnalyticsRegistry
  entityTypes: string[]
  dimension?: string
  filterId?: string
  search?: string
  fetchGroups: (request: WidgetDataRequest) => Promise<WidgetDataResponse>
}

function findFilterField(
  registry: AnalyticsRegistry,
  entityType: string,
  selector: { dimension?: string; filterId?: string },
): AnalyticsFilterField | null {
  const filterFields = listFilterFields(registry, entityType)
  const match = selector.filterId
    ? filterFields.find((candidate) => candidate.id === selector.filterId)
    : filterFields.find((candidate) => viewDimensionOf(entityType, candidate) === selector.dimension)
  if (!match || match.via) return null
  return match
}

/**
 * Lists the values a dashboard filter can offer: the most frequent values of the filter field in
 * each requested entity, read through the governed data service so tenant scope, organization scope
 * and label resolution match a group-by on the same field.
 */
export async function collectFilterValues(input: CollectFilterValuesInput): Promise<FilterValuesResult> {
  const labels = new Map<string, string>()
  let truncated = false

  for (const entityType of [...new Set(input.entityTypes)]) {
    const filterField = findFilterField(input.registry, entityType, input)
    if (!filterField) continue

    const response = await input.fetchGroups({
      entityType,
      metric: { field: filterField.field, aggregate: 'count' },
      groupBy: { field: filterField.field, limit: FILTER_VALUES_GROUP_LIMIT, resolveLabels: true },
    })
    if (response.data.length >= FILTER_VALUES_GROUP_LIMIT) truncated = true

    for (const item of response.data) {
      if (item.groupKey === null || item.groupKey === undefined || item.groupKey === '') continue
      const value = String(item.groupKey)
      const label = item.groupLabel && item.groupLabel.length > 0 ? item.groupLabel : value
      const known = labels.get(value)
      if (known === undefined || known === value) labels.set(value, label)
    }
  }

  const needle = input.search?.trim().toLowerCase() ?? ''
  const matching = [...labels.entries()]
    .map(([value, label]) => ({ value, label }))
    .filter((item) => needle.length === 0 || item.label.toLowerCase().includes(needle))
    .sort((left, right) => left.label.localeCompare(right.label))

  if (matching.length > FILTER_VALUES_RESPONSE_LIMIT) truncated = true
  return { items: matching.slice(0, FILTER_VALUES_RESPONSE_LIMIT), truncated }
}
