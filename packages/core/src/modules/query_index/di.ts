import type { Kysely } from 'kysely'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import type { EventBus } from '@open-mercato/events'
import type { CacheStrategy } from '@open-mercato/cache'
import { asScopedService, defineProcessDiRegistrar, registerProcessEventSetup } from '@open-mercato/shared/lib/di/process-registrar'
import type { VectorIndexService } from '@open-mercato/search/vector'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { CRUD_QUERY_INDEX_MANAGED_PAYLOAD_KEY } from '@open-mercato/shared/lib/crud/types'
import { hasDatabaseInferredTenant } from '@open-mercato/shared/lib/events/organization-scope'
import { recordIndexerError } from '@open-mercato/shared/lib/indexers/error-log'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { BasicQueryEngine } from '@open-mercato/shared/lib/query/engine'
import { ACCESS_SCOPE_FIELD_HOOK_DI_KEY, ACCESS_SCOPE_QUERY_HOOK_DI_KEY, type AccessScopeFieldHook, type AccessScopeQueryHook } from '@open-mercato/shared/lib/access/types'
import { HybridQueryEngine } from './lib/engine'
import { bindEncryptionServiceToRequest } from './lib/request-encryption'
import {
  loadQueryIndexRowScope,
  QueryIndexScopeError,
  resolveQueryIndexRecordScope,
  resolveQueryIndexSourceMetadata,
} from './lib/subscriber-scope'
import { isSearchDebugEnabled, setSearchTokenAccessExcludedFieldsResolver } from './lib/search-tokens'
import { createQueryIndexPrivacyHandler } from './lib/privacy'

const logger = createLogger('query_index').child({ component: 'crud-bridge' })
const LEGACY_BUS_SETUP_MAX_ATTEMPTS = 50

function hasOwn(value: unknown, key: string): boolean {
  return !!value && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, key)
}

function readScopeValue(
  source: unknown,
  keys: string[],
): { value: string | null | undefined; present: boolean } {
  const sourceRecord = source && typeof source === 'object' ? source as Record<string, unknown> : {}
  const key = keys.find((candidate) => hasOwn(source, candidate))
  if (!key) return { value: undefined, present: false }
  const value = sourceRecord[key]
  if (value === null) return { value: null, present: true }
  if (typeof value === 'string' && value.trim().length > 0) return { value, present: true }
  return { value: undefined, present: false }
}

async function resolveBridgeRecordScope(
  em: EntityManager,
  entityType: string,
  recordId: string,
  payload: unknown,
  action: 'upsert' | 'delete',
  options?: { validateCompletePayload?: boolean },
) {
  let organization = readScopeValue(payload, ['organizationId', 'orgId'])
  let tenant = readScopeValue(payload, ['tenantId'])
  if (organization.present && tenant.present && options?.validateCompletePayload !== true) {
    return {
      organizationId: organization.value ?? null,
      tenantId: tenant.value ?? null,
      sourceValidated: false,
    }
  }
  const source = resolveQueryIndexSourceMetadata(em, entityType)
  const sourceScope = await loadQueryIndexRowScope(em, source, recordId)

  if (sourceScope.kind === 'global') {
    if (!organization.present) organization = { value: null, present: true }
    if (!tenant.present) tenant = { value: null, present: true }
  } else if (sourceScope.kind === 'missing' && action === 'upsert') {
    throw new QueryIndexScopeError(
      'Query index upsert event source row scope could not be resolved',
    )
  }

  const resolvedScope = resolveQueryIndexRecordScope({
    payloadOrganizationId: organization.value,
    payloadTenantId: tenant.value,
    hasPayloadOrganizationId: organization.present,
    hasPayloadTenantId: tenant.present,
    sourceScope,
  })
  return { ...resolvedScope, sourceValidated: sourceScope.kind !== 'missing' }
}

function resolveAuthoritativeDeleteScope(
  ctx: unknown,
  resolved: { tenantId: string | null; organizationId: string | null; sourceValidated: boolean },
): { tenantId: string | null; organizationId: string | null } | undefined {
  if (resolved.sourceValidated) {
    return { tenantId: resolved.tenantId, organizationId: resolved.organizationId }
  }
  const eventScope = (ctx as { eventScope?: { tenantId?: string | null; organizationId?: string | null; allowAllTenants?: boolean } } | null)?.eventScope
  if (
    eventScope
    && !hasDatabaseInferredTenant(ctx)
    && !eventScope.allowAllTenants
    && eventScope.tenantId !== undefined
    && eventScope.organizationId !== undefined
    && eventScope.tenantId === resolved.tenantId
    && eventScope.organizationId === resolved.organizationId
  ) {
    return { tenantId: eventScope.tenantId, organizationId: eventScope.organizationId }
  }
  return undefined
}

