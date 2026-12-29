import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CacheStrategy } from '@open-mercato/cache'
import { CustomFieldDef } from '@open-mercato/core/modules/entities/data/entities'
import { invalidateDefinitionsCache } from '@open-mercato/core/modules/entities/api/definitions.cache'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { encryptCustomFieldValue, resolveTenantEncryptionService } from '@open-mercato/shared/lib/encryption/customFieldValues'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { RELATIONSHIP_HEALTH_LEGACY_CF_KEY } from './relationshipHealthConstants'
import {
  readLegacyRelationshipHealthValues,
  replaceLegacyRelationshipHealthValues,
  type LegacyRelationshipHealthReplacement,
  type LegacyRelationshipHealthValue,
} from './relationshipHealthLegacyValues'

const logger = createLogger('customers').child({ component: 'relationship-health-legacy-encryption' })

export const RELATIONSHIP_HEALTH_LEGACY_ENTITY_IDS = ['customers:customer_company_profile', 'customers:customer_entity']
export const RELATIONSHIP_HEALTH_LEGACY_BATCH_SIZE = 500
export const RELATIONSHIP_HEALTH_LEGACY_UPSERT_LIMIT = 500
export const RELATIONSHIP_HEALTH_LEGACY_RECONCILE_ATTEMPTS = 3

export type LegacyRelationshipHealthRecord = { entityType: string; recordId: string; organizationId: string | null }
export type LegacyRelationshipHealthScope = { entityType: string; organizationId: string | null }

export type LegacyRelationshipHealthEncryption = {
  tenantId: string
  definitionScopes: Array<{ organizationId: string | null; entityId: string }>
  records: LegacyRelationshipHealthRecord[]
  reindexScopes: LegacyRelationshipHealthScope[]
}

type EventBusLike = {
  emitEvent: (event: string, payload: Record<string, unknown>, options?: Record<string, unknown>) => Promise<unknown>
}

type RefreshDependencies = { cache?: CacheStrategy | null; eventBus?: EventBusLike | null; em?: EntityManager | null }

type RefreshTargets = { records: LegacyRelationshipHealthRecord[]; seen: Set<string>; scopes: Map<string, LegacyRelationshipHealthScope> | null }

type Sealer = {
  tenantId: string
  covered: Set<string>
  service: ReturnType<typeof resolveTenantEncryptionService>
  keyCache: Map<string | null, string | null>
}

function coverageKey(entityId: string, organizationId: string | null) {
  return `${entityId}|${organizationId ?? ''}`
}

function switchToScopes(targets: RefreshTargets): Map<string, LegacyRelationshipHealthScope> {
  const scopes = targets.scopes ?? new Map<string, LegacyRelationshipHealthScope>()
  for (const { entityType, organizationId } of targets.records) scopes.set(coverageKey(entityType, organizationId), { entityType, organizationId })
  targets.records = []
  targets.seen.clear()
  targets.scopes = scopes
  return scopes
}

function addRefreshScope(targets: RefreshTargets, { entityType, organizationId }: LegacyRelationshipHealthScope) {
  const scopes = targets.scopes ?? switchToScopes(targets)
  scopes.set(coverageKey(entityType, organizationId), { entityType, organizationId })
}

function addRefreshRecord(targets: RefreshTargets, record: LegacyRelationshipHealthRecord) {
  if (targets.scopes) return addRefreshScope(targets, record)
  const recordKey = `${record.entityType}|${record.recordId}`
  if (targets.seen.has(recordKey)) return
  targets.seen.add(recordKey)
  targets.records.push(record)
  if (targets.records.length > RELATIONSHIP_HEALTH_LEGACY_UPSERT_LIMIT) switchToScopes(targets)
}

function mergeRefreshTargets(targets: RefreshTargets, source: Pick<LegacyRelationshipHealthEncryption, 'records' | 'reindexScopes'>) {
  for (const scope of source.reindexScopes) addRefreshScope(targets, scope)
  for (const record of source.records) addRefreshRecord(targets, record)
}

