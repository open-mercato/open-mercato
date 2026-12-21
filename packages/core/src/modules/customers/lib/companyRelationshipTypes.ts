import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { sql } from 'kysely'
import type { CacheStrategy } from '@open-mercato/cache'
import type { OrganizationHierarchyService } from '@open-mercato/shared/lib/auth/principal-service'
import { badRequest, forbidden } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { AdvancedFilterTree, FilterGroup, FilterRule } from '@open-mercato/shared/lib/query/advanced-filter-tree'
import {
  type CustomerCompanyProfile,
  CustomerCompanyRelationshipType,
  CustomerDictionaryEntry,
  CustomerDictionaryKindSetting,
  CustomerEntity,
} from '../data/entities'
import {
  COMPANY_RELATIONSHIP_TYPE_DEFAULTS,
  COMPANY_RELATIONSHIP_TYPE_FILTER_FIELD,
  COMPANY_RELATIONSHIP_TYPE_KIND,
  COMPANY_RELATIONSHIP_TYPE_MAX_DISTINCT,
  COMPANY_RELATIONSHIP_TYPE_MAX_LENGTH,
  compareCompanyRelationshipTokens,
  normalizeCompanyRelationshipToken,
} from './companyRelationshipTypeConstants'

export type CompanyRelationshipTypeRow = { id: string; value: string; createdAt: Date }
type Scope = { tenantId: string; organizationId: string }
type ListScope = { tenantId: string; organizationIds: string[] | null }
type AssignableEntry = { value: string; label: string; organizationId: string }

const logger = createLogger('customers')
const maxFilterCompanyIds = 20_000
const hydrationChunkSize = 1000

const compareTokens = compareCompanyRelationshipTokens

function compareRows(left: CompanyRelationshipTypeRow, right: CompanyRelationshipTypeRow): number {
  return compareTokens(left.value, right.value)
}

export async function resolveCompanyRelationshipTypeOrganizationChain(
  container: AwilixContainer,
  scope: Scope,
): Promise<string[]> {
  const hierarchy = container.resolve<OrganizationHierarchyService>('organizationHierarchyService')
  const ancestors = await hierarchy.resolveAncestorIds(scope)
  if (ancestors === null) {
    const { translate } = await resolveTranslations()
    throw forbidden(translate('customers.errors.organization_forbidden', 'Organization not accessible'))
  }
  return [...new Set([scope.organizationId, ...ancestors.slice().reverse()])]
}

export async function resolveAssignableCompanyRelationshipTypes(
  em: EntityManager,
  container: AwilixContainer,
  scope: Scope,
  tokens?: string[],
): Promise<Map<string, AssignableEntry>> {
  const chain = await resolveCompanyRelationshipTypeOrganizationChain(container, scope)
  const entries = await findWithDecryption(
    em,
    CustomerDictionaryEntry,
    {
      tenantId: scope.tenantId,
      organizationId: { $in: chain },
      kind: COMPANY_RELATIONSHIP_TYPE_KIND,
      ...(tokens ? { normalizedValue: { $in: tokens } } : {}),
    },
    { fields: ['value', 'label', 'organizationId'] },
    scope,
  )
  const priority = new Map(chain.map((id, index) => [id, index]))
  const assignable = new Map<string, AssignableEntry>()
  for (const { value, label, organizationId } of entries) {
    const token = normalizeCompanyRelationshipToken(value)
    const previous = assignable.get(token)
    const rank = priority.get(organizationId)
    if (rank !== undefined && (!previous || rank < priority.get(previous.organizationId)!)) {
      assignable.set(token, { value, label, organizationId })
    }
  }
  return assignable
}

export async function loadCompanyRelationshipTypeRows(
  em: EntityManager,
  { companyEntityId, tenantId, organizationId }: Scope & { companyEntityId: string },
): Promise<CompanyRelationshipTypeRow[]> {
  const rows = await findWithDecryption(
    em, CustomerCompanyRelationshipType, { company: companyEntityId, tenantId, organizationId },
    undefined, { tenantId, organizationId },
  )
  return rows.map(({ id, relationshipType, createdAt }) => ({ id, value: relationshipType, createdAt })).sort(compareRows)
}