async function recordBridgeError(input: {
  em: EntityManager | null
  handler: 'upsert' | 'delete' | 'custom_field_gate'
  error: unknown
  entityType: string
  recordId: string
  payload?: unknown
  tenantId?: string | null
  organizationId?: string | null
}): Promise<void> {
  const handler = `event:query_index.crud_bridge.${input.handler}`
  try {
    reportTelemetryError(input.error, {
      module: 'query_index',
      code: 'query_index.crud_bridge_failed',
      attributes: { handler, entityType: input.entityType, recordId: input.recordId },
    })
  } catch (telemetryError) {
    logger.warn('Failed to report CRUD bridge error', { err: telemetryError })
  }
  if (!input.em) {
    logger.error('CRUD bridge event failed before the entity manager was resolved', {
      handler,
      entityType: input.entityType,
      recordId: input.recordId,
      err: input.error,
    })
    return
  }
  await recordIndexerError(
    { em: input.em },
    {
      source: 'query_index',
      handler,
      error: input.error,
      entityType: input.entityType,
      recordId: input.recordId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      ...(input.payload === undefined ? {} : { payload: input.payload }),
    },
  ).catch((loggingError) => {
    logger.error('Failed to record CRUD bridge error', {
      handler,
      entityType: input.entityType,
      recordId: input.recordId,
      err: loggingError,
    })
  })
}

function registerSearchTokenAccessExcludedFields(container: Pick<AppContainer, 'hasRegistration' | 'resolve'>): void {
  setSearchTokenAccessExcludedFieldsResolver(async (entityType, tenantId) => {
    if (!container.hasRegistration(ACCESS_SCOPE_QUERY_HOOK_DI_KEY)) return []
    const hook = container.resolve<AccessScopeQueryHook>(ACCESS_SCOPE_QUERY_HOOK_DI_KEY)
    if (typeof hook?.excludedIndexFields !== 'function') return []
    return hook.excludedIndexFields(entityType, tenantId)
  })
}

const makeUpsertHandler = (entityType: string) => async (payload: any, ctx: any) => {
  let em: EntityManager | null = null
  let id = ''
  try {
    // DataEngine emits the canonical query_index.upsert_one itself. The
    // bridge only covers domain events from write paths that do not own an
    // indexer, otherwise failures and error logs are duplicated.
    if (payload?.[CRUD_QUERY_INDEX_MANAGED_PAYLOAD_KEY] === true) return
    em = ctx.resolve('em') as EntityManager
    id = String(payload?.id || payload?.recordId || '')
    if (!id) return
    const { organizationId: orgId, tenantId, sourceValidated } = await resolveBridgeRecordScope(
      em,
      entityType,
      id,
      payload,
      'upsert',
    )
    // Optional: only index when custom field definitions exist for this entity (org/global)
    let hasCustomFields: boolean | null = null
    try {
      const db = (em as any).getKysely()
      let cfQuery = db
        .selectFrom('custom_field_defs' as any)
        .select(['id' as any])
        .where('entity_id' as any, '=', entityType)
        .where('is_active' as any, '=', true)
      if (orgId != null) {
        cfQuery = cfQuery.where((eb: any) => eb.or([
          eb('organization_id' as any, '=', orgId),
          eb('organization_id' as any, 'is', null),
        ]))
      } else {
        cfQuery = cfQuery.where('organization_id' as any, 'is', null as any)
      }
      if (tenantId != null) {
        cfQuery = cfQuery.where((eb: any) => eb.or([
          eb('tenant_id' as any, '=', tenantId),
          eb('tenant_id' as any, 'is', null),
        ]))
      } else {
        cfQuery = cfQuery.where('tenant_id' as any, 'is', null as any)
      }
      hasCustomFields = !!await cfQuery.executeTakeFirst()
    } catch (error) {
      await recordBridgeError({
        em,
        handler: 'custom_field_gate',
        error,
        entityType,
        recordId: id,
        tenantId,
        organizationId: orgId,
      })
    }
    if (hasCustomFields === false) {
      if (!sourceValidated) {
        await resolveBridgeRecordScope(
          em,
          entityType,
          id,
          payload,
          'upsert',
          { validateCompletePayload: true },
        )
      }
      if (isSearchDebugEnabled()) {
        logger.debug('Skipping CRUD index update: no active custom fields in scope', {
          entityType,
          recordId: id,
          tenantId,
          organizationId: orgId,
        })
      }
      return
    }
    const bus = ctx.resolve('eventBus') as any
    await bus.emitEvent('query_index.upsert_one', { entityType, recordId: id, organizationId: orgId, tenantId })
  } catch (error) {
    await recordBridgeError({ em, handler: 'upsert', error, entityType, recordId: id, payload })
  }
}
const makeDeleteHandler = (entityType: string) => async (payload: any, ctx: any) => {
  let em: EntityManager | null = null
  let id = ''
  try {
    if (payload?.[CRUD_QUERY_INDEX_MANAGED_PAYLOAD_KEY] === true) return
    em = ctx.resolve('em') as EntityManager
    id = String(payload?.id || payload?.recordId || '')
    if (!id) return
    const { organizationId: orgId, tenantId, sourceValidated } = await resolveBridgeRecordScope(
      em,
      entityType,
      id,
      payload,
      'delete',
    )
    const trustedScope = resolveAuthoritativeDeleteScope(ctx, {
      tenantId,
      organizationId: orgId,
      sourceValidated,
    })
    const bus = ctx.resolve('eventBus') as any
    if (trustedScope) {
      await bus.emitEvent(
        'query_index.delete_one',
        { entityType, recordId: id, organizationId: orgId, tenantId },
        trustedScope,
      )
    } else {
      await bus.emitEvent('query_index.delete_one', { entityType, recordId: id, organizationId: orgId, tenantId })
    }
  } catch (error) {
    await recordBridgeError({ em, handler: 'delete', error, entityType, recordId: id, payload })
  }
}

