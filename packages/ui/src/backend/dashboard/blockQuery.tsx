"use client"

import * as React from 'react'
import type {
  DashboardBlockQuery,
  DashboardViewFilter,
} from '@open-mercato/shared/modules/dashboard/widgets'

/** What a block's data requests revealed about it; drives the date name, the Data section and the filter marks. */
export type BlockObservation = {
  /** The block fetched through `useWidgetData()`, so the dashboard can narrow it. */
  usesSharedData: boolean
  /** Analytics entity types the block requested, in first-seen order. */
  entityTypes: string[]
  /** Date field each entity type was last counted by. */
  dateFields: Record<string, string>
  /** View filter dimensions each entity type could not apply. */
  skippedByEntity: Record<string, string[]>
  /** Entity types the block groups by a category, so the order of groups can be chosen. */
  sortableEntityTypes: string[]
}

export const EMPTY_BLOCK_OBSERVATION: BlockObservation = {
  usesSharedData: false,
  entityTypes: [],
  dateFields: {},
  skippedByEntity: {},
  sortableEntityTypes: [],
}

export type BlockExchange = {
  entityType: string
  dateField: string | null
  skippedViewFilters: string[]
  /** The request groups by a field without time buckets. */
  groupsByCategory: boolean
}

export type BlockQueryScope = {
  viewFilters: DashboardViewFilter[]
  query: DashboardBlockQuery | null
  markUsed: () => void
  observe: (exchange: BlockExchange) => void
}

const BlockQueryScopeContext = React.createContext<BlockQueryScope | null>(null)
const BlockDateLabelContext = React.createContext<string | null>(null)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Adds the dashboard view filters and the block's own query to one widget-data request. The block
 * query applies only to requests of its entity. Returns the same object when there is nothing to add.
 */
export function mergeBlockRequest(
  request: unknown,
  scope: Pick<BlockQueryScope, 'viewFilters' | 'query'>,
): unknown {
  if (!isRecord(request) || typeof request.entityType !== 'string') return request
  const query = scope.query && scope.query.entityType === request.entityType ? scope.query : null
  const addViewFilters = scope.viewFilters.length > 0 && request.viewFilters === undefined
  if (!query && !addViewFilters) return request

  const merged: Record<string, unknown> = { ...request }
  if (addViewFilters) merged.viewFilters = scope.viewFilters
  if (!query) return merged

  if (query.filters && query.filters.length > 0) {
    const own = Array.isArray(request.fieldFilters) ? request.fieldFilters : []
    merged.fieldFilters = [...own, ...query.filters]
  }

  const groupBy = isRecord(request.groupBy) ? request.groupBy : null
  const dateRange = isRecord(request.dateRange) ? request.dateRange : null
  let nextGroupBy = groupBy

  if (query.dateField && dateRange && typeof dateRange.field === 'string') {
    merged.dateRange = { ...dateRange, field: query.dateField }
    if (groupBy && groupBy.granularity && groupBy.field === dateRange.field) {
      nextGroupBy = { ...groupBy, field: query.dateField }
    }
  }
  if (query.sort && nextGroupBy && !nextGroupBy.granularity && nextGroupBy.sort === undefined) {
    nextGroupBy = { ...nextGroupBy, sort: query.sort }
  }
  if (nextGroupBy !== groupBy) merged.groupBy = nextGroupBy

  return merged
}

/** Describes one request and its response for the block's observation. */
export function describeBlockExchange(request: unknown, response: unknown): BlockExchange | null {
  if (!isRecord(request) || typeof request.entityType !== 'string') return null
  const dateRange = isRecord(request.dateRange) ? request.dateRange : null
  const skipped = isRecord(response) && Array.isArray(response.skippedViewFilters)
    ? response.skippedViewFilters.filter((entry): entry is string => typeof entry === 'string')
    : []
  const groupBy = isRecord(request.groupBy) ? request.groupBy : null
  return {
    entityType: request.entityType,
    dateField: dateRange && typeof dateRange.field === 'string' ? dateRange.field : null,
    skippedViewFilters: skipped,
    groupsByCategory: Boolean(groupBy && !groupBy.granularity),
  }
}

function sameList(left: string[] | undefined, right: string[]): boolean {
  if (!left) return right.length === 0
  return left.length === right.length && left.every((entry, index) => entry === right[index])
}

