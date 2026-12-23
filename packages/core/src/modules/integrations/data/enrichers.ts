/**
 * External ID Mapping Enricher
 *
 * Enriches any entity's API response with external integration ID mappings.
 * Adds `_integrations` namespace containing all external IDs for the record.
 *
 * Uses batch queries via `enrichMany` to prevent N+1.
 */

import type { ResponseEnricher, EnricherContext } from '@open-mercato/shared/lib/crud/response-enricher'
import type { EntityManager } from '@mikro-orm/postgresql'
import { runWithCacheTenant } from '@open-mercato/cache'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { ExternalIdEnrichment } from '@open-mercato/shared/modules/integrations/types'
import { getIntegration } from '@open-mercato/shared/modules/integrations/types'
import { SyncExternalIdMapping } from './entities'

const logger = createLogger('integrations').child({ component: 'external-id-mapping-enricher' })
const EXTERNAL_ID_EXISTENCE_CACHE_TTL_MS = 30_000

type EntityRecord = Record<string, unknown> & { id: string }
type EnricherScope = EnricherContext & { targetEntity?: string; em: EntityManager }
type Scope = { organizationId: string; tenantId: string }
type CacheLike = {
  get: (key: string) => Promise<unknown>
  set: (key: string, value: unknown, options?: { ttl?: number; tags?: string[] }) => Promise<unknown>
}

function hasMappingScope(context: EnricherScope): context is EnricherScope & { targetEntity: string } {
  return Boolean(context.targetEntity && context.organizationId && context.tenantId)
}

function resolveCache(context: EnricherContext): CacheLike | null {
  const container = context.container as { resolve?: (name: string) => unknown } | undefined
  if (!container?.resolve) return null
  try {
    const candidate = container.resolve('cache') as CacheLike
    if (candidate && typeof candidate.get === 'function' && typeof candidate.set === 'function') {
      return candidate
    }
  } catch {
    // Cache service is optional; fail open when unregistered.
    return null
  }
  return null
}

function parseExistsFlag(raw: boolean | string | number | null | undefined): boolean {
  if (typeof raw === 'boolean') return raw
  if (typeof raw === 'number') return raw !== 0
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase()
    if (normalized === 'false' || normalized === 'f' || normalized === '0') return false
    if (normalized === 'true' || normalized === 't' || normalized === '1') return true
  }
  return true
}

async function hasAnyExternalIdMappings(
  em: EntityManager,
  scope: Scope,
): Promise<boolean> {
  if (!scope.organizationId || !scope.tenantId) return true
  if (typeof em?.getConnection !== 'function') return true
  const rows = await em.getConnection().execute<
    Array<{ has_data: boolean | string | number | null }>
  >(
    `select exists (
       select 1 from sync_external_id_mappings
       where organization_id = ? and tenant_id = ? and deleted_at is null
       limit 1
     ) as has_data`,
    [scope.organizationId, scope.tenantId],
  )
  return parseExistsFlag(rows[0]?.has_data)
}

function buildExternalIdExistenceCacheKey(scope: Scope): string {
  return `integrations:external-id-mapping:has-data:${scope.tenantId}:${scope.organizationId}`
}

async function hasCachedExternalIdMappings(
  context: EnricherScope,
  scope: Scope,
): Promise<boolean> {
  if (!scope.tenantId || !scope.organizationId) return true
  const cache = resolveCache(context)
  if (!cache) return true

  const cacheKey = buildExternalIdExistenceCacheKey(scope)
  return runWithCacheTenant(scope.tenantId, async () => {
    try {
      const cached = await cache.get(cacheKey)
      if (typeof cached === 'boolean') return cached
    } catch (err) {
      logger.warn('Failed to read external ID mapping existence cache; failing open', {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        err,
      })
      reportTelemetryError(err, {
        module: 'integrations',
        code: 'integrations.external_id_existence_cache_failed',
        attributes: { operation: 'get' },
      })
      return true
    }

    let hasData: boolean
    try {
      hasData = await hasAnyExternalIdMappings(context.em, scope)
    } catch (err) {
      logger.warn('Failed to query external ID mapping existence; failing open', {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        err,
      })
      reportTelemetryError(err, {
        module: 'integrations',
        code: 'integrations.external_id_existence_query_failed',
      })
      return true
    }

    try {
      await cache.set(cacheKey, hasData, {
        ttl: EXTERNAL_ID_EXISTENCE_CACHE_TTL_MS,
        tags: [
          `tenant:${scope.tenantId}`,
          `organization:${scope.organizationId}`,
        ],
      })
    } catch (err) {
      logger.warn('Failed to write external ID mapping existence cache', {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        err,
      })
      reportTelemetryError(err, {
        module: 'integrations',
        code: 'integrations.external_id_existence_cache_failed',
        attributes: { operation: 'set' },
      })
    }
    return hasData
  })
}

