import { AccessSubjectRequiredError } from '../access/errors'
import { fieldHookAppliesTo, type AccessScopeFieldHook, type FieldUse } from '../access/types'
import { normalizeFilters } from './join-utils'
import type { AccentSearchPredicate, FilterOp, QueryOptions } from './types'

export type AccessScopeFieldHookResolver = () => AccessScopeFieldHook | null | undefined

const SEARCH_FILTER_OPS: ReadonlySet<FilterOp> = new Set<FilterOp>(['like', 'ilike', 'not_ilike', 'accent_search'])

function uniqueFields(fields: readonly string[]): string[] {
  return Array.from(new Set(fields.filter((field) => field.length > 0)))
}

export function resolveAccessScopeFieldHook(resolver?: AccessScopeFieldHookResolver): AccessScopeFieldHook | null {
  if (!resolver) return null
  return resolver() ?? null
}

export function collectQueryFieldUse(opts: Pick<QueryOptions, 'filters' | 'sort' | 'preferredSearchOrder'>): FieldUse {
  const filters = normalizeFilters(opts.filters)
  const sortFields = [
    ...(opts.sort ?? []).flatMap((entry) => [entry.field, ...(entry.fallbackFields ?? [])]),
    ...(opts.preferredSearchOrder ? [
      ...opts.preferredSearchOrder.columns,
      ...(opts.preferredSearchOrder.tiebreakColumn ? [opts.preferredSearchOrder.tiebreakColumn] : []),
    ] : []),
  ]
  const filterFields = filters.flatMap((filter) =>
    filter.op === 'accent_search'
      ? [...(filter.value as AccentSearchPredicate).columns]
      : [String(filter.field)],
  )
  const searchFields = filters
    .filter((filter) => SEARCH_FILTER_OPS.has(filter.op))
    .flatMap((filter) =>
      filter.op === 'accent_search'
        ? [...(filter.value as AccentSearchPredicate).columns]
        : [String(filter.field)],
    )
  return {
    filter: uniqueFields(filterFields),
    sort: uniqueFields(sortFields.map(String)),
    group: [],
    aggregate: [],
    search: uniqueFields(searchFields),
  }
}

export async function validateQueryFieldAccess(
  hook: AccessScopeFieldHook | null,
  entityId: string,
  opts: Pick<QueryOptions, 'filters' | 'sort' | 'preferredSearchOrder' | 'accessSubject'>,
  fallbackGoverns?: (entityId: string) => boolean,
): Promise<void> {
  if (!hook || !fieldHookAppliesTo(hook, entityId)) return
  if (!opts.accessSubject) {
    const governed = typeof hook.governs === 'function'
      ? hook.governs(entityId)
      : fallbackGoverns?.(entityId) === true
    if (governed) throw new AccessSubjectRequiredError(entityId)
    return
  }
  await hook.validateQuery(entityId, opts.accessSubject, collectQueryFieldUse(opts))
}
