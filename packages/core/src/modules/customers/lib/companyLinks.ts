import type { EntityManager } from '@mikro-orm/postgresql'
import { LockMode } from '@mikro-orm/core'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { getUniqueViolationConstraint, isUniqueViolation } from '@open-mercato/shared/lib/db/pg-errors'
import {
  CustomerCompanyLink,
  CustomerCompanyLinkType,
  CustomerEntity,
  type CustomerCompanyLinkDependencyType,
} from '../data/entities'

export const MAX_COMPANY_LINKS = 2000
export const COMPANY_LINK_READ_BATCH_SIZE = 250
export const COMPANY_LINK_CYCLE_GUARD_HOPS = 1000
export const COMPANY_LINKS_DEFAULT_PAGE_SIZE = 50
export const COMPANY_LINKS_MAX_PAGE_SIZE = 100

export type CompanyLinkScope = {
  tenantId: string
  organizationId: string
}

type CompanyLockDatabase = {
  customer_entities: { id: string; kind: string; tenant_id: string; organization_id: string; deleted_at: Date | null }
}

export type CompanyLinkRole = 'parent' | 'child' | 'peer'

export type CompanyLinkErrorCode =
  | 'company_link_type_duplicate_name'
  | 'company_link_type_dependency_type_locked'
  | 'company_link_type_in_use'
  | 'company_link_type_not_found'
  | 'company_link_type_labels_required'
  | 'company_link_self'
  | 'company_link_duplicate'
  | 'company_link_parent_exists'
  | 'company_link_cycle'
  | 'company_link_company_not_found'
  | 'company_link_cardinality_limit'
  | 'company_link_direction_required'
  | 'company_link_pair_changed'
  | 'company_link_not_found'
  | 'company_link_replay_conflict'
  | 'company_link_changed'
  | 'company_link_type_changed'

type ErrorDefinition = { status: number; key: string; fallback: string }

const ERRORS: Record<CompanyLinkErrorCode, ErrorDefinition> = {
  company_link_type_duplicate_name: {
    status: 409,
    key: 'customers.companyLinkTypes.errors.duplicateName',
    fallback: 'A relationship type with this name already exists.',
  },
  company_link_type_dependency_type_locked: {
    status: 409,
    key: 'customers.companyLinkTypes.errors.dependencyTypeLocked',
    fallback: 'The dependency type cannot change while relationships use this type.',
  },
  company_link_type_in_use: {
    status: 409,
    key: 'customers.companyLinkTypes.errors.inUse',
    fallback: 'This relationship type is in use (relationships: {{count}}). Remove them first.',
  },
  company_link_type_not_found: {
    status: 404,
    key: 'customers.companyLinkTypes.errors.notFound',
    fallback: 'Relationship type not found.',
  },
  company_link_type_labels_required: {
    status: 400,
    key: 'customers.companyLinkTypes.errors.labelsRequired',
    fallback: 'Parent and child labels are required for a parent → child type.',
  },
  company_link_self: {
    status: 409,
    key: 'customers.companyLinks.errors.selfRelation',
    fallback: 'A company cannot be related to itself.',
  },
  company_link_duplicate: {
    status: 409,
    key: 'customers.companyLinks.errors.duplicate',
    fallback: 'These companies are already related through this type.',
  },
  company_link_parent_exists: {
    status: 409,
    key: 'customers.companyLinks.errors.parentExists',
    fallback: 'This company already has a parent of this relationship type.',
  },
  company_link_cycle: {
    status: 409,
    key: 'customers.companyLinks.errors.cycle',
    fallback: 'This relationship would make a company its own descendant.',
  },
  company_link_company_not_found: {
    status: 404,
    key: 'customers.companyLinks.errors.companyNotFound',
    fallback: 'Company not found.',
  },
  company_link_cardinality_limit: {
    status: 409,
    key: 'customers.companyLinks.errors.cardinalityLimit',
    fallback: 'A company can have at most {{limit}} relationships.',
  },
  company_link_direction_required: {
    status: 400,
    key: 'customers.companyLinks.errors.directionRequired',
    fallback: 'Choose which company is the parent when switching to a parent → child type.',
  },
  company_link_pair_changed: {
    status: 400,
    key: 'customers.companyLinks.errors.pairChanged',
    fallback: 'A relationship keeps its two companies. Remove it and add a new one instead.',
  },
  company_link_not_found: {
    status: 404,
    key: 'customers.companyLinks.errors.notFound',
    fallback: 'Relationship not found.',
  },
  company_link_replay_conflict: {
    status: 409,
    key: 'customers.companyLinks.errors.replayConflict',
    fallback: 'This record changed after the action you are undoing or redoing. Reload it and try again.',
  },
  company_link_changed: {
    status: 409,
    key: 'customers.companyLinks.errors.changed',
    fallback: 'Someone else changed this relationship. Reload it and try again.',
  },
  company_link_type_changed: {
    status: 409,
    key: 'customers.companyLinks.errors.typeChanged',
    fallback: 'This relationship type changed while the form was open. Check the type and the direction, then save again.',
  },
}

