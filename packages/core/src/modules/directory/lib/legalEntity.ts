import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { EntityManager } from '@mikro-orm/postgresql'
import { runWithCacheTenant, type CacheStrategy } from '@open-mercato/cache'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { z } from 'zod'

export const LEGAL_ENTITY_CONFIG_MODULE = 'directory'
export const LEGAL_ENTITY_CONFIG_KEY = 'legal_entity'

const LEGAL_ENTITY_CACHE_TTL_MS = 60_000
const logger = createLogger('directory').child({ component: 'legal-entity' })

const optionalTrimmedString = (max: number) =>
  z.preprocess(
    (value) => {
      if (value === null || value === undefined) return undefined
      if (typeof value !== 'string') return value
      const trimmed = value.trim()
      return trimmed.length > 0 ? trimmed : undefined
    },
    z.string().max(max).optional(),
  )

const optionalEmailString = z.preprocess(
  (value) => {
    if (value === null || value === undefined) return undefined
    if (typeof value !== 'string') return value
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : undefined
  },
  z.string().email().max(200).optional(),
)

export const legalEntityIdentitySchema = z.object({
  name: z.string().trim().min(1).max(200),
  email: optionalEmailString,
  address: optionalTrimmedString(500),
  registration: optionalTrimmedString(1000),
})

export type LegalEntityIdentity = {
  name: string
  email?: string
  address?: string
  registration?: string
}

export type LegalEntitySource = 'tenant' | 'instance' | 'none'

export type LegalEntityScope = {
  tenantId?: string | null
}

export type LegalEntityResolveResult = {
  identity: LegalEntityIdentity | null
  source: LegalEntitySource
  updatedAt: string | null
}

export type LegalEntityService = {
  resolve(options?: { scope?: LegalEntityScope }): Promise<LegalEntityResolveResult>
  save(options: { scope?: LegalEntityScope; identity: LegalEntityIdentity }): Promise<LegalEntityResolveResult>
  invalidate(scope?: LegalEntityScope): Promise<void>
}

type ModuleConfigRow = {
  moduleId: string
  name: string
  valueJson: unknown
  tenantId?: string | null
  organizationId?: string | null
  createdAt?: Date | string | null
  updatedAt?: Date | string | null
}

type ModuleConfigRepoLike = {
  findOne(
    where: { moduleId: string; name: string; tenantId: string | null },
    options?: { refresh?: boolean },
  ): Promise<ModuleConfigRow | null>
  create(data: ModuleConfigRow): ModuleConfigRow
}

function getModuleConfigRepo(em: EntityManager): ModuleConfigRepoLike {
  return (em.getRepository as unknown as (entity: string) => ModuleConfigRepoLike)('ModuleConfig')
}

type ModuleConfigServiceLike = {
  setValue?: (
    moduleId: string,
    name: string,
    value: unknown,
    scope?: { tenantId?: string | null; organizationId?: string | null },
  ) => Promise<{ updatedAt?: string | null } | null>
  invalidate?: (
    moduleId: string,
    name?: string,
    scope?: { tenantId?: string | null; organizationId?: string | null },
  ) => Promise<void>
}

type CachePayload = {
  found: boolean
  result?: LegalEntityResolveResult
}

export function legalEntityCacheKey(tenantId: string | null): string {
  return `directory:legal-entity:${tenantId ?? 'instance'}`
}

function legalEntityCacheTag(tenantId: string | null): string {
  return tenantId ? `tenant:${tenantId}` : 'instance:legal-entity'
}

export function normalizeLegalEntityIdentity(input: unknown): LegalEntityIdentity {
  const parsed = legalEntityIdentitySchema.parse(input)
  const normalized: LegalEntityIdentity = { name: parsed.name }
  if (parsed.email) normalized.email = parsed.email
  if (parsed.address) normalized.address = parsed.address
  if (parsed.registration) normalized.registration = parsed.registration
  return normalized
}

export function areLegalEntityIdentitiesEqual(
  left: LegalEntityIdentity | null | undefined,
  right: LegalEntityIdentity | null | undefined,
): boolean {
  if (!left && !right) return true
  if (!left || !right) return false
  return (
    left.name === right.name
    && (left.email ?? '') === (right.email ?? '')
    && (left.address ?? '') === (right.address ?? '')
    && (left.registration ?? '') === (right.registration ?? '')
  )
}

function toIsoOrNull(value: Date | string | null | undefined): string | null {
  if (!value) return null
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : null
  }
  const parsed = new Date(String(value))
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null
}

function resolveOptional<T>(container: AppContainer, key: string): T | null {
  try {
    if (typeof container.hasRegistration === 'function' && !container.hasRegistration(key)) {
      return null
    }
    return container.resolve<T>(key)
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, { code: 'directory.legal_entity.dependency_resolution_failed' })
    return null
  }
}

async function readCache(
  cache: CacheStrategy | null,
  tenantId: string | null,
): Promise<CachePayload | null> {
  if (!cache) return null
  try {
    const cached = await runWithCacheTenant(tenantId, () => cache.get(legalEntityCacheKey(tenantId)))
    if (cached && typeof cached === 'object' && 'found' in cached) {
      return cached as CachePayload
    }
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, { code: 'directory.legal_entity.cache_read_failed' })
  }
  return null
}

