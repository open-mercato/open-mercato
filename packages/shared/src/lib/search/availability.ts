import {
  getActiveSearchTokenProvider,
  type SearchTokenAvailability,
  type SearchTokenAvailabilityDebugPayload,
  type SearchTokenAvailabilityDeps,
  type SearchTokenOrganizationScope,
  type SearchTokenProbeDb,
  type SearchTokenProbeQueryBuilder,
  type SearchTokenSourceRef,
} from './tokenProvider'

export type OrganizationScope = SearchTokenOrganizationScope
export type {
  SearchTokenAvailability,
  SearchTokenAvailabilityDebugPayload,
  SearchTokenAvailabilityDeps,
  SearchTokenProbeDb,
  SearchTokenProbeQueryBuilder,
  SearchTokenSourceRef,
}

export function isSearchFilterOp(op: string | null | undefined): boolean {
  return op === 'like' || op === 'ilike'
}

/**
 * The single definition of "this query actually searches". Every consumer of
 * the token-availability answer sits behind a like/ilike guard, so when this
 * returns `false` the `hasTokens` probe's answer would never be read — gate
 * the probe on it.
 */
export function hasSearchFilter(filters: ReadonlyArray<{ op?: string | null }>): boolean {
  return filters.some((filter) => isSearchFilterOp(filter.op))
}

export function clearSearchTokenPresenceCache(): void {
  getActiveSearchTokenProvider().invalidatePresenceCache()
}

export function createSearchTokenAvailability(deps: SearchTokenAvailabilityDeps): SearchTokenAvailability {
  return getActiveSearchTokenProvider().createAvailability(deps)
}