export function canonicalizeCompanyRelationshipTypes(
  requested: string[],
  assignable: Map<string, AssignableEntry>,
  current: CompanyRelationshipTypeRow[],
): { tokens: string[]; unknown: string[] } {
  const assigned = new Set(current.map(({ value }) => value))
  const tokens: string[] = []
  const unknown: string[] = []
  for (const token of [...new Set(requested.map(normalizeCompanyRelationshipToken))].sort(compareTokens)) {
    if (assignable.has(token) || assigned.has(token)) tokens.push(token)
    else unknown.push(token)
  }
  return { tokens, unknown }
}

function stageRow(em: EntityManager, company: CustomerEntity, row: CompanyRelationshipTypeRow): void {
  em.persist(em.create(CustomerCompanyRelationshipType, {
    id: row.id,
    company,
    tenantId: company.tenantId,
    organizationId: company.organizationId,
    relationshipType: row.value,
    createdAt: row.createdAt,
  }))
}

export function stageCompanyRelationshipTypeReplacement(
  em: EntityManager,
  company: CustomerEntity,
  tokens: string[],
  current: CompanyRelationshipTypeRow[],
): { before: CompanyRelationshipTypeRow[]; after: CompanyRelationshipTypeRow[]; changed: boolean } {
  const requested = new Set(tokens)
  const before = [...current].sort(compareRows)
  const existing = new Map(before.map((row) => [row.value, row]))
  let changed = false
  for (const row of before) {
    if (requested.has(row.value)) continue
    em.remove(em.getReference(CustomerCompanyRelationshipType, row.id))
    changed = true
  }
  const after = [...requested].sort(compareTokens).map((value) => {
    const retained = existing.get(value)
    if (retained) return retained
    const row = { id: randomUUID(), value, createdAt: new Date() }
    stageRow(em, company, row)
    changed = true
    return row
  })
  return { before, after, changed }
}

export function stageCompanyRelationshipTypeRestore(
  em: EntityManager,
  company: CustomerEntity,
  target: CompanyRelationshipTypeRow[],
  current: CompanyRelationshipTypeRow[],
): { removed: number; inserted: number } {
  const targetIds = new Set(target.map(({ id }) => id))
  const currentIds = new Set(current.map(({ id }) => id))
  const obsolete = current.filter(({ id }) => !targetIds.has(id))
  const missing = target.filter(({ id }) => !currentIds.has(id))
  for (const row of obsolete) em.remove(em.getReference(CustomerCompanyRelationshipType, row.id))
  for (const row of missing) stageRow(em, company, row)
  return { removed: obsolete.length, inserted: missing.length }
}

export type CompanyListDetails = {
  id: string
  profile: CustomerCompanyProfile | null
  relationshipTypes: string[]
}

export async function loadCompanyListBatch(
  em: EntityManager,
  { companyIds, tenantId, organizationIds }: ListScope & { companyIds: string[] },
): Promise<CompanyListDetails[]> {
  if (!companyIds.length || organizationIds?.length === 0) return []
  const scope = { tenantId, ...(organizationIds === null ? {} : { organizationId: { $in: organizationIds } }) }
  const companies = await findWithDecryption(em, CustomerEntity, {
    ...scope, id: { $in: companyIds }, kind: 'company', deletedAt: null,
  }, {
    fields: [
      'id', 'tenantId', 'organizationId', 'companyProfile.*',
      'companyRelationshipTypes.organizationId', 'companyRelationshipTypes.relationshipType',
    ],
    populate: ['companyProfile', 'companyRelationshipTypes'],
    populateWhere: { companyProfile: scope, companyRelationshipTypes: scope },
    strategy: 'joined',
    disableIdentityMap: true,
  }, { tenantId })
  return companies.map(({ id, organizationId, companyProfile, companyRelationshipTypes }) => ({
    id,
    profile: companyProfile?.organizationId === organizationId ? companyProfile : null,
    relationshipTypes: companyRelationshipTypes.getItems()
      .filter((assignment) => assignment.organizationId === organizationId)
      .map((assignment) => assignment.relationshipType)
      .sort(compareTokens),
  }))
}

