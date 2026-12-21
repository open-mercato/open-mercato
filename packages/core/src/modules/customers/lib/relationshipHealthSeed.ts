import type { EntityManager } from '@mikro-orm/postgresql'
import type { CacheStrategy } from '@open-mercato/cache'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { invalidateDictionaryCache } from '../api/dictionaries/cache'
import { CustomerDictionaryEntry, CustomerDictionaryKindSetting } from '../data/entities'
import { resolveDealTypeOrganizationChain } from './dealTypes'
import { RELATIONSHIP_HEALTH_DEFAULTS, RELATIONSHIP_HEALTH_KIND } from './relationshipHealthConstants'

type Scope = { tenantId: string; organizationId: string }
type SeedResult = { outcome: 'seeded' | 'adopted' | 'present' | 'skipped'; organizationIds: string[] }

export async function seedRelationshipHealth(em: EntityManager, scope: Scope): Promise<SeedResult> {
  if (!em.isInTransaction()) throw new Error('[internal] Relationship health seeding requires a transaction')
  await em.execute('select pg_advisory_xact_lock(hashtextextended(?, 0))', [
    `customers:relationship-health-seed:${scope.tenantId.toLowerCase()}:${scope.organizationId.toLowerCase()}`,
  ])
  const organizationIds = await resolveDealTypeOrganizationChain(em, scope)
  if (!organizationIds) throw new Error('[internal] Cannot resolve organization for relationship health seeding')
  if (organizationIds.length > 1) return { outcome: 'skipped', organizationIds }

  const where = { ...scope, kind: RELATIONSHIP_HEALTH_KIND }
  const marker = await findOneWithDecryption(em, CustomerDictionaryKindSetting, where, { fields: ['id'] }, scope)
  if (marker) return { outcome: 'present', organizationIds }

  const existingEntry = await findOneWithDecryption(em, CustomerDictionaryEntry, where, { fields: ['id'] }, scope)
  const now = new Date()
  if (!existingEntry) {
    for (const entry of RELATIONSHIP_HEALTH_DEFAULTS) {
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

export function prepareRelationshipHealthCacheInvalidation({ cache, tenantId, organizationId }: Scope & { cache?: CacheStrategy }) {
  return () => invalidateDictionaryCache(cache, { tenantId, mappedKind: RELATIONSHIP_HEALTH_KIND, organizationIds: [organizationId] })
}
