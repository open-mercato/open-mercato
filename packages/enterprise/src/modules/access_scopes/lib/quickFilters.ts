import type { RowAccessTerm } from '@open-mercato/shared/lib/access'
import { parseCommaSeparatedList } from '@open-mercato/shared/lib/string'
import type { AccessScopeRelationshipBinding } from './declarations'
import {
  bindingUsesAssignments,
  buildOwnTerms,
  buildSubordinateTerms,
  buildTeamTerms,
  RECORD_ASSIGNMENT_ENTITY_ID,
  type RelationshipHierarchyReach,
} from './rowAccess'
import {
  ACCESS_SCOPE_QUICK_FILTER_PARAM,
  ACCESS_SCOPE_QUICK_FILTER_VIEWS,
  type AccessScopeQuickFilterView,
} from './quickFilterViews'

export { ACCESS_SCOPE_QUICK_FILTER_PARAM, ACCESS_SCOPE_QUICK_FILTER_VIEWS, type AccessScopeQuickFilterView }

export type AccessScopeQuickFilterTarget = {
  entityId: string
  routePath: string
  tableId: string
}

export const ACCESS_SCOPE_QUICK_FILTER_TARGETS: readonly AccessScopeQuickFilterTarget[] = [
  { entityId: 'customers:customer_deal', routePath: 'customers/deals', tableId: 'customers.deals.list' },
]

export const QUICK_FILTER_NO_MATCH_ID = '00000000-0000-0000-0000-000000000000'

export type QuickFilterAccess = {
  userId: string
  tenantId: string
  hierarchy?: RelationshipHierarchyReach
}

export type QuickFilterContext = {
  tableOf: (entityId: string) => string | null
}

const MATCH_NONE: RowAccessTerm = { op: 'or', terms: [] }

export function parseQuickFilterView(value: unknown): AccessScopeQuickFilterView | null | undefined {
  const raw = Array.isArray(value) ? value[0] : value
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string' || raw.trim().length === 0) return undefined
  const normalized = raw.trim()
  return (ACCESS_SCOPE_QUICK_FILTER_VIEWS as readonly string[]).includes(normalized)
    ? normalized as AccessScopeQuickFilterView
    : null
}

function unassignedTerm(
  entityId: string,
  binding: AccessScopeRelationshipBinding,
  access: QuickFilterAccess,
  context: QuickFilterContext,
): RowAccessTerm {
  const terms: RowAccessTerm[] = [...(binding.owner ?? []), ...(binding.assignee ?? [])]
    .map((column) => ({ op: 'isNull', column }))
  if (bindingUsesAssignments(binding)) {
    const table = context.tableOf(RECORD_ASSIGNMENT_ENTITY_ID)
    if (!table) return MATCH_NONE
    terms.push({
      op: 'not',
      term: {
        op: 'exists',
        table,
        joinColumn: 'record_id',
        parentColumn: 'id',
        where: [
          { op: 'eq', column: 'entity_id', value: entityId },
          { op: 'eq', column: 'tenant_id', value: access.tenantId },
          { op: 'isNull', column: 'deleted_at' },
        ],
      },
    })
  }
  return terms.length > 0 ? { op: 'and', terms } : MATCH_NONE
}

export function buildQuickFilterTerm(
  entityId: string,
  binding: AccessScopeRelationshipBinding,
  view: AccessScopeQuickFilterView,
  access: QuickFilterAccess,
  context: QuickFilterContext,
): RowAccessTerm {
  if (view === 'unassigned') return unassignedTerm(entityId, binding, access, context)
  const own = buildOwnTerms(entityId, binding, access.userId, access, context)
  if (view === 'mine') return { op: 'or', terms: own }
  if (view === 'team') return { op: 'or', terms: [...own, ...buildTeamTerms(entityId, binding, access.userId, access, context)] }
  return { op: 'or', terms: buildSubordinateTerms(entityId, binding, access.userId, access, context) }
}

export function intersectQuickFilterIds(matched: readonly string[], existing: unknown): string[] {
  const raw = Array.isArray(existing) ? existing.join(',') : existing
  if (typeof raw !== 'string' || raw.trim().length === 0) return [...matched]
  const requested = new Set(parseCommaSeparatedList(raw))
  return matched.filter((id) => requested.has(id))
}