export async function companyLinkError(
  code: CompanyLinkErrorCode,
  extra: Record<string, unknown> = {},
  params: Record<string, string | number> = {},
): Promise<CrudHttpError> {
  const { translate } = await resolveTranslations()
  const definition = ERRORS[code]
  return new CrudHttpError(definition.status, {
    error: translate(definition.key, definition.fallback, params),
    code,
    ...extra,
  })
}

export function normalizeCompanyLinkTypeName(name: string): string {
  return name.trim().toLowerCase()
}

export function canonicalizeCompanyLinkPair(
  dependencyType: CustomerCompanyLinkDependencyType,
  sourceCompanyId: string,
  targetCompanyId: string,
): { sourceCompanyId: string; targetCompanyId: string } {
  const source = sourceCompanyId.toLowerCase()
  const target = targetCompanyId.toLowerCase()
  if (dependencyType === 'equal' && target < source) {
    return { sourceCompanyId: target, targetCompanyId: source }
  }
  return { sourceCompanyId: source, targetCompanyId: target }
}

export type CompanyLinkTypeLabels = {
  name: string
  dependencyType: CustomerCompanyLinkDependencyType
  parentLabel?: string | null
  childLabel?: string | null
}

export function resolveCompanyLinkOrientation(
  link: { sourceCompanyEntityId: string; targetCompanyEntityId: string },
  viewedCompanyId: string,
  type: CompanyLinkTypeLabels,
): { role: CompanyLinkRole; label: string; relatedCompanyId: string } {
  const viewed = viewedCompanyId.toLowerCase()
  const viewedIsSource = link.sourceCompanyEntityId.toLowerCase() === viewed
  const relatedCompanyId = viewedIsSource ? link.targetCompanyEntityId : link.sourceCompanyEntityId
  if (type.dependencyType !== 'parent_child') {
    return { role: 'peer', label: type.name, relatedCompanyId }
  }
  if (viewedIsSource) {
    return { role: 'child', label: type.childLabel || type.name, relatedCompanyId }
  }
  return { role: 'parent', label: type.parentLabel || type.name, relatedCompanyId }
}

function uniqueSorted(ids: string[]): string[] {
  return Array.from(new Set(ids.map((id) => id.toLowerCase()))).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
}

/**
 * Opens the unit of work of one relationship command. It is separate from the request manager
 * on purpose: the command flushes inside its own transaction, which must not carry pending
 * changes of other code, and its locked reads must not be answered from an older identity map.
 */
export function forkCompanyLinkWriteManager(ctx: Pick<CommandRuntimeContext, 'container'>): EntityManager {
  return (ctx.container.resolve('em') as EntityManager).fork()
}

/**
 * Locks link-type rows with one `SELECT … ORDER BY id FOR UPDATE`. Postgres locks the rows in
 * the sorted order, so two writers that touch the same types always queue in the same order.
 * Soft-deleted rows are locked too (undo of a type delete needs them); callers decide what a
 * deleted type means.
 */