function registerLegacy(container: AppContainer) {
  registerSearchTokenAccessExcludedFields(container)
  // Override queryEngine with hybrid that prefers JSONB index when available
  try {
    const em = (container.resolve('em') as any)
    const accessScopeQueryHook = () => container.hasRegistration(ACCESS_SCOPE_QUERY_HOOK_DI_KEY)
      ? container.resolve<AccessScopeQueryHook>(ACCESS_SCOPE_QUERY_HOOK_DI_KEY)
      : null
    const accessScopeFieldHook = () => container.hasRegistration(ACCESS_SCOPE_FIELD_HOOK_DI_KEY)
      ? container.resolve<AccessScopeFieldHook>(ACCESS_SCOPE_FIELD_HOOK_DI_KEY)
      : null
    const basic = new BasicQueryEngine(
      em,
      undefined,
      () => {
        try {
          return bindEncryptionServiceToRequest(container.resolve('tenantEncryptionService') as any, em)
        } catch {
          return null
        }
      },
      accessScopeQueryHook,
    )
    const hybrid = new HybridQueryEngine(
      em,
      basic,
      () => {
        try {
          return (container.resolve('eventBus') as EventBus)
        } catch {
          return null
        }
      },
      () => {
        try {
          return (container.resolve('vectorIndexService') as VectorIndexService)
        } catch {
          return null
        }
      },
      () => {
        try {
          return container.resolve('tenantEncryptionService') as any
        } catch {
          return null
        }
      },
      () => {
        try {
          return container.resolve<CacheStrategy>('cache')
        } catch {
          return null
        }
      },
      accessScopeQueryHook,
      accessScopeFieldHook,
    )
    // Replace existing registration
    ;(container as any).register({
      queryEngine: { resolve: () => hybrid },
      queryIndexPrivacyHandler: { resolve: () => createQueryIndexPrivacyHandler(em) },
    })
  } catch {}

  // Subscribe to CRUD events and forward to query_index subscribers for unified handling
  let setupAttempts = 0
  const setup = () => {
    let bus: any
    try { bus = (container.resolve('eventBus') as any) } catch { bus = null }
    if (!bus) {
      setupAttempts += 1
      if (setupAttempts >= LEGACY_BUS_SETUP_MAX_ATTEMPTS) {
        logger.warn('Event bus never registered; query index CRUD bridge not wired for this container', { attempts: setupAttempts })
        return
      }
      setTimeout(setup, Math.min(setupAttempts * 10, 1000))
      return
    }


    // Build list of entity ids to subscribe to
    try {
      const em = (container.resolve('em') as any)
      const db = (em as any).getKysely()
      const cfEntityIds: string[] = []
      db
        .selectFrom('custom_field_defs' as any)
        .select(['entity_id' as any])
        .distinct()
        .execute()
        .then((rows: any[]) => {
          for (const r of rows || []) cfEntityIds.push(String(r.entity_id))
        })
        .catch(() => {})
        .finally(() => {
          const proceed = (ids: string[]) => {
            for (const entityType of Array.from(new Set(ids))) {
              const [mod, ent] = entityType.split(':')
              if (!mod || !ent) continue
              bus.on(`${mod}.${ent}.created`, makeUpsertHandler(entityType), { moduleId: 'query_index' })
              bus.on(`${mod}.${ent}.updated`, makeUpsertHandler(entityType), { moduleId: 'query_index' })
              bus.on(`${mod}.${ent}.deleted`, makeDeleteHandler(entityType), { moduleId: 'query_index' })
            }
          }
          if (cfEntityIds.length > 0) {
            proceed(cfEntityIds)
          } else {
            // Fallback to generated entity ids without await
          import('#generated/entities.ids.generated').then((core) => {
              const flatten = (E: any): string[] => Object.values(E || {}).flatMap((o: any) => Object.values(o || {}) as string[])
              const guesses = new Set<string>([...flatten((core as any).E)])
              proceed(Array.from(guesses))
            }).catch(() => {})
          }
        })
    } catch {}
  }

  try { setup() } catch {}
}