/** Folds one exchange into the observation; returns the same object when nothing changed. */
export function recordBlockExchange(observation: BlockObservation, exchange: BlockExchange): BlockObservation {
  const knownEntity = observation.entityTypes.includes(exchange.entityType)
  const sameDate = exchange.dateField === null || observation.dateFields[exchange.entityType] === exchange.dateField
  const sameSkipped = sameList(observation.skippedByEntity[exchange.entityType], exchange.skippedViewFilters)
  const knownSortable = !exchange.groupsByCategory || observation.sortableEntityTypes.includes(exchange.entityType)
  if (observation.usesSharedData && knownEntity && sameDate && sameSkipped && knownSortable) return observation
  return {
    usesSharedData: true,
    entityTypes: knownEntity ? observation.entityTypes : [...observation.entityTypes, exchange.entityType],
    dateFields: exchange.dateField === null
      ? observation.dateFields
      : { ...observation.dateFields, [exchange.entityType]: exchange.dateField },
    skippedByEntity: sameSkipped
      ? observation.skippedByEntity
      : { ...observation.skippedByEntity, [exchange.entityType]: exchange.skippedViewFilters },
    sortableEntityTypes: knownSortable
      ? observation.sortableEntityTypes
      : [...observation.sortableEntityTypes, exchange.entityType],
  }
}

export type BlockQueryController = {
  observation: BlockObservation
  scope: BlockQueryScope
}

const MAX_REMEMBERED_OBSERVATIONS = 200
const rememberedObservations = new Map<string, BlockObservation>()

function rememberObservation(blockId: string, observation: BlockObservation): void {
  rememberedObservations.delete(blockId)
  rememberedObservations.set(blockId, observation)
  if (rememberedObservations.size > MAX_REMEMBERED_OBSERVATIONS) {
    const oldest = rememberedObservations.keys().next().value
    if (oldest !== undefined) rememberedObservations.delete(oldest)
  }
}

export function forgetBlockObservations(): void {
  rememberedObservations.clear()
}

/**
 * State for one dashboard block: the scope its data requests read and what those requests revealed.
 * The scope keeps its identity while the query and the view filters are unchanged, so a block
 * refetches only when one of them changes. With a `blockId` the observation survives a remount of
 * the block, which matters while its settings are open: the block then renders no data and could
 * not rebuild what its requests revealed.
 */
export function useBlockQueryController(
  query: DashboardBlockQuery | null | undefined,
  viewFilters: DashboardViewFilter[] | null | undefined,
  blockId?: string,
): BlockQueryController {
  const [observation, setObservation] = React.useState<BlockObservation>(
    () => (blockId ? rememberedObservations.get(blockId) : undefined) ?? EMPTY_BLOCK_OBSERVATION,
  )
  const queryKey = JSON.stringify(query ?? null)
  const viewFiltersKey = JSON.stringify(viewFilters ?? [])

  React.useEffect(() => {
    if (blockId && observation !== EMPTY_BLOCK_OBSERVATION) rememberObservation(blockId, observation)
  }, [blockId, observation])

  const markUsed = React.useCallback(() => {
    setObservation((current) => (current.usesSharedData ? current : { ...current, usesSharedData: true }))
  }, [])
  const observe = React.useCallback((exchange: BlockExchange) => {
    setObservation((current) => recordBlockExchange(current, exchange))
  }, [])

  const scope = React.useMemo<BlockQueryScope>(() => ({
    query: JSON.parse(queryKey) as DashboardBlockQuery | null,
    viewFilters: JSON.parse(viewFiltersKey) as DashboardViewFilter[],
    markUsed,
    observe,
  }), [queryKey, viewFiltersKey, markUsed, observe])

  return { observation, scope }
}

export type BlockQueryProviderProps = {
  scope: BlockQueryScope
  /** Name of the date the block counts by, shown in the block's tile header. */
  dateLabel?: string | null
  children: React.ReactNode
}

export function BlockQueryProvider({ scope, dateLabel, children }: BlockQueryProviderProps): React.ReactElement {
  return (
    <BlockQueryScopeContext.Provider value={scope}>
      <BlockDateLabelContext.Provider value={dateLabel ?? null}>{children}</BlockDateLabelContext.Provider>
    </BlockQueryScopeContext.Provider>
  )
}

export function useBlockQueryScope(): BlockQueryScope | null {
  return React.useContext(BlockQueryScopeContext)
}

/** Name of the date the surrounding dashboard block counts by, or `null` outside a block or without one. */
export function useBlockDateLabel(): string | null {
  return React.useContext(BlockDateLabelContext)
}