export async function lockCompanyLinkTypes(
  em: EntityManager,
  scope: CompanyLinkScope,
  typeIds: string[],
): Promise<Map<string, CustomerCompanyLinkType>> {
  const rows = await findWithDecryption(
    em,
    CustomerCompanyLinkType,
    { id: { $in: uniqueSorted(typeIds) }, tenantId: scope.tenantId, organizationId: scope.organizationId },
    { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true, orderBy: { id: 'asc' } },
    scope,
  )
  return new Map(rows.map((row) => [row.id.toLowerCase(), row]))
}

/**
 * Locks the live company rows of the given ids with one `SELECT … ORDER BY id FOR NO KEY UPDATE`
 * and returns the ids it found. The mode conflicts with the lock of the company delete command,
 * so a relationship insert and a company delete serialize, but not with the key-share lock a
 * foreign key takes, so a company or deal write that refers to the same companies in another
 * order cannot deadlock with it.
 */
export async function lockCompanyRows(
  em: EntityManager,
  scope: CompanyLinkScope,
  companyIds: string[],
): Promise<Set<string>> {
  const rows = await em.getKysely<CompanyLockDatabase>()
    .selectFrom('customer_entities')
    .select('id')
    .where('id', 'in', uniqueSorted(companyIds))
    .where('kind', '=', 'company')
    .where('deleted_at', 'is', null)
    .where('tenant_id', '=', scope.tenantId)
    .where('organization_id', '=', scope.organizationId)
    .orderBy('id')
    .forNoKeyUpdate()
    .execute()
  return new Set(rows.map((row) => row.id.toLowerCase()))
}

const CYCLE_SQL = `
with recursive ancestors(id, depth) as (
  select l.source_company_entity_id, 1
  from customer_company_links l
  where l.target_company_entity_id = ? and l.link_type_id = ? and l.deleted_at is null
    and l.tenant_id = ? and l.organization_id = ? and l.id <> ?
  union all
  select l.source_company_entity_id, a.depth + 1
  from ancestors a
  join customer_company_links l on l.target_company_entity_id = a.id
  where l.link_type_id = ? and l.deleted_at is null
    and l.tenant_id = ? and l.organization_id = ? and l.id <> ? and a.depth < ?
)
select bool_or(id = ?) as reaches_child, max(depth) as max_depth from ancestors
`

const NO_LINK_ID = '00000000-0000-0000-0000-000000000000'

type CycleRow = { reaches_child: boolean | null; max_depth: number | string | null }

/**
 * Walks up from the proposed parent over active rows of the same type and reports whether
 * the proposed child is among its ancestors. Hitting the hop guard fails closed (cycle).
 * `excludeLinkId` hides the row being updated so a direction swap is judged on its new shape.
 */
export async function wouldCreateCompanyLinkCycle(
  em: EntityManager,
  scope: CompanyLinkScope,
  input: { linkTypeId: string; parentId: string; childId: string; excludeLinkId?: string | null },
): Promise<boolean> {
  const exclude = input.excludeLinkId ?? NO_LINK_ID
  const rows = await em.execute<CycleRow[]>(CYCLE_SQL, [
    input.parentId,
    input.linkTypeId,
    scope.tenantId,
    scope.organizationId,
    exclude,
    input.linkTypeId,
    scope.tenantId,
    scope.organizationId,
    exclude,
    COMPANY_LINK_CYCLE_GUARD_HOPS,
    input.childId,
  ])
  const row = rows[0]
  if (row?.reaches_child === true) return true
  const maxDepth = Number(row?.max_depth ?? 0)
  return Number.isFinite(maxDepth) && maxDepth >= COMPANY_LINK_CYCLE_GUARD_HOPS
}

export async function countActiveCompanyLinks(
  em: EntityManager,
  scope: CompanyLinkScope,
  companyId: string,
): Promise<number> {
  return em.count(CustomerCompanyLink, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    deletedAt: null,
    $or: [{ sourceCompanyEntityId: companyId }, { targetCompanyEntityId: companyId }],
  })
}

