import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  beginTransactionLifetime,
  completeTransactionLifetime,
  type TransactionOutcome,
} from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { AdvisoryLockUnavailableError, withAdvisoryXactLock } from '@open-mercato/shared/lib/db/advisoryLock'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { CustomerCompanyProfile, CustomerEntity } from '../data/entities'

export const COMPANY_HIERARCHY_MAX_ANCESTORS = 32
export const COMPANY_HIERARCHY_CHILDREN_DEFAULT_PAGE_SIZE = 20
export const COMPANY_HIERARCHY_CHILDREN_MAX_PAGE_SIZE = 100
export const COMPANY_HIERARCHY_CONFLICT_CODE = 'company_hierarchy_conflict'
export const COMPANY_HIERARCHY_COMMIT_UNKNOWN_CODE = 'company_hierarchy_commit_unknown'

export type CompanyHierarchyScope = {
  tenantId: string
  organizationId: string
}

export type CompanyHierarchyRef = {
  id: string
  displayName: string
  isActive: boolean
  updatedAt: string
}

export type CompanyHierarchyView = {
  parent: CompanyHierarchyRef | null
  ancestors: CompanyHierarchyRef[]
  children: CompanyHierarchyRef[]
  page: number
  pageSize: number
  total: number
}

type ChainRow = {
  id: string
  parent_id: string | null
  depth: number | string
}

type HeightRow = {
  height: number | string | null
  cyclic: boolean | null
}

export type CompanyAncestorChain = {
  ids: string[]
  status: 'complete' | 'cycle' | 'broken' | 'too_deep'
}

const ANCESTOR_CHAIN_SQL = `
with recursive chain(id, parent_id, depth, path) as (
  select p.entity_id, p.parent_company_id, 0, array[p.entity_id]
  from customer_companies p
  where p.entity_id = ? and p.tenant_id = ? and p.organization_id = ?
  union all
  select p.entity_id, p.parent_company_id, c.depth + 1, c.path || p.entity_id
  from chain c
  join customer_companies p
    on p.entity_id = c.parent_id and p.tenant_id = ? and p.organization_id = ?
  where c.depth < ? and not (p.entity_id = any(c.path))
)
select id, parent_id, depth from chain order by depth asc
`

const SUBTREE_HEIGHT_SQL = `
with recursive tree(id, depth, path, cyclic) as (
  select p.entity_id, 0, array[p.entity_id], false
  from customer_companies p
  where p.entity_id = ? and p.tenant_id = ? and p.organization_id = ?
  union all
  select p.entity_id, t.depth + 1, t.path || p.entity_id, p.entity_id = any(t.path)
  from tree t
  join customer_companies p
    on p.parent_company_id = t.id and p.tenant_id = ? and p.organization_id = ?
  where t.depth <= ? and not t.cyclic
)
select max(depth) as height, bool_or(cyclic) as cyclic from tree
`

export function companyHierarchyLockKey(scope: CompanyHierarchyScope): string {
  return `customers_company_hierarchy:${scope.tenantId.toLowerCase()}:${scope.organizationId.toLowerCase()}`
}

export async function buildCompanyHierarchyConflictError(
  key: 'cycle' | 'repairNeeded' | 'busy' | 'unavailable' | 'replay',
): Promise<CrudHttpError> {
  const { translate } = await resolveTranslations()
  const messages: Record<typeof key, string> = {
    cycle: translate(
      'customers.companies.hierarchy.errors.cycle',
      'This parent would make the company its own ancestor.',
    ),
    repairNeeded: translate(
      'customers.companies.hierarchy.errors.repairNeeded',
      'The company hierarchy contains an invalid link and needs repair before it can be changed.',
    ),
    busy: translate(
      'customers.companies.hierarchy.errors.busy',
      'Another change to the company hierarchy is in progress. Try again.',
    ),
    unavailable: translate(
      'customers.companies.hierarchy.errors.unavailable',
      'The company hierarchy could not be updated right now. Try again.',
    ),
    replay: translate(
      'customers.companies.hierarchy.errors.replay',
      'The company hierarchy changed since this action, so it can no longer be undone or redone.',
    ),
  }
  return new CrudHttpError(409, { error: messages[key], code: COMPANY_HIERARCHY_CONFLICT_CODE })
}

