import { AccessSubjectRequiredError } from '../access/errors'
import { fieldHookAppliesTo, type AccessScopeFieldHook, type FieldUse } from '../access/types'
import { normalizeFilters } from './join-utils'
import type { FilterOp, QueryOptions } from './types'

export type AccessScopeFieldHookResolver = () => AccessScopeFieldHook | null | undefined

const SEARCH_FILTER_OPS: ReadonlySet<FilterOp> = new Set<FilterOp>(['like', 'ilike', 'not_ilike'])

function uniqueFields(fields: readonly string[]): string[] {
  return Array.from(new Set(fields.filter((field) => field.length > 0)))
}

export function resolveAccessScopeFieldHook(resolver?: AccessScopeFieldHookResolver): AccessScopeFieldHook | null {
  if (!resolver) return null
  return resolver() ?? null
}

export function collectQueryFieldUse(opts: Pick<QueryOptions, 'filters' | 'sort'>): FieldUse {
  const filters = normalizeFilters(opts.filters)
  const sortFields = (opts.sort ?? []).flatMap((entry) => [entry.field, ...(entry.fallbackFields ?? [])])
  return {
    filter: uniqueFields(filters.map((filter) => String(filter.field))),
    sort: uniqueFields(sortFields.map(String)),
    group: [],
    aggregate: [],
    search: uniqueFields(filters
      .filter((filter) => SEARCH_FILTER_OPS.has(filter.op))
      .map((filter) => String(filter.field))),
  }
}

export async function validateQueryFieldAccess(
  hook: AccessScopeFieldHook | null,
  entityId: string,
  opts: Pick<QueryOptions, 'filters' | 'sort' | 'accessSubject'>,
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