function buildIntegrationData(
  mappings: SyncExternalIdMapping[],
): ExternalIdEnrichment['_integrations'] {
  const data: ExternalIdEnrichment['_integrations'] = {}

  for (const mapping of mappings) {
    const definition = getIntegration(mapping.integrationId)
    data[mapping.integrationId] = {
      externalId: mapping.externalId,
      externalUrl: definition?.buildExternalUrl?.(mapping.externalId),
      lastSyncedAt: mapping.lastSyncedAt?.toISOString(),
      syncStatus: mapping.syncStatus,
    }
  }

  return data
}

const externalIdMappingEnricher: ResponseEnricher<EntityRecord, ExternalIdEnrichment> = {
  id: 'integrations.external-id-mapping',
  targetEntity: '*',
  features: ['integrations.view'],
  priority: 10,
  timeout: 500,
  critical: false,
  fallback: {},

  async enrichOne(record, context: EnricherScope) {
    if (!hasMappingScope(context)) return { ...record, _integrations: {} }
    const scope = { organizationId: context.organizationId, tenantId: context.tenantId }
    if (!(await hasCachedExternalIdMappings(context, scope))) return { ...record, _integrations: {} }
    // Isolate mapping decryption read from the caller's request EM identity map.
    const em = context.em.fork()
    const targetEntity = context.targetEntity

    const mappings = await findWithDecryption(
      em,
      SyncExternalIdMapping,
      {
        internalEntityType: targetEntity,
        internalEntityId: record.id,
        organizationId: context.organizationId,
        tenantId: context.tenantId,
        deletedAt: null,
      },
      undefined,
      scope,
    )

    if (mappings.length === 0) return { ...record, _integrations: {} }

    return {
      ...record,
      _integrations: buildIntegrationData(mappings),
    }
  },

  async enrichMany(records, context: EnricherScope) {
    if (!hasMappingScope(context) || records.length === 0) return records.map((r) => ({ ...r, _integrations: {} }))
    const scope = { organizationId: context.organizationId, tenantId: context.tenantId }
    if (!(await hasCachedExternalIdMappings(context, scope))) {
      return records.map((r) => ({ ...r, _integrations: {} }))
    }
    // Isolate mapping decryption read from the caller's request EM identity map.
    const em = context.em.fork()
    const targetEntity = context.targetEntity

    const recordIds = records.map((r) => r.id)
    const allMappings = await findWithDecryption(
      em,
      SyncExternalIdMapping,
      {
        internalEntityType: targetEntity,
        internalEntityId: { $in: recordIds },
        organizationId: context.organizationId,
        tenantId: context.tenantId,
        deletedAt: null,
      },
      undefined,
      scope,
    )

    if (allMappings.length === 0) return records.map((r) => ({ ...r, _integrations: {} }))

    const mappingsByRecord = new Map<string, SyncExternalIdMapping[]>()
    for (const mapping of allMappings) {
      const list = mappingsByRecord.get(mapping.internalEntityId) ?? []
      list.push(mapping)
      mappingsByRecord.set(mapping.internalEntityId, list)
    }

    return records.map((record) => {
      const mappings = mappingsByRecord.get(record.id)
      if (!mappings || mappings.length === 0) return { ...record, _integrations: {} }

      return {
        ...record,
        _integrations: buildIntegrationData(mappings),
      }
    })
  },
}

export const enrichers: ResponseEnricher[] = [externalIdMappingEnricher]
