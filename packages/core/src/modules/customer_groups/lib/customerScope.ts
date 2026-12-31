import type { EntityManager } from '@mikro-orm/postgresql'
import type { OrganizationScope } from '@open-mercato/shared/lib/auth/principal-service'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { conflict, forbidden } from '@open-mercato/shared/lib/crud/errors'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import type { QueryJoinEdge } from '@open-mercato/shared/lib/query/types'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveFeatureScopedOrganizationIds } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { CustomerGroup } from '../data/entities'
import { CUSTOMER_GROUP_MAX_ANCESTOR_DEPTH } from '../data/validators'

// Groups are tenant-scoped, but the customers a membership points at are
// organization-scoped. Every membership read/write that names a customer — and
// the explain-terms panel — must therefore check that the customer is visible in
// the caller's organization scope, or a user limited to organization A could read
// or change the groups (and so the pricing and terms) of organization B's customers.
//
// `customers` is read here purely as data access (raw SQL against its known table
// name, taken from `customers/data/entities.ts` `@Entity({ tableName })`) — never as
// a module import — the same "FK-id + snapshot" coupling rule `lib/reconcile.ts`
// follows for `catalog`/`sales`.
const CUSTOMER_TABLE = 'customer_entities'

export type CustomerScope = {
  tenantId: string
  // Same contract as `CrudCtx.organizationIds`: `null` is an unrestricted caller,
  // an empty array is a caller with no visible organization.
  organizationIds: string[] | null
}

async function isCustomerTablePresent(em: EntityManager): Promise<boolean> {
  const rows = await em.getConnection().execute('select to_regclass(?) is not null as present', [CUSTOMER_TABLE])
  return Array.isArray(rows) && (rows[0] as { present?: unknown } | undefined)?.present === true
}

export type CustomerInScope = { organizationId: string | null }

// `customers` is optional: when its table is absent no customer can be resolved, so
// every reference reads as "not found" (the callers' existing 400/404 path).
export async function findCustomerInScope(
  em: EntityManager,
  customerId: string,
  scope: CustomerScope,
  options: { includeDeleted?: boolean } = {},
): Promise<CustomerInScope | null> {
  const organizationIds = scope.organizationIds
  if (Array.isArray(organizationIds) && organizationIds.length === 0) return null
  if (!(await isCustomerTablePresent(em))) return null
  const params: string[] = [customerId, scope.tenantId]
  let sql = `select organization_id from ${CUSTOMER_TABLE} where id = ? and tenant_id = ?`
  if (!options.includeDeleted) sql += ' and deleted_at is null'
  if (Array.isArray(organizationIds)) {
    sql += ` and organization_id in (${organizationIds.map(() => '?').join(', ')})`
    params.push(...organizationIds)
  }
  sql += ' limit 1'
  const rows = await em.getConnection().execute(sql, params)
  if (!Array.isArray(rows) || rows.length === 0) return null
  const row = rows[0] as { organization_id?: unknown } | null | undefined
  const organizationId = row && typeof row.organization_id === 'string' ? row.organization_id : null
  return { organizationId }
}

export async function isCustomerInScope(
  em: EntityManager,
  customerId: string,
  scope: CustomerScope,
  options: { includeDeleted?: boolean } = {},
): Promise<boolean> {
  return (await findCustomerInScope(em, customerId, scope, options)) !== null
}

const MEMBERSHIP_TABLE = 'customer_group_memberships'
const CUSTOMER_GROUP_TABLE = 'customer_groups'