function createRefreshTargets(seed?: Pick<LegacyRelationshipHealthEncryption, 'records' | 'reindexScopes'>): RefreshTargets {
  const targets: RefreshTargets = { records: [], seen: new Set<string>(), scopes: null }
  if (seed) mergeRefreshTargets(targets, seed)
  return targets
}

function readRefreshTargets(targets: RefreshTargets): Pick<LegacyRelationshipHealthEncryption, 'records' | 'reindexScopes'> {
  return { records: targets.records, reindexScopes: targets.scopes ? [...targets.scopes.values()] : [] }
}

function storedPlaintext(value: LegacyRelationshipHealthValue): string | number | boolean | null {
  if (value.valueText !== null) return isEncryptedPayloadShape(value.valueText) ? null : value.valueText
  return value.valueMultiline ?? value.valueInt ?? value.valueFloat ?? value.valueBool
}

async function sealValues(sealer: Sealer, values: LegacyRelationshipHealthValue[]): Promise<LegacyRelationshipHealthReplacement[]> {
  const replacements: LegacyRelationshipHealthReplacement[] = []
  for (const value of values) {
    const isCovered = sealer.covered.has(coverageKey(value.entityId, value.organizationId))
      || sealer.covered.has(coverageKey(value.entityId, null))
    const plaintext = isCovered ? storedPlaintext(value) : null
    if (plaintext === null) continue
    const sealed = await encryptCustomFieldValue(plaintext, sealer.tenantId, sealer.service, sealer.keyCache, {
      entityId: value.entityId,
      fieldKey: RELATIONSHIP_HEALTH_LEGACY_CF_KEY,
    })
    if (typeof sealed !== 'string' || sealed === plaintext) continue
    replacements.push({ value, sealed })
  }
  return replacements
}

async function sealPage(em: EntityManager, sealer: Sealer, page: LegacyRelationshipHealthValue[], targets: RefreshTargets) {
  let pending = page
  for (let attempt = 0; attempt < RELATIONSHIP_HEALTH_LEGACY_RECONCILE_ATTEMPTS; attempt += 1) {
    const replacements = await sealValues(sealer, pending)
    if (!replacements.length) return
    const replaced = await replaceLegacyRelationshipHealthValues(em, sealer.tenantId, replacements)
    const missed: string[] = []
    for (const { value } of replacements) {
      if (!replaced.has(value.id)) {
        missed.push(value.id)
        continue
      }
      addRefreshRecord(targets, { entityType: value.entityId, recordId: value.recordId, organizationId: value.organizationId })
    }
    if (!missed.length) return
    pending = await readLegacyRelationshipHealthValues(em, {
      tenantId: sealer.tenantId,
      entityIds: RELATIONSHIP_HEALTH_LEGACY_ENTITY_IDS,
      ids: missed,
      limit: missed.length,
    })
  }
  logger.warn('Legacy relationship health values kept changing during encryption; the post-commit pass seals them', {
    tenantId: sealer.tenantId,
    count: pending.length,
  })
}

