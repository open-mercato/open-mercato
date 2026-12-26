import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

export const COMPANY_HIERARCHY_MAX_DEPTH = 32
export const COMPANY_HIERARCHY_LOCK_TIMEOUT_MS = 5000
export const COMPANY_HIERARCHY_CONFLICT_CODE = 'company_hierarchy_conflict'

type Scope = { tenantId: string; organizationId: string }
type ScopedCompany = Scope & { companyId: string }
type Translate = (key: string, fallback?: string, params?: Record<string, string | number>) => string

const scopedCompaniesSql = `
  from customer_companies profile
  join customer_entities entity on entity.id = profile.entity_id and entity.deleted_at is null
  where profile.tenant_id = ? and profile.organization_id = ?`

function hierarchyConflict(error: string, fieldError?: string): CrudHttpError {
  return new CrudHttpError(409, {
    error,
    code: COMPANY_HIERARCHY_CONFLICT_CODE,
    ...(fieldError ? { fieldErrors: { parentCompanyId: fieldError } } : {}),
  })
}

function isLockTimeout(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '55P03'
}

export async function lockCompanyHierarchy(
  em: EntityManager,
  { tenantId, organizationId }: Scope,
  translate: Translate,
): Promise<void> {
  const [{ previous }] = await em.execute<{ previous: string }[]>(`select current_setting('lock_timeout') as previous`)
  await em.execute(`select set_config('lock_timeout', ?, true)`, [`${COMPANY_HIERARCHY_LOCK_TIMEOUT_MS}ms`])
  try {
    await em.execute('select pg_advisory_xact_lock(hashtextextended(?, 0))', [
      `customers:company-hierarchy:${tenantId.toLowerCase()}:${organizationId.toLowerCase()}`,
    ])
  } catch (error) {
    if (!isLockTimeout(error)) throw error
    throw hierarchyConflict(translate(
      'customers.companies.hierarchy.errors.busy',
      'Another change to this company hierarchy is in progress. Try again.',
    ))
  }
  await em.execute(`select set_config('lock_timeout', ?, true)`, [previous])
}

export async function walkAncestors(em: EntityManager, { companyId, tenantId, organizationId }: ScopedCompany): Promise<string[]> {
  const rows = await em.execute<{ id: string }[]>(
    `with recursive companies as not materialized (
       select entity.id, profile.parent_company_id ${scopedCompaniesSql}
     ), ancestors as (
       select id, parent_company_id, 0 as depth, array[id] as path from companies where id = ?
       union all
       select parent.id, parent.parent_company_id, ancestors.depth + 1, ancestors.path || parent.id
       from ancestors
       join companies parent on parent.id = ancestors.parent_company_id
       where ancestors.depth < ? and not (parent.id = any(ancestors.path))
     )
     select id from ancestors order by depth`,
    [tenantId, organizationId, companyId, COMPANY_HIERARCHY_MAX_DEPTH],
  )
  return rows.map(({ id }) => id)
}

export async function subtreeHeight(em: EntityManager, { companyId, tenantId, organizationId }: ScopedCompany): Promise<number> {
  const [row] = await em.execute<{ height: number | null }[]>(
    `with recursive descendants as (
       select ?::uuid as id, 0 as depth, array[?::uuid] as path
       union all
       select profile.entity_id, descendants.depth + 1, descendants.path || profile.entity_id
       from descendants
       join customer_companies profile on profile.parent_company_id = descendants.id
       where profile.tenant_id = ? and profile.organization_id = ?
         and descendants.depth <= ? and not (profile.entity_id = any(descendants.path))
     )
     select max(depth) as height from descendants`,
    [companyId, companyId, tenantId, organizationId, COMPANY_HIERARCHY_MAX_DEPTH],
  )
  return Number(row?.height ?? 0)
}

function invalidParent(error: string): CrudHttpError {
  return new CrudHttpError(400, { error, fieldErrors: { parentCompanyId: error } })
}

export async function assertValidCompanyParent(
  em: EntityManager,
  { childId, parentId, tenantId, organizationId, translate, restoring = false }: Scope & {
    childId: string | null; parentId: string | null; translate: Translate; restoring?: boolean
  },
): Promise<void> {
  if (parentId === null) return
  const child = childId?.toLowerCase() ?? null
  const parent = parentId.toLowerCase()
  if (child === parent) {
    throw invalidParent(translate('customers.companies.hierarchy.errors.self', 'A company cannot be its own parent.'))
  }
  const chain = await walkAncestors(em, { companyId: parent, tenantId, organizationId })
  if (!chain.length) {
    const error = translate('customers.companies.hierarchy.errors.parentNotFound', 'Parent company not found.')
    if (restoring) throw hierarchyConflict(error, error)
    throw new CrudHttpError(404, { error, fieldErrors: { parentCompanyId: error } })
  }
  if (child !== null && chain.includes(child)) {
    const error = translate('customers.companies.hierarchy.errors.cycle', 'This parent would create a cycle.')
    throw hierarchyConflict(error, error)
  }
  const height = child === null ? 0 : await subtreeHeight(em, { companyId: child, tenantId, organizationId })
  if (chain.length + height > COMPANY_HIERARCHY_MAX_DEPTH) {
    throw invalidParent(translate('customers.companies.hierarchy.errors.depth', 'A company can have at most {{max}} ancestors.', {
      max: COMPANY_HIERARCHY_MAX_DEPTH,
    }))
  }
}

export async function loadCompanyAncestorIds(em: EntityManager, company: ScopedCompany): Promise<string[]> {
  return (await walkAncestors(em, company)).slice(1).reverse()
}

export async function listCompanyChildren(
  em: EntityManager,
  { companyId, tenantId, organizationId, page, pageSize }: ScopedCompany & { page: number; pageSize: number },
): Promise<{ ids: string[]; total: number }> {
  const childrenSql = `${scopedCompaniesSql} and profile.parent_company_id = ?`
  const params = [tenantId, organizationId, companyId]
  const children = await em.execute<{ id: string }[]>(
    `select entity.id ${childrenSql} order by entity.created_at asc, entity.id asc limit ? offset ?`,
    [...params, pageSize, (page - 1) * pageSize],
  )
  const [count] = await em.execute<{ total: string }[]>(`select count(*) as total ${childrenSql}`, params)
  return { ids: children.map(({ id }) => id), total: Number(count.total) }
}