// A group write that affects a group's members — delete, update, commercial terms, or
// reorder — must not reach a membership the caller could not manage one by one. Counts
// live memberships on any of the given groups (or their live descendant groups, which
// inherit terms and hierarchy from them) whose customer is outside the caller's
// organizations; an unrestricted caller (`organizationIds: null`) never has any. A
// customer soft-deleted inside the caller's organizations still counts as in scope,
// exactly like the membership routes' `includeDeleted` lookup. Without a `customers`
// table no membership can be checked, and none can have been created through the
// membership routes, so nothing counts.
export async function countGroupMembershipsOutsideScope(
  em: EntityManager,
  groupId: string | readonly string[],
  scope: CustomerScope,
): Promise<number> {
  const organizationIds = scope.organizationIds
  if (organizationIds === null) return 0
<<<<<<< HEAD:packages/core/src/modules/customer_groups/lib/customerScope.ts
  const params: string[] = [scope.tenantId, groupId]
  let sql = `select count(*) as total from ${MEMBERSHIP_TABLE} m where m.tenant_id = ? and m.group_id = ? and m.deleted_at is null`
=======
  const groupIds = Array.from(new Set(Array.isArray(groupId) ? groupId : [groupId]))
  if (groupIds.length === 0) return 0
  const transaction = em.getTransactionContext()
  if (!(await isCustomerTablePresent(em, transaction))) return 0
  const seedValues = groupIds.map(() => '(cast(? as uuid))').join(', ')
  const params: string[] = [...groupIds, scope.tenantId, scope.tenantId]
  let sql = `with recursive affected_groups(id) as (
    values ${seedValues}
    union
    select child.id from ${CUSTOMER_GROUP_TABLE} child
    inner join affected_groups ag on child.parent_id = ag.id
    where child.tenant_id = ? and child.deleted_at is null
  )
  select count(*) as total from ${MEMBERSHIP_TABLE} m
    inner join ${CUSTOMER_TABLE} c on c.id = m.customer_id and c.tenant_id = m.tenant_id
    where m.tenant_id = ? and m.deleted_at is null
      and m.group_id in (select id from affected_groups)`
>>>>>>> 9c870798a2 (fix(customer_groups): enforce organization scope on shared group writes (#13883) (#14185)):packages/customer-groups/src/modules/customer_groups/lib/customerScope.ts
  if (organizationIds.length > 0) {
    if (!(await isCustomerTablePresent(em))) return 0
    sql += ` and not exists (select 1 from ${CUSTOMER_TABLE} c where c.id = m.customer_id and c.tenant_id = m.tenant_id`
    sql += ` and c.organization_id in (${organizationIds.map(() => '?').join(', ')}))`
    params.push(...organizationIds)
  }
  const rows = await em.getConnection().execute(sql, params)
  const total = Array.isArray(rows) ? Number((rows[0] as { total?: unknown } | undefined)?.total ?? 0) : 0
  return Number.isFinite(total) ? total : 0
}

type Translate = (key: string, fallback?: string) => string

export type GroupMembershipScopeAction = 'delete' | 'update' | 'terms' | 'reorder'

export type AllOrganizationsAccessReason = 'defaultGroup' | 'priority' | 'adopt'

// The organizations the caller's role may reach (`null` = unrestricted). This is the
// permission boundary, not the header selection: an unrestricted admin working in one
// organization may still manage a shared group.
export function permittedOrganizationIds(
  ctx: Pick<CommandRuntimeContext, 'organizationScope' | 'organizationIds'>,
): string[] | null {
  if (!ctx.organizationScope) return ctx.organizationIds
  const allowedIds = ctx.organizationScope.allowedIds
  return Array.isArray(allowedIds) ? Array.from(new Set(allowedIds)) : null
}

function resolveOptionalRbacService(container: CommandRuntimeContext['container']): RbacService | null {
  if (!container) return null
  const hasRegistration = (container as { hasRegistration?: (key: string) => boolean }).hasRegistration
  if (typeof hasRegistration === 'function') {
    return tryResolve<RbacService>(container, 'rbacService') ?? null
  }
  try {
    return (container.resolve('rbacService', { allowUnregistered: true }) as RbacService | null | undefined) ?? null
  } catch {
    return null
  }
}

// Intersects the caller's organization scope with the organizations where they actually
// hold `feature` (e.g. `customer_groups.groups.manage` or `customer_groups.terms.manage`).
// Prevents a user with an all-org view role plus an org-scoped manage role from bypassing
// org-scope guards on write routes.
export async function resolvePermittedOrganizationIdsForFeature(
  ctx: Pick<CommandRuntimeContext, 'container' | 'auth' | 'organizationScope' | 'organizationIds'>,
  em: EntityManager,
  feature: string,
): Promise<string[] | null> {
  const baseIds = permittedOrganizationIds(ctx)
  if (Array.isArray(baseIds) && baseIds.length === 0) return []
  const tenantId = ctx.auth?.tenantId ?? null
  const subject = ctx.auth?.sub ?? null
  if (!tenantId || !subject) return baseIds
  const rbac = resolveOptionalRbacService(ctx.container)
  if (
    !rbac
    || typeof rbac.resolveFeatureOrganizationAccess !== 'function'
    || typeof resolveFeatureScopedOrganizationIds !== 'function'
  ) {
    return baseIds
  }
  const featureIds = await resolveFeatureScopedOrganizationIds({
    em,
    rbac,
    subject,
    tenantId,
    organizationIds: baseIds,
    requiredFeatures: [feature],
  })
  if (featureIds === null) return baseIds
  if (baseIds === null) return featureIds
  const allowed = new Set(baseIds)
  return featureIds.filter((id) => allowed.has(id))
}

export async function isDefaultGroupOrAncestor(
  em: EntityManager,
  tenantId: string,
  groupId: string,
): Promise<boolean> {
  const defaultGroup = await em.findOne(
    CustomerGroup,
    { tenantId, isDefault: true, deletedAt: null },
    { fields: ['id', 'parentId', 'isDefault'] },
  )
  if (!defaultGroup || !defaultGroup.isDefault) return false
  if (defaultGroup.id === groupId) return true
  let currentParentId = defaultGroup.parentId ?? null
  const visited = new Set<string>([defaultGroup.id])
  for (let depth = 0; depth < CUSTOMER_GROUP_MAX_ANCESTOR_DEPTH && currentParentId; depth += 1) {
    if (currentParentId === groupId) return true
    if (visited.has(currentParentId)) break
    visited.add(currentParentId)
    const parent = await em.findOne(
      CustomerGroup,
      { id: currentParentId, tenantId, deletedAt: null },
      { fields: ['id', 'parentId'] },
    )
    currentParentId = parent?.parentId ?? null
  }
  return false
}

export async function assertGroupMembershipsInScope(
  em: EntityManager,
  tenantId: string,
  groupId: string | readonly string[],
  organizationIds: string[] | null,
  translate: Translate,
  action: GroupMembershipScopeAction = 'delete',
): Promise<void> {
  if ((await countGroupMembershipsOutsideScope(em, groupId, { tenantId, organizationIds })) === 0) return
  switch (action) {
    case 'update':
      throw conflict(
        translate(
          'customer_groups.errors.updateMembersOutsideScope',
          'This group has members in organizations you cannot access, so you cannot update it.',
        ),
      )
    case 'terms':
      throw conflict(
        translate(
          'customer_groups.errors.termsMembersOutsideScope',
          'This group has members in organizations you cannot access, so you cannot change its commercial terms.',
        ),
      )
    case 'reorder':
      throw conflict(
        translate(
          'customer_groups.errors.reorderMembersOutsideScope',
          'One or more groups have members in organizations you cannot access, so you cannot reorder them.',
        ),
      )
    case 'delete':
    default:
      throw conflict(
        translate(
          'customer_groups.errors.deleteMembersOutsideScope',
          'This group has members in organizations you cannot access, so you cannot delete it.',
        ),
      )
  }
}

export function assertAllOrganizationsAccess(
  organizationIds: string[] | null,
  translate: Translate,
  reason: AllOrganizationsAccessReason,
): void {
  if (organizationIds === null) return
  switch (reason) {
    case 'defaultGroup':
      throw forbidden(
        translate(
          'customer_groups.errors.defaultGroupAllOrganizationsRequired',
          'Managing the default customer group requires access to all organizations.',
        ),
      )
    case 'priority':
      throw forbidden(
        translate(
          'customer_groups.errors.priorityAllOrganizationsRequired',
          'Changing customer group priority requires access to all organizations.',
        ),
      )
    case 'adopt':
      throw forbidden(
        translate(
          'customer_groups.errors.adoptAllOrganizationsRequired',
          'Adopting orphaned customer groups requires access to all organizations.',
        ),
      )
  }
}

// Membership lists that do not name a customer (by group, by id, or unfiltered) are
// narrowed inside the list query itself: the query engine turns a filter on a join
// alias into a correlated `exists (select 1 from customer_entities ...)` that also
// carries the query's tenant guard. Its bind parameters grow with the caller's
// organization count, never with the number of memberships in the tenant.
export const CUSTOMER_SCOPE_JOIN_ALIAS = 'scope_customer'

export const customerScopeJoin: QueryJoinEdge = {
  alias: CUSTOMER_SCOPE_JOIN_ALIAS,
  table: CUSTOMER_TABLE,
  from: { field: 'customer_id' },
  to: { field: 'id' },
  type: 'inner',
}

// Only call it for a restricted caller (`organizationIds` is an array). Returns null
// when nothing can be visible — no organization, or no `customers` table to join —
// so the caller answers with an empty list instead of querying a missing table.
export async function buildCustomerScopeListFilter(
  em: EntityManager,
  organizationIds: string[],
): Promise<Record<string, { $in: string[] }> | null> {
  const uniqueOrganizationIds = Array.from(new Set(organizationIds))
  if (uniqueOrganizationIds.length === 0) return null
  if (!(await isCustomerTablePresent(em))) return null
  return { [`${CUSTOMER_SCOPE_JOIN_ALIAS}.organization_id`]: { $in: uniqueOrganizationIds } }
}

// Hand-written routes resolve an `OrganizationScope` themselves; this derives the
// `organizationIds` list exactly the way `makeCrudRoute` derives `ctx.organizationIds`
// from the same scope, so the memberships CRUD and explain-terms enforce one rule.
export function organizationIdsFromScope(
  scope: OrganizationScope | null,
  fallbackOrganizationId: string | null,
): string[] | null {
  if (!scope) return fallbackOrganizationId ? [fallbackOrganizationId] : null
  if (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 0) return []
  const filterIds = Array.isArray(scope.filterIds)
    ? scope.filterIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : null
  if (filterIds === null) {
    if (scope.allowedIds === null) return null
    return fallbackOrganizationId ? [fallbackOrganizationId] : Array.from(new Set(scope.allowedIds))
  }
  if (filterIds.length > 0) return Array.from(new Set(filterIds))
  if (!fallbackOrganizationId) return []
  const allowedIds = Array.isArray(scope.allowedIds) ? scope.allowedIds : null
  if (allowedIds === null || allowedIds.includes(fallbackOrganizationId)) {
    return [fallbackOrganizationId]
  }
  return []
}