export async function encryptLegacyRelationshipHealth(
  em: EntityManager,
  tenantId: string,
): Promise<LegacyRelationshipHealthEncryption> {
  if (!em.isInTransaction()) throw new Error('[internal] Legacy relationship health encryption requires a transaction')
  const definitions = await em.find(CustomFieldDef, {
    tenantId,
    key: RELATIONSHIP_HEALTH_LEGACY_CF_KEY,
    entityId: { $in: RELATIONSHIP_HEALTH_LEGACY_ENTITY_IDS },
    deletedAt: null,
  }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
  const now = new Date()
  const definitionScopes: LegacyRelationshipHealthEncryption['definitionScopes'] = []
  const covered = new Set<string>()
  for (const definition of definitions) {
    const config = definition.configJson && typeof definition.configJson === 'object' ? definition.configJson : {}
    if (config.encrypted !== true) {
      definition.configJson = { ...config, encrypted: true }
      definition.updatedAt = now
      definitionScopes.push({ organizationId: definition.organizationId ?? null, entityId: definition.entityId })
    }
    if (definition.isActive) covered.add(coverageKey(definition.entityId, definition.organizationId ?? null))
  }
  if (definitionScopes.length) await em.flush()

  const targets = createRefreshTargets()
  if (!isTenantDataEncryptionEnabled() || covered.size === 0) return { tenantId, definitionScopes, ...readRefreshTargets(targets) }

  const sealer: Sealer = { tenantId, covered, service: resolveTenantEncryptionService(em), keyCache: new Map() }
  let afterId: string | null = null
  while (true) {
    const page = await readLegacyRelationshipHealthValues(em, {
      tenantId,
      entityIds: RELATIONSHIP_HEALTH_LEGACY_ENTITY_IDS,
      afterId,
      limit: RELATIONSHIP_HEALTH_LEGACY_BATCH_SIZE,
    })
    if (!page.length) break
    await sealPage(em, sealer, page, targets)
    afterId = page[page.length - 1].id
    if (page.length < RELATIONSHIP_HEALTH_LEGACY_BATCH_SIZE) break
  }
  return { tenantId, definitionScopes, ...readRefreshTargets(targets) }
}

export function prepareLegacyRelationshipHealthRefresh(
  result: LegacyRelationshipHealthEncryption,
  { cache, eventBus, em }: RefreshDependencies,
) {
  return async () => {
    const { tenantId } = result
    const failures: unknown[] = []
    const attempt = async (step: () => Promise<unknown>) => {
      try {
        await step()
      } catch (err) {
        failures.push(err)
      }
    }
    for (const scope of result.definitionScopes) {
      await attempt(() => invalidateDefinitionsCache(cache ?? undefined, { tenantId, organizationId: scope.organizationId, entityIds: [scope.entityId] }))
    }
    const targets = createRefreshTargets(result)
    if (em) {
      await attempt(async () => {
        const stragglers = await em.fork().transactional((tx) => encryptLegacyRelationshipHealth(tx, tenantId))
        mergeRefreshTargets(targets, stragglers)
      })
    }
    if (eventBus) {
      const { records, reindexScopes } = readRefreshTargets(targets)
      const reindex = new Map<string, LegacyRelationshipHealthScope>()
      for (const scope of reindexScopes) reindex.set(coverageKey(scope.entityType, scope.organizationId), scope)
      for (const record of records) {
        try {
          await eventBus.emitEvent('query_index.upsert_one', {
            entityType: record.entityType,
            recordId: record.recordId,
            tenantId,
            organizationId: record.organizationId,
            crudAction: 'updated',
          }, { tenantId, organizationId: record.organizationId, rethrowHandlerErrors: true })
        } catch (err) {
          logger.warn('Query index refresh failed after legacy relationship health encryption; queueing a reindex', {
            tenantId,
            entityType: record.entityType,
            organizationId: record.organizationId,
            err,
          })
          reportTelemetryError(err, {
            module: 'customers',
            code: 'customers.relationship_health_index_refresh_failed',
            attributes: { entityType: record.entityType },
          })
          reindex.set(coverageKey(record.entityType, record.organizationId), { entityType: record.entityType, organizationId: record.organizationId })
        }
      }
      for (const { entityType, organizationId } of reindex.values()) {
        await attempt(() => eventBus.emitEvent('query_index.reindex', { entityType, tenantId, organizationId }, {
          persistent: true, deliverInline: false, tenantId, organizationId,
        }))
      }
    }
    if (!failures.length) return
    reportTelemetryError(failures[0], {
      module: 'customers',
      code: 'customers.relationship_health_encryption_refresh_failed',
      attributes: { failures: failures.length },
    })
    throw new AggregateError(failures, `[internal] ${failures.length} refresh step(s) failed after legacy relationship health encryption`)
  }
}