/** Counts the active relationships of several companies in one statement; a company without any is absent. */
export async function countActiveLinksByCompany(
  em: EntityManager,
  scope: CompanyLinkScope,
  companyIds: string[],
): Promise<Map<string, number>> {
  const ids = uniqueSorted(companyIds)
  const counts = new Map<string, number>()
  if (!ids.length) return counts
  const placeholders = ids.map(() => '?').join(', ')
  const side = (column: string) =>
    `select ${column} as company_id from customer_company_links
     where tenant_id = ? and organization_id = ? and deleted_at is null and ${column} in (${placeholders})`
  const params = [scope.tenantId, scope.organizationId, ...ids]
  const rows = await em.execute<Array<{ company_id: string; count: number | string }>>(
    `select company_id, count(*) as count
     from (${side('source_company_entity_id')} union all ${side('target_company_entity_id')}) sides
     group by company_id`,
    [...params, ...params],
  )
  for (const row of rows) counts.set(String(row.company_id).toLowerCase(), Number(row.count))
  return counts
}

function removedCompanyLinksWhere(scope: CompanyLinkScope, companyId: string) {
  return {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    deletedAt: { $ne: null },
    $or: [{ sourceCompanyEntityId: companyId }, { targetCompanyEntityId: companyId }],
  }
}

export async function countRemovedCompanyLinks(em: EntityManager, scope: CompanyLinkScope, companyId: string): Promise<number> {
  return em.count(CustomerCompanyLink, removedCompanyLinksWhere(scope, companyId))
}

/**
 * Hard-deletes the soft-deleted relationship rows of a company that is about to be removed,
 * so the foreign keys let the company row go. Callers must have proven no active row remains.
 */
export async function deleteRemovedCompanyLinks(
  em: EntityManager,
  scope: CompanyLinkScope,
  companyId: string,
): Promise<void> {
  await em.nativeDelete(CustomerCompanyLink, removedCompanyLinksWhere(scope, companyId))
}

export async function countActiveLinksByType(
  em: EntityManager,
  tenantId: string,
  organizationIds: string[] | null,
  typeIds: string[],
): Promise<Map<string, number>> {
  const ids = uniqueSorted(typeIds)
  const counts = new Map<string, number>()
  if (!ids.length || (organizationIds !== null && !organizationIds.length)) return counts
  const placeholders = ids.map(() => '?').join(', ')
  const orgFilter = organizationIds === null ? '' : ` and organization_id in (${organizationIds.map(() => '?').join(', ')})`
  const rows = await em.execute<Array<{ link_type_id: string; count: number | string }>>(
    `select link_type_id, count(*) as count from customer_company_links
     where tenant_id = ? and deleted_at is null and link_type_id in (${placeholders})${orgFilter}
     group by link_type_id`,
    [tenantId, ...ids, ...(organizationIds ?? [])],
  )
  for (const row of rows) counts.set(String(row.link_type_id).toLowerCase(), Number(row.count))
  return counts
}

export async function countActiveLinksForType(
  em: EntityManager,
  scope: CompanyLinkScope,
  typeId: string,
): Promise<number> {
  return em.count(CustomerCompanyLink, {
    linkTypeId: typeId,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    deletedAt: null,
  })
}

export type CompanyLinkInvariantInput = {
  scope: CompanyLinkScope
  type: CustomerCompanyLinkType
  sourceCompanyId: string
  targetCompanyId: string
  excludeLinkId?: string | null
  checkCardinality: boolean
}

/**
 * Runs every relationship invariant. Must be called inside the write transaction after the
 * type rows and both company rows were locked; throws translated errors.
 */