export async function loadRelationshipTypesByCompanyIds(
  em: EntityManager,
  { companyIds, tenantId, organizationIds }: ListScope & { companyIds: string[] },
): Promise<Map<string, string[]>> {
  const byCompany = new Map<string, string[]>()
  if (organizationIds?.length === 0) return byCompany
  const ids = [...new Set(companyIds)]
  for (let start = 0; start < ids.length; start += hydrationChunkSize) {
    const rows = await findWithDecryption(em, CustomerCompanyRelationshipType, {
      tenantId,
      ...(organizationIds === null ? {} : { organizationId: { $in: organizationIds } }),
      company: { $in: ids.slice(start, start + hydrationChunkSize) },
    }, { fields: ['company', 'relationshipType'] }, { tenantId })
    for (const { company, relationshipType } of rows) {
      const tokens = byCompany.get(company.id)
      if (tokens) tokens.push(relationshipType)
      else byCompany.set(company.id, [relationshipType])
    }
  }
  for (const tokens of byCompany.values()) tokens.sort(compareTokens)
  return byCompany
}

export async function seedCompanyRelationshipTypes(
  em: EntityManager,
  container: AwilixContainer,
  scope: Scope,
): Promise<'seeded' | 'adopted' | 'present'> {
  await em.execute('select pg_advisory_xact_lock(hashtextextended(?, 0))', [
    `customers:company-relationship-type-seed:${scope.tenantId.toLowerCase()}`,
  ])
  const chain = await resolveCompanyRelationshipTypeOrganizationChain(container, scope)
  const where = { tenantId: scope.tenantId, organizationId: { $in: chain }, kind: COMPANY_RELATIONSHIP_TYPE_KIND }
  const marker = await findOneWithDecryption(em, CustomerDictionaryKindSetting, where, { fields: ['id'] }, scope)
  if (marker) return 'present'

  const entries = await findWithDecryption(em, CustomerDictionaryEntry, where, { fields: ['organizationId'] }, scope)
  const owners = new Set(entries.map(({ organizationId }) => organizationId))
  const nearest = chain.find((id) => owners.has(id))
  const owner = nearest ?? chain[chain.length - 1] ?? scope.organizationId
  if (nearest === undefined) {
    const { ensureDictionaryEntry } = await import('../commands/shared')
    for (const entry of COMPANY_RELATIONSHIP_TYPE_DEFAULTS) {
      await ensureDictionaryEntry(em, { tenantId: scope.tenantId, organizationId: owner, kind: COMPANY_RELATIONSHIP_TYPE_KIND, ...entry })
    }
  }
  em.persist(em.create(CustomerDictionaryKindSetting, {
    tenantId: scope.tenantId,
    organizationId: owner,
    kind: COMPANY_RELATIONSHIP_TYPE_KIND,
    selectionMode: 'multi',
    visibleInTags: false,
  }))
  await em.flush()
  return nearest === undefined ? 'seeded' : 'adopted'
}

export async function prepareCompanyRelationshipTypeCacheInvalidation(
  container: AwilixContainer,
  scope: Scope,
): Promise<(() => Promise<void>) | null> {
  let cache: CacheStrategy | undefined
  try {
    cache = container.resolve<CacheStrategy | undefined>('cache', { allowUnregistered: true })
  } catch (err) {
    logger.warn('Dictionary cache unavailable; company type defaults stay cached until expiry', { err })
    try {
      getTelemetryRuntime()?.reportError(err, { module: 'customers', code: 'customers.company_relationship_type_seed_cache_unavailable' })
    } catch (reportErr) {
      logger.warn('Failed to report the unavailable dictionary cache', { err: reportErr })
    }
    return null
  }
  if (!cache) return null
  const resolvedCache = cache
  const organizationIds = await resolveCompanyRelationshipTypeOrganizationChain(container, scope)
  return async () => {
    const { invalidateDictionaryCache } = await import('../api/dictionaries/cache')
    await invalidateDictionaryCache(resolvedCache, { tenantId: scope.tenantId, mappedKind: COMPANY_RELATIONSHIP_TYPE_KIND, organizationIds })
  }
}