async function buildParentFieldError(
  status: 400 | 404,
  key: 'selfLink' | 'tooDeep' | 'notFound',
): Promise<CrudHttpError> {
  const { translate } = await resolveTranslations()
  const messages: Record<typeof key, string> = {
    selfLink: translate('customers.companies.hierarchy.errors.selfLink', 'A company cannot be its own parent.'),
    tooDeep: translate(
      'customers.companies.hierarchy.errors.tooDeep',
      'A company cannot have more than {{max}} levels of parent companies above it.',
      { max: COMPANY_HIERARCHY_MAX_ANCESTORS },
    ),
    notFound: translate('customers.companies.hierarchy.errors.parentNotFound', 'Parent company not found.'),
  }
  const message = messages[key]
  return new CrudHttpError(status, { error: message, fieldErrors: { parentCompanyId: message } })
}

type LifetimeSettler = (outcome: TransactionOutcome) => Promise<void>

/**
 * Registers a managed transaction lifetime for the lock transaction, so transactional
 * writers (custom fields) accept `txEm`. Completion runs in the context that began it and
 * waits for the real outcome, which is only known after the lock helper commits.
 */
function trackLockTransactionLifetime(txEm: EntityManager): LifetimeSettler {
  const lifetime = beginTransactionLifetime(txEm)
  let resolveOutcome: (outcome: TransactionOutcome) => void = () => undefined
  const outcome = new Promise<TransactionOutcome>((resolve) => {
    resolveOutcome = resolve
  })
  const completion = (async () => completeTransactionLifetime(txEm, lifetime, await outcome))()
  return async (settled) => {
    resolveOutcome(settled)
    await completion
  }
}

/**
 * Runs `fn` inside the per-organization company-topology lock. Every write that can change
 * the parent/child graph goes through here so reciprocal moves and attach/delete races
 * serialize. `fn` receives the lock transaction's EntityManager and must do all I/O on it;
 * that EntityManager carries a managed transaction lifetime whose completion callbacks run
 * after the lock transaction commits or rolls back.
 */
export async function withCompanyHierarchyLock<T>(
  em: EntityManager,
  scope: CompanyHierarchyScope,
  fn: (txEm: EntityManager) => Promise<T>,
): Promise<T> {
  const lockKey = companyHierarchyLockKey(scope)
  const lifetime: { settle: LifetimeSettler | null } = { settle: null }
  let value: T
  try {
    value = await withAdvisoryXactLock(em, lockKey, async (txEm) => {
      lifetime.settle = trackLockTransactionLifetime(txEm)
      return fn(txEm)
    })
  } catch (error) {
    await lifetime.settle?.('rolled_back')
    if (!(error instanceof AdvisoryLockUnavailableError) || error.key !== lockKey) throw error
    if (error.reason !== 'deadline') {
      getTelemetryRuntime()?.reportError(error, {
        module: 'customers',
        code: `customers.company_hierarchy_lock_${error.reason}`,
      })
    }
    if (error.reason === 'commit_unknown') {
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(503, {
        error: translate(
          'customers.companies.hierarchy.errors.commitUnknown',
          'The company could not be confirmed as saved. Reload it before trying again.',
        ),
        code: COMPANY_HIERARCHY_COMMIT_UNKNOWN_CODE,
      })
    }
    throw await buildCompanyHierarchyConflictError(error.reason === 'transient_db' ? 'unavailable' : 'busy')
  }
  await lifetime.settle?.('committed')
  return value
}

function toNumber(value: number | string | null | undefined): number {
  if (typeof value === 'number') return value
  if (typeof value === 'string' && value.length) return Number(value)
  return 0
}

