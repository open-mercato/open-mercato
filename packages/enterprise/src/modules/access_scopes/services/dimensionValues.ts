import type { AccessScopeDimensionValuesResponse } from '../data/validators'
import {
  filterOptionsToReach,
  matchesSearch,
  resolveDimensionReach,
  type DimensionReach,
  type DimensionValueOption,
} from '../lib/dimensions'
import { intersectOrganizationScopes, type OrganizationScope } from '../lib/resolution'
import type { ResolvedAccessScopeDimension } from './dimensionCatalog'
import type { GrantorReach } from '../lib/antiEscalation'

export const DEFAULT_DIMENSION_VALUES_LIMIT = 50

export type DimensionValueQuery = {
  search: string | null
  limit: number
  values: string[] | null
  organizationIds: OrganizationScope
}

export type DimensionValueSources = {
  queryEntity: (
    source: { entityId: string; labelField: string; valueField: string },
    query: DimensionValueQuery,
  ) => Promise<DimensionValueOption[]>
  queryDictionary: (dictionaryId: string, query: DimensionValueQuery) => Promise<DimensionValueOption[]>
  translate: (key: string, fallback: string) => string
}

export type CallerDimensionReach = {
  reach: DimensionReach
  organizationIds: OrganizationScope
}

export function resolveCallerDimensionReach(
  grantorReach: GrantorReach,
  features: readonly string[],
  code: string,
): CallerDimensionReach {
  const perFeature = features.map((feature) => grantorReach.forFeature(feature))
  const reach = resolveDimensionReach(perFeature, code)
  const organizationIds = perFeature.some((entry) => !entry.held)
    ? []
    : intersectOrganizationScopes(perFeature.map((entry) => entry.organizations))
  return { reach, organizationIds }
}

function finalize(
  options: readonly DimensionValueOption[],
  reach: DimensionReach,
  search: string | null,
  limit: number,
): DimensionValueOption[] {
  return filterOptionsToReach(options, reach)
    .filter((option) => matchesSearch(option, search))
    .slice(0, limit)
}

export async function listDimensionValues(input: {
  dimension: ResolvedAccessScopeDimension
  caller: CallerDimensionReach
  search?: string | null
  limit?: number
  sources: DimensionValueSources
}): Promise<AccessScopeDimensionValuesResponse> {
  const { dimension, caller, sources } = input
  const { reach, organizationIds } = caller
  const search = input.search?.trim() || null
  const limit = input.limit ?? DEFAULT_DIMENSION_VALUES_LIMIT
  const freeText = dimension.origin === 'custom' && dimension.custom.valueSource === 'text'
  const response = (items: DimensionValueOption[]): AccessScopeDimensionValuesResponse => ({
    items,
    unrestricted: reach.unrestricted,
    freeText,
  })
  if (!reach.unrestricted && reach.values.length === 0) return response([])
  if (Array.isArray(organizationIds) && organizationIds.length === 0) return response([])
  const query: DimensionValueQuery = {
    search,
    limit,
    values: reach.unrestricted ? null : [...reach.values],
    organizationIds,
  }

  if (dimension.origin === 'declared') {
    const source = dimension.declared.valueSource
    if (source.kind === 'static') {
      const options = source.values.map((entry) => ({ value: entry.value, label: sources.translate(entry.labelKey, entry.value) }))
      return response(finalize(options, reach, search, limit))
    }
    const options = await sources.queryEntity(
      { entityId: source.entityId, labelField: source.labelField, valueField: source.valueField ?? 'id' },
      query,
    )
    return response(finalize(options, reach, search, limit))
  }

  const custom = dimension.custom
  if (custom.valueSource === 'dictionary' && custom.dictionaryId) {
    return response(finalize(await sources.queryDictionary(custom.dictionaryId, query), reach, search, limit))
  }
  if (reach.unrestricted) return response([])
  return response(finalize(reach.values.map((value) => ({ value, label: value })), reach, search, limit))
}