async function filterError(key: 'unsupportedOperator' | 'filterTooBroad' | 'invalid' | 'tooMany' | 'tooLong') {
  const { translate } = await resolveTranslations()
  return badRequest(translate(`customers.companies.relationshipTypes.errors.${key}`))
}

async function filterTokens(value: unknown): Promise<string[]> {
  if (!Array.isArray(value) || value.length === 0) throw await filterError('invalid')
  if (value.length > COMPANY_RELATIONSHIP_TYPE_MAX_DISTINCT) throw await filterError('tooMany')
  const tokens = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string') throw await filterError('invalid')
    const token = normalizeCompanyRelationshipToken(item)
    if (!token || token.includes('\u0000')) throw await filterError('invalid')
    if (token.length > COMPANY_RELATIONSHIP_TYPE_MAX_LENGTH) throw await filterError('tooLong')
    tokens.add(token)
  }
  return [...tokens]
}

type FilterBudget = { remaining: number }

async function rewriteRule(
  rule: FilterRule,
  { em, tenantId, organizationIds }: ListScope & { em: EntityManager },
  budget: FilterBudget,
): Promise<FilterRule> {
  if (rule.field !== COMPANY_RELATIONSHIP_TYPE_FILTER_FIELD) return rule
  const { operator } = rule
  if (operator !== 'has_any_of' && operator !== 'has_all_of' && operator !== 'has_none_of' && operator !== 'is_empty') {
    throw await filterError('unsupportedOperator')
  }
  const tokens = operator === 'is_empty' ? [] : await filterTokens(rule.value)
  const conditions = [sql`tenant_id = ${tenantId}`]
  if (organizationIds !== null) conditions.push(sql`organization_id = any(${organizationIds}::uuid[])`)
  if (tokens.length) conditions.push(sql`relationship_type = any(${tokens}::text[])`)
  const matchCompanies = operator === 'has_all_of'
    ? sql`group by company_entity_id having count(distinct relationship_type) = ${tokens.length}`
    : sql`group by company_entity_id`
  const { rows } = await sql<{ company_entity_id: string }>`
    select company_entity_id from customer_company_relationship_types as assignment
    where ${sql.join(conditions, sql` and `)}
      and exists (
        select 1 from customer_entities as company
        where company.id = assignment.company_entity_id
          and company.tenant_id = assignment.tenant_id
          and company.organization_id = assignment.organization_id
          and company.kind = 'company' and company.deleted_at is null
      )
    ${matchCompanies}
    limit ${budget.remaining + 1}
  `.execute(em.getKysely())
  if (rows.length > budget.remaining) throw await filterError('filterTooBroad')
  budget.remaining -= rows.length
  const excluded = operator === 'has_none_of' || operator === 'is_empty'
  if (rows.length === 0) {
    return { ...rule, field: 'id', operator: excluded ? 'is_not_empty' : 'is_empty', value: null }
  }
  return { ...rule, field: 'id', operator: excluded ? 'is_none_of' : 'is_any_of', value: rows.map((row) => row.company_entity_id) }
}

export function hasCompanyRelationshipTypeFilterRule(tree: AdvancedFilterTree): boolean {
  const visit = (group: FilterGroup): boolean => group.children.some((child) =>
    child.type === 'group' ? visit(child) : child.field === COMPANY_RELATIONSHIP_TYPE_FILTER_FIELD,
  )
  return visit(tree.root)
}

export async function rewriteCompanyRelationshipTypeFilterRules(
  tree: AdvancedFilterTree,
  scope: ListScope & { em: EntityManager },
): Promise<AdvancedFilterTree> {
  const budget: FilterBudget = { remaining: maxFilterCompanyIds }
  async function rewriteGroup(group: FilterGroup): Promise<FilterGroup> {
    const children: FilterGroup['children'] = []
    for (const child of group.children) {
      children.push(child.type === 'group' ? await rewriteGroup(child) : await rewriteRule(child, scope, budget))
    }
    return children.every((child, index) => child === group.children[index]) ? group : { ...group, children }
  }
  const root = await rewriteGroup(tree.root)
  return root === tree.root ? tree : { ...tree, root }
}
