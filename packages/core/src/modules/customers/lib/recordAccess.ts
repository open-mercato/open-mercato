import { raw } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { compileRowAccessPredicatePositional, type RecordReadGuard, type RecordReadOrmScope } from '@open-mercato/shared/lib/access/route'
import { E } from '#generated/entities.ids.generated'
import { CUSTOMER_INTERACTION_TASK_SOURCE } from './interactionCompatibility'

export type CustomerParentRefs = { entityId?: string | null; dealId?: string | null }

export async function canReadCustomerParents(access: RecordReadGuard, refs: CustomerParentRefs): Promise<boolean> {
  if (!access.isActive) return true
  if (refs.entityId && !(await access.canRead(E.customers.customer_entity, refs.entityId))) return false
  if (refs.dealId && !(await access.canRead(E.customers.customer_deal, refs.dealId))) return false
  return true
}

export async function filterRowsByCustomerParents<T>(
  access: RecordReadGuard,
  rows: T[],
  readRefs: (row: T) => CustomerParentRefs,
): Promise<T[]> {
  if (!access.isActive || rows.length === 0) return rows
  const refs = rows.map(readRefs)
  const entityIds = refs.map((ref) => ref.entityId).filter((id): id is string => typeof id === 'string' && id.length > 0)
  const dealIds = refs.map((ref) => ref.dealId).filter((id): id is string => typeof id === 'string' && id.length > 0)
  const [readableEntityIds, readableDealIds] = await Promise.all([
    access.filterIds(E.customers.customer_entity, Array.from(new Set(entityIds))),
    access.filterIds(E.customers.customer_deal, Array.from(new Set(dealIds))),
  ])
  const entitySet = new Set(readableEntityIds)
  const dealSet = new Set(readableDealIds)
  return rows.filter((_row, index) => {
    const ref = refs[index]
    if (ref.entityId && !entitySet.has(ref.entityId)) return false
    if (ref.dealId && !dealSet.has(ref.dealId)) return false
    return true
  })
}

export function applyRecordReadOrmScope(where: Record<string, unknown>, scope: RecordReadOrmScope): boolean {
  if (scope.kind === 'deny') return false
  if (scope.kind === 'filter') {
    const existing = Array.isArray(where.$and) ? where.$and : []
    where.$and = [...existing, scope.filter]
  }
  return true
}

export async function customerRowAccessFilter(
  em: EntityManager,
  access: RecordReadGuard,
  entityId: string,
  target: 'row' | 'interactionParent' = 'row',
): Promise<Record<string, unknown>> {
  const predicate = await access.rowPredicate(entityId, 'acl_target')
  if (!predicate) return { id: { $in: [] } }
  const fragment = compileRowAccessPredicatePositional(predicate, em.getKysely())
  const condition = raw((alias) => target === 'interactionParent'
    ? `(${alias}.entity_id is null or exists (
        select 1 from customer_entities acl_target
        where acl_target.id = ${alias}.entity_id
          and acl_target.tenant_id = ${alias}.tenant_id
          and acl_target.organization_id = ${alias}.organization_id
          and (${fragment.sql})
      ))`
    : fragment.sql.replaceAll('"acl_target".', `${alias}.`), fragment.parameters)
  return { [condition]: [] }
}

export async function filterRowsForRecordReadOrmScope<T>(
  access: RecordReadGuard,
  scope: RecordReadOrmScope,
  entityId: string,
  rows: T[],
  getId: (row: T) => unknown,
): Promise<T[]> {
  if (scope.kind === 'deny') return []
  if (scope.kind !== 'rows') return rows
  return access.filterRows(entityId, rows, getId)
}

type CanonicalTodoRowRef = { todoId: string; todoSource: string }

function isCanonicalTodoRow(row: CanonicalTodoRowRef): boolean {
  return row.todoSource === CUSTOMER_INTERACTION_TASK_SOURCE
}

export async function filterReadableCanonicalTodoRows<T extends CanonicalTodoRowRef>(
  access: RecordReadGuard,
  rows: T[],
): Promise<T[]> {
  if (!access.isActive || rows.length === 0) return rows
  const canonicalIds = Array.from(new Set(rows.filter(isCanonicalTodoRow).map((row) => row.todoId)))
  const readable = new Set(await access.filterIds(E.customers.customer_interaction, canonicalIds))
  return rows.filter((row) => !isCanonicalTodoRow(row) || readable.has(row.todoId))
}