/**
 * Walks up from `startId` (inclusive) through `parent_company_id`, bounded to
 * `COMPANY_HIERARCHY_MAX_ANCESTORS + 1` levels and confined to one tenant/organization.
 * Returns the ids start-first and whether the walk ended at a root, in a cycle, at a
 * reference outside the scope, or past the depth bound.
 */
export async function loadCompanyAncestorChain(
  em: EntityManager,
  scope: CompanyHierarchyScope,
  startId: string,
): Promise<CompanyAncestorChain> {
  const rows = await em.execute<ChainRow[]>(ANCESTOR_CHAIN_SQL, [
    startId,
    scope.tenantId,
    scope.organizationId,
    scope.tenantId,
    scope.organizationId,
    COMPANY_HIERARCHY_MAX_ANCESTORS + 1,
  ])
  const ordered = [...rows].sort((left, right) => toNumber(left.depth) - toNumber(right.depth))
  const ids = ordered.map((row) => row.id)
  const last = ordered[ordered.length - 1]
  if (!last || !last.parent_id) return { ids, status: 'complete' }
  if (ids.includes(last.parent_id)) return { ids, status: 'cycle' }
  if (ids.length > COMPANY_HIERARCHY_MAX_ANCESTORS + 1) return { ids, status: 'too_deep' }
  if (toNumber(last.depth) >= COMPANY_HIERARCHY_MAX_ANCESTORS + 1) return { ids, status: 'too_deep' }
  return { ids, status: 'broken' }
}

/**
 * Number of levels below `companyId` (0 for a leaf), confined to one tenant/organization.
 * `cyclic` reports a pre-existing loop inside the subtree.
 */
export async function loadCompanySubtreeHeight(
  em: EntityManager,
  scope: CompanyHierarchyScope,
  companyId: string,
): Promise<{ height: number; cyclic: boolean }> {
  const rows = await em.execute<HeightRow[]>(SUBTREE_HEIGHT_SQL, [
    companyId,
    scope.tenantId,
    scope.organizationId,
    scope.tenantId,
    scope.organizationId,
    COMPANY_HIERARCHY_MAX_ANCESTORS,
  ])
  const row = rows[0]
  return { height: toNumber(row?.height ?? 0), cyclic: row?.cyclic === true }
}

/**
 * Validates that `parentId` may become the parent of `companyId` (null while creating).
 * Must run on the lock transaction's EntityManager. Throws translated 400/404/409 errors.
 */