async function writeCache(
  cache: CacheStrategy | null,
  tenantId: string | null,
  payload: CachePayload,
): Promise<void> {
  if (!cache) return
  try {
    await runWithCacheTenant(tenantId, () =>
      cache.set(legalEntityCacheKey(tenantId), payload, {
        ttl: LEGAL_ENTITY_CACHE_TTL_MS,
        tags: [legalEntityCacheTag(tenantId)],
      }),
    )
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, { code: 'directory.legal_entity.cache_write_failed' })
  }
}

async function deleteOwnCache(
  cache: CacheStrategy | null,
  tenantId: string | null,
): Promise<void> {
  if (!cache) return
  try {
    await runWithCacheTenant(tenantId, () => cache.delete(legalEntityCacheKey(tenantId)))
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, { code: 'directory.legal_entity.cache_delete_failed' })
  }
}

export function createLegalEntityService(container: AppContainer): LegalEntityService {
  const resolve: LegalEntityService['resolve'] = async (options) => {
    const tenantId = options?.scope?.tenantId ?? null
    const cache = resolveOptional<CacheStrategy>(container, 'cache')

    const cached = await readCache(cache, tenantId)
    if (cached) {
      if (!cached.found || !cached.result) {
        return { identity: null, source: 'none', updatedAt: null }
      }
      return cached.result
    }

    const em = resolveOptional<EntityManager>(container, 'em')
    if (!em) {
      return { identity: null, source: 'none', updatedAt: null }
    }

    try {
      const repo = getModuleConfigRepo(em)
      // Deliberately query the exact scope row without falling back to instance scope:
      // an unconfigured tenant MUST never inherit the operator's instance identity.
      const row = await repo.findOne(
        {
          moduleId: LEGAL_ENTITY_CONFIG_MODULE,
          name: LEGAL_ENTITY_CONFIG_KEY,
          tenantId,
        },
        { refresh: true },
      )
      if (!row || row.valueJson == null) {
        await writeCache(cache, tenantId, { found: false })
        return { identity: null, source: 'none', updatedAt: null }
      }
      const parsed = legalEntityIdentitySchema.safeParse(row.valueJson)
      if (!parsed.success) {
        logger.warn('Stored directory.legal_entity value failed schema validation; ignoring', {
          tenantId,
        })
        await writeCache(cache, tenantId, { found: false })
        return { identity: null, source: 'none', updatedAt: null }
      }
      const identity = normalizeLegalEntityIdentity(parsed.data)
      const result: LegalEntityResolveResult = {
        identity,
        source: tenantId ? 'tenant' : 'instance',
        updatedAt: toIsoOrNull(row.updatedAt),
      }
      await writeCache(cache, tenantId, { found: true, result })
      return result
    } catch (error) {
      getTelemetryRuntime()?.reportError(error, { code: 'directory.legal_entity.config_read_failed' })
      logger.warn('Failed to resolve legal entity identity; failing open to none', {
        tenantId,
        error: error instanceof Error ? error.message : String(error),
      })
      return { identity: null, source: 'none', updatedAt: null }
    }
  }

  const invalidate: LegalEntityService['invalidate'] = async (scope) => {
    const tenantId = scope?.tenantId ?? null
    const cache = resolveOptional<CacheStrategy>(container, 'cache')
    const moduleConfigService = resolveOptional<ModuleConfigServiceLike>(container, 'moduleConfigService')
    await deleteOwnCache(cache, tenantId)
    try {
      await moduleConfigService?.invalidate?.(LEGAL_ENTITY_CONFIG_MODULE, LEGAL_ENTITY_CONFIG_KEY, {
        tenantId,
      })
    } catch (error) {
      getTelemetryRuntime()?.reportError(error, { code: 'directory.legal_entity.config_cache_invalidation_failed' })
    }
  }

  const save: LegalEntityService['save'] = async ({ scope, identity }) => {
    const tenantId = scope?.tenantId ?? null
    const normalized = normalizeLegalEntityIdentity(identity)
    const moduleConfigService = resolveOptional<ModuleConfigServiceLike>(container, 'moduleConfigService')
    let updatedAt: string | null = null

    if (moduleConfigService?.setValue) {
      const saved = await moduleConfigService.setValue(
        LEGAL_ENTITY_CONFIG_MODULE,
        LEGAL_ENTITY_CONFIG_KEY,
        normalized,
        { tenantId },
      )
      updatedAt = saved?.updatedAt ?? new Date().toISOString()
    } else {
      const em = resolveOptional<EntityManager>(container, 'em')
      if (!em) {
        throw new Error('[directory:legal-entity] Persistence layer is unavailable')
      }
      const repo = getModuleConfigRepo(em)
      const now = new Date()
      let row = await repo.findOne({
        moduleId: LEGAL_ENTITY_CONFIG_MODULE,
        name: LEGAL_ENTITY_CONFIG_KEY,
        tenantId,
      })
      if (!row) {
        row = repo.create({
          moduleId: LEGAL_ENTITY_CONFIG_MODULE,
          name: LEGAL_ENTITY_CONFIG_KEY,
          valueJson: normalized,
          tenantId,
          organizationId: null,
          createdAt: now,
          updatedAt: now,
        })
        em.persist(row)
      } else {
        row.valueJson = normalized
        row.updatedAt = now
      }
      await em.flush()
      updatedAt = now.toISOString()
    }

    // Invalidate BOTH cache layers so readers never observe stale identity after write.
    await invalidate({ tenantId })

    return {
      identity: normalized,
      source: tenantId ? 'tenant' : 'instance',
      updatedAt,
    }
  }

  return {
    resolve,
    save,
    invalidate,
  }
}