export async function assertCompanyLinkInvariants(
  em: EntityManager,
  input: CompanyLinkInvariantInput,
): Promise<void> {
  const { scope, type, sourceCompanyId, targetCompanyId } = input
  const excludeLinkId = input.excludeLinkId ?? null
  if (sourceCompanyId === targetCompanyId) throw await companyLinkError('company_link_self')

  const baseWhere = {
    linkTypeId: type.id,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    deletedAt: null,
    ...(excludeLinkId ? { id: { $ne: excludeLinkId } } : {}),
  }
  const duplicate = await em.count(CustomerCompanyLink, {
    ...baseWhere,
    sourceCompanyEntityId: sourceCompanyId,
    targetCompanyEntityId: targetCompanyId,
  })
  if (duplicate > 0) throw await companyLinkError('company_link_duplicate')

  if (type.dependencyType === 'parent_child') {
    const existingParentLink = await findOneWithDecryption(
      em,
      CustomerCompanyLink,
      { ...baseWhere, targetCompanyEntityId: targetCompanyId },
      undefined,
      scope,
    )
    if (existingParentLink) throw await companyLinkError('company_link_parent_exists')
    const cycle = await wouldCreateCompanyLinkCycle(em, scope, {
      linkTypeId: type.id,
      parentId: sourceCompanyId,
      childId: targetCompanyId,
      excludeLinkId,
    })
    if (cycle) throw await companyLinkError('company_link_cycle')
  }

  if (input.checkCardinality) {
    const counts = await countActiveLinksByCompany(em, scope, [sourceCompanyId, targetCompanyId])
    if (Array.from(counts.values()).some((count) => count >= MAX_COMPANY_LINKS)) {
      throw await companyLinkError('company_link_cardinality_limit', { limit: MAX_COMPANY_LINKS }, { limit: MAX_COMPANY_LINKS })
    }
  }
}

/** Maps a unique-index race the application checks did not catch to the friendly error. */
export async function mapCompanyLinkWriteError(error: unknown): Promise<unknown> {
  if (!isUniqueViolation(error)) return error
  const constraint = getUniqueViolationConstraint(error)
  if (constraint === 'customer_company_links_single_parent_uq') return companyLinkError('company_link_parent_exists')
  if (constraint === 'customer_company_links_pair_uq') return companyLinkError('company_link_duplicate')
  if (constraint === 'customer_company_link_types_name_uq') return companyLinkError('company_link_type_duplicate_name')
  return error
}

export type CompanyLinkViewItem = {
  id: string
  updatedAt: string
  role: CompanyLinkRole
  label: string
  linkType: {
    id: string
    name: string
    dependencyType: CustomerCompanyLinkDependencyType
    parentLabel: string | null
    childLabel: string | null
  }
  relatedCompany: { id: string; displayName: string; deletedAt: null }
}

export type CompanyLinksView = {
  items: CompanyLinkViewItem[]
  total: number
  page: number
  pageSize: number
  totalPages: number
}

export type CompanyLinksViewQuery = {
  page: number
  pageSize: number
  search?: string | null
  linkTypeId?: string | null
  sort: 'name-asc' | 'name-desc'
}

type RelatedCompanyRef = { id: string; displayName?: string | null; organizationId: string }

/**
 * Reads every active relationship of one company in keyset batches (the write-side cap
 * bounds the walk), decrypts the related company names and then searches, sorts and pages
 * the complete set in memory, because `display_name` is encrypted at rest. Relationships to
 * companies that `readCompanies` drops are left out before counting and paging, and the names
 * it hides or masks are the ones searched, sorted and returned.
 */