export async function assertCompanyParentAssignable(
  em: EntityManager,
  scope: CompanyHierarchyScope,
  companyId: string | null,
  parentId: string,
): Promise<void> {
  if (companyId && parentId.toLowerCase() === companyId.toLowerCase()) {
    throw await buildParentFieldError(400, 'selfLink')
  }
  const parent = await findOneWithDecryption(
    em,
    CustomerEntity,
    { id: parentId, kind: 'company', tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
    { fields: ['id'] },
    scope,
  )
  if (!parent) throw await buildParentFieldError(404, 'notFound')
  const chain = await loadCompanyAncestorChain(em, scope, parentId)
  if (!chain.ids.length) throw await buildParentFieldError(404, 'notFound')
  if (companyId && chain.ids.some((id) => id.toLowerCase() === companyId.toLowerCase())) {
    throw await buildCompanyHierarchyConflictError('cycle')
  }
  if (chain.status === 'cycle' || chain.status === 'broken') {
    throw await buildCompanyHierarchyConflictError('repairNeeded')
  }
  if (chain.status === 'too_deep') throw await buildParentFieldError(400, 'tooDeep')
  const subtree = companyId ? await loadCompanySubtreeHeight(em, scope, companyId) : { height: 0, cyclic: false }
  if (subtree.cyclic) throw await buildCompanyHierarchyConflictError('repairNeeded')
  if (chain.ids.length + subtree.height > COMPANY_HIERARCHY_MAX_ANCESTORS) {
    throw await buildParentFieldError(400, 'tooDeep')
  }
}

export async function countCompanyChildReferences(
  em: EntityManager,
  scope: CompanyHierarchyScope,
  companyId: string,
): Promise<number> {
  return em.count(CustomerCompanyProfile, {
    parentCompanyId: companyId,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  })
}

function toRef(entity: CustomerEntity): CompanyHierarchyRef {
  return {
    id: entity.id,
    displayName: entity.displayName,
    isActive: entity.isActive,
    updatedAt: entity.updatedAt.toISOString(),
  }
}

/**
 * Read model for `GET /api/customers/companies/{id}/hierarchy`: root-first ancestors (the
 * last one is the direct parent) and one page of direct children ordered by creation time.
 * Only live companies of the caller's tenant/organization are returned; labels are decrypted.
 */
export async function loadCompanyHierarchyView(
  em: EntityManager,
  scope: CompanyHierarchyScope,
  company: CustomerEntity,
  pagination: { page: number; pageSize: number },
): Promise<CompanyHierarchyView> {
  const chain = await loadCompanyAncestorChain(em, scope, company.id)
  const ancestorIds = chain.ids.slice(1, COMPANY_HIERARCHY_MAX_ANCESTORS + 1)
  const ancestorEntities = ancestorIds.length
    ? await findWithDecryption(
        em,
        CustomerEntity,
        { id: { $in: ancestorIds }, kind: 'company', tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
        undefined,
        scope,
      )
    : []
  const ancestorById = new Map(ancestorEntities.map((entity) => [entity.id, entity]))
  const ancestors: CompanyHierarchyRef[] = []
  for (const id of ancestorIds) {
    const entity = ancestorById.get(id)
    if (!entity) break
    ancestors.push(toRef(entity))
  }
  ancestors.reverse()

  const childWhere: FilterQuery<CustomerCompanyProfile> = {
    parentCompanyId: company.id,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    entity: { kind: 'company', deletedAt: null, tenantId: scope.tenantId, organizationId: scope.organizationId },
  }
  const total = await em.count(CustomerCompanyProfile, childWhere)
  const offset = (pagination.page - 1) * pagination.pageSize
  const childProfiles = total > offset
    ? await findWithDecryption(
        em,
        CustomerCompanyProfile,
        childWhere,
        {
          populate: ['entity'],
          orderBy: { createdAt: 'asc', id: 'asc' },
          limit: pagination.pageSize,
          offset,
        },
        scope,
      )
    : []
  const children = childProfiles
    .map((profile) => profile.entity)
    .filter((entity): entity is CustomerEntity => Boolean(entity && typeof entity === 'object'))
    .map(toRef)

  return {
    parent: ancestors.length ? ancestors[ancestors.length - 1] : null,
    ancestors,
    children,
    page: pagination.page,
    pageSize: pagination.pageSize,
    total,
  }
}

/**
 * Entity ids of the direct children of `parentId` within the caller's tenant and visible
 * organizations; backs the companies list `parentCompanyId` filter before pagination.
 */
export async function listDirectChildCompanyIds(
  em: EntityManager,
  scope: { tenantId: string | null; organizationIds: string[] | null },
  parentId: string,
): Promise<string[]> {
  if (!scope.tenantId) return []
  if (Array.isArray(scope.organizationIds) && scope.organizationIds.length === 0) return []
  const where: FilterQuery<CustomerCompanyProfile> = {
    parentCompanyId: parentId,
    tenantId: scope.tenantId,
    ...(Array.isArray(scope.organizationIds) ? { organizationId: { $in: scope.organizationIds } } : {}),
  }
  const profiles = await findWithDecryption(em, CustomerCompanyProfile, where, { fields: ['id', 'entity'] }, {
    tenantId: scope.tenantId,
    organizationId: null,
  })
  return profiles
    .map((profile) => (typeof profile.entity === 'string' ? profile.entity : profile.entity?.id))
    .filter((id): id is string => typeof id === 'string' && id.length > 0)
}
