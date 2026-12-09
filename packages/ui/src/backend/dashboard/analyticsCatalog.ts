"use client"

import * as React from 'react'
import { apiCall } from '../utils/apiCall'

const CATALOG_ENDPOINT = '/api/dashboards/analytics/catalog'
const FILTER_VALUES_ENDPOINT = '/api/dashboards/analytics/filter-values'

export type AnalyticsCatalogDateField = { field: string; label: string; isDefault: boolean }

export type AnalyticsCatalogFilterField = {
  id: string
  kind: 'user' | 'option' | 'reference'
  label: string
  dimension: string
  shared: boolean
  via: boolean
}

export type AnalyticsCatalogEntity = {
  entityType: string
  label: string
  dateFields: AnalyticsCatalogDateField[]
  filterFields: AnalyticsCatalogFilterField[]
}

export type AnalyticsFilterValue = { value: string; label: string }

type CatalogResponse = { entities?: Array<Partial<AnalyticsCatalogEntity> & { entityType?: string }> }

let catalogPromise: Promise<AnalyticsCatalogEntity[]> | null = null

async function fetchCatalog(): Promise<AnalyticsCatalogEntity[]> {
  const call = await apiCall<CatalogResponse>(CATALOG_ENDPOINT)
  if (!call.ok || !call.result || !Array.isArray(call.result.entities)) {
    throw new Error('[internal] analytics catalog unavailable')
  }
  return call.result.entities
    .filter((entity): entity is Partial<AnalyticsCatalogEntity> & { entityType: string } => typeof entity.entityType === 'string')
    .map((entity) => ({
      entityType: entity.entityType,
      label: typeof entity.label === 'string' ? entity.label : entity.entityType,
      dateFields: Array.isArray(entity.dateFields) ? entity.dateFields : [],
      filterFields: Array.isArray(entity.filterFields) ? entity.filterFields : [],
    }))
}

/**
 * Loads the analytics catalog once per page. A caller without access to the catalog, or a failed
 * request, resolves to an empty list and the next call tries again.
 */
export function loadAnalyticsCatalog(): Promise<AnalyticsCatalogEntity[]> {
  if (!catalogPromise) {
    catalogPromise = fetchCatalog().catch(() => {
      catalogPromise = null
      return []
    })
  }
  return catalogPromise
}

export function resetAnalyticsCatalogCache(): void {
  catalogPromise = null
}

/** The analytics catalog, or `null` while it loads or while `enabled` is false. */
export function useAnalyticsCatalog(enabled = true): AnalyticsCatalogEntity[] | null {
  const [entities, setEntities] = React.useState<AnalyticsCatalogEntity[] | null>(null)
  React.useEffect(() => {
    if (!enabled) return
    let cancelled = false
    void loadAnalyticsCatalog().then((loaded) => {
      if (!cancelled) setEntities(loaded)
    })
    return () => {
      cancelled = true
    }
  }, [enabled])
  return entities
}

/** Values a filter field of one entity can offer, with their labels. A failed request reads as none. */
export async function loadFilterFieldValues(entityType: string, filterId: string): Promise<AnalyticsFilterValue[]> {
  const call = await apiCall<{ items?: AnalyticsFilterValue[] }>(FILTER_VALUES_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ entityTypes: [entityType], filterId }),
  })
  if (!call.ok || !call.result || !Array.isArray(call.result.items)) return []
  return call.result.items.filter(
    (item): item is AnalyticsFilterValue => typeof item?.value === 'string' && typeof item?.label === 'string',
  )
}

/** Values a view filter dimension can offer across the given entities. A failed request reads as none. */
export async function loadDimensionValues(entityTypes: string[], dimension: string): Promise<AnalyticsFilterValue[]> {
  if (entityTypes.length === 0) return []
  const call = await apiCall<{ items?: AnalyticsFilterValue[] }>(FILTER_VALUES_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ entityTypes, dimension }),
  })
  if (!call.ok || !call.result || !Array.isArray(call.result.items)) return []
  return call.result.items.filter(
    (item): item is AnalyticsFilterValue => typeof item?.value === 'string' && typeof item?.label === 'string',
  )
}