export function setupQueryIndexCrudBridge(bus: Pick<EventBus, 'on'>): void {
  for (const action of ['created', 'updated', 'deleted'] as const) {
    bus.on(`*.*.${action}`, async (payload, context) => {
      const parts = context.eventName?.split('.')
      if (!parts || parts.length !== 3) return
      const [moduleId, entityName] = parts
      const entityType = `${moduleId}:${entityName}`
      if (!payload || typeof payload !== 'object') return
      const record = payload as Record<string, unknown>
      if (record[CRUD_QUERY_INDEX_MANAGED_PAYLOAD_KEY] === true) return
      if (!record.id && !record.recordId) return
      const registered = Object.values(getEntityIds(false)[moduleId] ?? {}).includes(entityType)
      if (!registered) {
        const organization = readScopeValue(record, ['organizationId', 'orgId'])
        const tenant = readScopeValue(record, ['tenantId'])
        if (!organization.present || !tenant.present) return
        if (organization.value === undefined || tenant.value === undefined) return
        const em = context.resolve<EntityManager>('em')
        const db = em.getKysely() as unknown as Kysely<{
          custom_entities: { id: string; entity_id: string; organization_id: string | null; tenant_id: string | null }
          entity_indexes: { id: string; entity_type: string; entity_id: string; organization_id: string | null; tenant_id: string | null }
        }>
        const customEntity = await db.selectFrom('custom_entities')
          .select('id')
          .where('entity_id', '=', entityType)
          .where((expression) => expression.or([
            expression('organization_id', 'is', null),
            expression('organization_id', '=', organization.value ?? null),
          ]))
          .where((expression) => expression.or([
            expression('tenant_id', 'is', null),
            expression('tenant_id', '=', tenant.value ?? null),
          ]))
          .executeTakeFirst()
        if (!customEntity) {
          if (action !== 'deleted') return
          const indexed = await db.selectFrom('entity_indexes')
            .select('id')
            .where('entity_type', '=', entityType)
            .where('entity_id', '=', String(record.id || record.recordId))
            .where('organization_id', organization.value === null ? 'is' : '=', organization.value)
            .where('tenant_id', tenant.value === null ? 'is' : '=', tenant.value)
            .executeTakeFirst()
          if (!indexed) return
        }
      }
      const handler = action === 'deleted' ? makeDeleteHandler(entityType) : makeUpsertHandler(entityType)
      await handler(payload, context)
    }, { moduleId: 'query_index' })
  }
}

function registerProcess(container: AppContainer): void {
  registerSearchTokenAccessExcludedFields(container)
  container.register({
    queryEngine: asScopedService((scope) => {
      const em = scope.resolve<EntityManager>('em')
      const encryption = () => scope.hasRegistration('tenantEncryptionService')
        ? scope.resolve<TenantDataEncryptionService>('tenantEncryptionService')
        : null
      const accessScopeQueryHook = () => scope.hasRegistration(ACCESS_SCOPE_QUERY_HOOK_DI_KEY)
        ? scope.resolve<AccessScopeQueryHook>(ACCESS_SCOPE_QUERY_HOOK_DI_KEY)
        : null
      const accessScopeFieldHook = () => scope.hasRegistration(ACCESS_SCOPE_FIELD_HOOK_DI_KEY)
        ? scope.resolve<AccessScopeFieldHook>(ACCESS_SCOPE_FIELD_HOOK_DI_KEY)
        : null
      const basic = new BasicQueryEngine(em, undefined, () => bindEncryptionServiceToRequest(encryption(), em), accessScopeQueryHook)
      return new HybridQueryEngine(
        em,
        basic,
        () => scope.hasRegistration('eventBus') ? scope.resolve<EventBus>('eventBus') : null,
        () => scope.hasRegistration('vectorIndexService') ? scope.resolve<VectorIndexService>('vectorIndexService') : null,
        encryption,
        () => scope.hasRegistration('cache') ? scope.resolve<CacheStrategy>('cache') : null,
        accessScopeQueryHook,
        accessScopeFieldHook,
      )
    }),
    queryIndexPrivacyHandler: asScopedService((scope) => {
      const em = scope.resolve<EntityManager>('em')
      return createQueryIndexPrivacyHandler(em)
    }),
  })
  registerProcessEventSetup(container, setupQueryIndexCrudBridge)
}

export const register = defineProcessDiRegistrar(registerProcess, { legacy: registerLegacy })
