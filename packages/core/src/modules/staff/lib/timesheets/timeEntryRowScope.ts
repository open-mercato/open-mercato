import type { Filter, QueryOptions } from '@open-mercato/shared/lib/query/types'
import type { ProjectAccess } from '../time-tracking/access'

/** Matches no row: the scope answer for a caller with no membership and no staff record. */
export const TIME_ENTRY_NO_ROW_ID = '00000000-0000-0000-0000-000000000000'

type ScopedFilter = Filter & { orGroup?: string }

const PROJECTS_GROUP = 'staff_time_entry_scope_projects'
const OWN_GROUP = 'staff_time_entry_scope_own'

/**
 * The row rule of the time-entries list (`api/timesheets/time-entries/route.ts`)
 * as query-engine filters: entries on the caller's projects, plus the caller's own
 * entries that name no project. `null` when the caller manages every project
 * (no restriction). The two branches are OR groups, so the rule composes with any
 * AND filter of the query.
 */
export function buildTimeEntryRowScopeFilters(access: ProjectAccess): ScopedFilter[] | null {
  if (access.canManageAll) return null
  const filters: ScopedFilter[] = []
  if (access.projectIds.length > 0) {
    filters.push({ field: 'time_project_id', op: 'in', value: [...access.projectIds], orGroup: PROJECTS_GROUP })
  }
  if (access.staffMemberId) {
    filters.push({ field: 'time_project_id', op: 'exists', value: false, orGroup: OWN_GROUP })
    filters.push({ field: 'staff_member_id', op: 'eq', value: access.staffMemberId, orGroup: OWN_GROUP })
  }
  if (!filters.length) return [{ field: 'id', op: 'eq', value: TIME_ENTRY_NO_ROW_ID }]
  return filters
}

function scopeAsWhere(scope: ScopedFilter[]): Record<string, unknown> {
  const groups = new Map<string, Record<string, unknown>>()
  const common: Record<string, unknown> = {}
  for (const filter of scope) {
    const target = filter.orGroup ? (groups.get(filter.orGroup) ?? {}) : common
    target[filter.field] = { [`$${filter.op}`]: filter.value }
    if (filter.orGroup) groups.set(filter.orGroup, target)
  }
  return groups.size ? { ...common, $or: Array.from(groups.values()) } : common
}

/**
 * AND the row scope into existing query filters, keeping their shape: array
 * filters get the scope leaves appended (their OR groups stay separate from the
 * caller's), object filters are wrapped in `$and`. Returns `null` when the
 * existing filters already use OR groups, which cannot be combined safely:
 * the caller then denies the query.
 */
export function mergeTimeEntryRowScope(
  existing: QueryOptions['filters'],
  scope: ScopedFilter[],
): QueryOptions['filters'] | null {
  if (!existing) return scope
  if (Array.isArray(existing)) {
    if ((existing as ScopedFilter[]).some((filter) => filter.orGroup)) return null
    return [...existing, ...scope]
  }
  if (Object.keys(existing).length === 0) return scope
  return { $and: [existing, scopeAsWhere(scope)] } as QueryOptions['filters']
}
