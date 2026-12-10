import type { EntityManager } from '@mikro-orm/postgresql'
import type { CacheStrategy } from '@open-mercato/cache'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { invalidateDictionaryCache } from '../api/dictionaries/cache'
import { CustomerDictionaryEntry, CustomerDictionaryKindSetting } from '../data/entities'
import { DEAL_TYPE_DEFAULTS, DEAL_TYPE_KIND } from './dealTypeConstants'

type Scope = { tenantId: string; organizationId: string }
type SeedResult = { outcome: 'seeded' | 'adopted' | 'present' | 'skipped'; organizationIds: string[] }

export async function resolveDealTypeOrganizationChain(em: EntityManager, scope: Scope): Promise<string[] | null> {
  const organization = await findOneWithDecryption(
    em, Organization, { id: scope.organizationId, tenant: scope.tenantId, deletedAt: null },
    { fields: ['ancestorIds'] }, scope,
  )
  return organization ? [scope.organizationId, ...organization.ancestorIds.slice().reverse()] : null
}

export async function seedDealTypes(em: EntityManager, scope: Scope): Promise<SeedResult> {
  if (!em.isInTransaction()) throw new Error('[internal] Deal type seeding requires a transaction')
  await em.execute('select pg_advisory_xact_lock(hashtextextended(?, 0))', [
    `customers:deal-type-seed:${scope.tenantId.toLowerCase()}:${scope.organizationId.toLowerCase()}`,
  ])
  const organizationIds = await resolveDealTypeOrganizationChain(em, scope)
  if (!organizationIds) throw new Error('[internal] Cannot resolve organization for deal type seeding')
  if (organizationIds.length > 1) return { outcome: 'skipped', organizationIds }

  const where = { ...scope, kind: DEAL_TYPE_KIND }
  const marker = await findOneWithDecryption(em, CustomerDictionaryKindSetting, where, { fields: ['id'] }, scope)
  if (marker) return { outcome: 'present', organizationIds }

  const existingEntry = await findOneWithDecryption(em, CustomerDictionaryEntry, where, { fields: ['id'] }, scope)
  const now = new Date()
  if (!existingEntry) {
    for (const entry of DEAL_TYPE_DEFAULTS) {
      await em.upsert(CustomerDictionaryEntry, {
        ...where, ...entry, normalizedValue: entry.value.trim().toLowerCase(), createdAt: now, updatedAt: now,
      }, { onConflictFields: ['organizationId', 'tenantId', 'kind', 'normalizedValue'], onConflictAction: 'ignore' })
    }
  }
  await em.upsert(CustomerDictionaryKindSetting, {
    ...where, selectionMode: 'single', visibleInTags: false, createdAt: now, updatedAt: now,
  }, { onConflictFields: ['organizationId', 'tenantId', 'kind'], onConflictAction: 'ignore' })
  return { outcome: existingEntry ? 'adopted' : 'seeded', organizationIds }
}

export function prepareDealTypeCacheInvalidation({ cache, tenantId, organizationId }: Scope & { cache?: CacheStrategy }) {
  return () => invalidateDictionaryCache(cache, { tenantId, mappedKind: DEAL_TYPE_KIND, organizationIds: [organizationId] })
}