export async function loadCompanyLinksView(
  em: EntityManager,
  scope: CompanyLinkScope,
  companyId: string,
  query: CompanyLinksViewQuery,
  readCompanies?: (companies: RelatedCompanyRef[]) => Promise<RelatedCompanyRef[]>,
): Promise<CompanyLinksView> {
  const links: CustomerCompanyLink[] = []
  const relatedNames = new Map<string, string>()
  let lastId: string | null = null
  for (;;) {
    const batch: CustomerCompanyLink[] = await findWithDecryption(
      em,
      CustomerCompanyLink,
      {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        deletedAt: null,
        ...(query.linkTypeId ? { linkTypeId: query.linkTypeId } : {}),
        ...(lastId ? { id: { $gt: lastId } } : {}),
        $or: [{ sourceCompanyEntityId: companyId }, { targetCompanyEntityId: companyId }],
      },
      { orderBy: { id: 'asc' }, limit: COMPANY_LINK_READ_BATCH_SIZE },
      scope,
    )
    if (batch.length) {
      const relatedIds = batch.map((link) =>
        link.sourceCompanyEntityId === companyId ? link.targetCompanyEntityId : link.sourceCompanyEntityId,
      )
      const companies = await findWithDecryption(
        em,
        CustomerEntity,
        {
          id: { $in: Array.from(new Set(relatedIds)) },
          kind: 'company',
          deletedAt: null,
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
        },
        { fields: ['id', 'displayName', 'tenantId', 'organizationId'] },
        scope,
      )
      const related: RelatedCompanyRef[] = companies.map(({ id, displayName, organizationId }) => ({ id, displayName, organizationId }))
      const readable = readCompanies ? await readCompanies(related) : related
      for (const company of readable) relatedNames.set(company.id, company.displayName ?? '')
      links.push(...batch)
      lastId = batch[batch.length - 1].id
    }
    if (batch.length < COMPANY_LINK_READ_BATCH_SIZE) break
  }

  const typeIds = Array.from(new Set(links.map((link) => link.linkTypeId)))
  const types = typeIds.length
    ? await findWithDecryption(
        em,
        CustomerCompanyLinkType,
        { id: { $in: typeIds }, tenantId: scope.tenantId, organizationId: scope.organizationId },
        undefined,
        scope,
      )
    : []
  const typesById = new Map(types.map((type) => [type.id, type]))

  const items: CompanyLinkViewItem[] = []
  for (const link of links) {
    const type = typesById.get(link.linkTypeId)
    if (!type) continue
    const orientation = resolveCompanyLinkOrientation(link, companyId, type)
    const relatedName = relatedNames.get(orientation.relatedCompanyId)
    if (relatedName === undefined) continue
    items.push({
      id: link.id,
      updatedAt: link.updatedAt.toISOString(),
      role: orientation.role,
      label: orientation.label,
      linkType: {
        id: type.id,
        name: type.name,
        dependencyType: type.dependencyType,
        parentLabel: type.parentLabel ?? null,
        childLabel: type.childLabel ?? null,
      },
      relatedCompany: { id: orientation.relatedCompanyId, displayName: relatedName, deletedAt: null },
    })
  }

  const needle = query.search?.trim().toLowerCase() ?? ''
  const filtered = needle
    ? items.filter((item) => item.relatedCompany.displayName.toLowerCase().includes(needle))
    : items
  const direction = query.sort === 'name-desc' ? -1 : 1
  const compareText = (left: string, right: string) => left.localeCompare(right, undefined, { sensitivity: 'base' })
  filtered.sort((left, right) =>
    direction * compareText(left.relatedCompany.displayName, right.relatedCompany.displayName)
    || compareText(left.linkType.name, right.linkType.name)
    || left.id.localeCompare(right.id),
  )

  const total = filtered.length
  const totalPages = Math.max(1, Math.ceil(total / query.pageSize))
  const page = Math.min(Math.max(1, query.page), totalPages)
  const start = (page - 1) * query.pageSize
  return {
    items: filtered.slice(start, start + query.pageSize),
    total,
    page,
    pageSize: query.pageSize,
    totalPages,
  }
}

export const DEFAULT_COMPANY_LINK_TYPES: Array<{
  nameKey: string
  fallbackName: string
  dependencyType: CustomerCompanyLinkDependencyType
}> = [{ nameKey: 'customers.companyLinkTypes.defaults.partner', fallbackName: 'Partner', dependencyType: 'equal' }]

export async function seedDefaultCompanyLinkTypes(em: EntityManager, scope: CompanyLinkScope): Promise<number> {
  const existing = await em.count(CustomerCompanyLinkType, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  })
  if (existing > 0) return 0
  const { translate } = await resolveTranslations()
  let created = 0
  for (const seed of DEFAULT_COMPANY_LINK_TYPES) {
    const name = translate(seed.nameKey, seed.fallbackName)
    const normalizedName = normalizeCompanyLinkTypeName(name)
    em.persist(
      em.create(CustomerCompanyLinkType, {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        name,
        normalizedName,
        dependencyType: seed.dependencyType,
        parentLabel: null,
        childLabel: null,
      }),
    )
    created += 1
  }
  if (created > 0) await em.flush()
  return created
}
