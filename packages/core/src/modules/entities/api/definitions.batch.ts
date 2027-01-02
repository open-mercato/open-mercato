import { isDeepStrictEqual } from 'node:util'
import { NextResponse } from 'next/server'
import { LockMode } from '@mikro-orm/core'
import type { CacheStrategy } from '@open-mercato/cache'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { normalizeCustomFieldOptions } from '@open-mercato/shared/modules/entities/options'
import { CustomEntity, CustomFieldDef, CustomFieldEntityConfig } from '@open-mercato/core/modules/entities/data/entities'
import { customFieldEntityConfigSchema, upsertCustomEntitySchema, upsertCustomFieldDefSchema } from '@open-mercato/core/modules/entities/data/validators'
import { z } from 'zod'
import { enforceCommandOptimisticLock, enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { isOrmBackedSystemEntityId, SYSTEM_ENTITY_RECORDS_BLOCKED_CODE } from '@open-mercato/shared/lib/data/engine'
import { forbidden, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { invalidateCustomEntityNavigation, persistCustomEntityMetadata } from '../lib/custom-entity-metadata'
import {
  assertEntityRestrictionChangeAllowed,
  entityRestrictionRefusedSchema,
} from '../lib/entityRestriction'
import { invalidateDefinitionsCache } from './definitions.cache'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { mergeEntityFieldsetConfig, normalizeEntityFieldsetConfig } from '../lib/fieldsets'
import { resolveEntityDefinitionsVersion } from '../lib/definitions-version'
import { isAddressCustomFieldHost, isSupportedAddressCustomField } from '../lib/addressCustomFieldPolicy'
import {
  beginEntitiesMutationGuard,
  ENTITY_DEFINITION_RESOURCE_KIND,
  FIELD_DEFINITION_RESOURCE_KIND,
} from './definitions.mutation-guard'
import {
  createExactDefinitionWhere,
  createScopedDefinitionTombstone,
  createVisibleDefinitionWhere,
  markDefinitionTombstoned,
  resolveDefinitionScopeFromOrganizationScope,
  selectVisibleDefinitionWinner,
} from '../lib/definition-scope'
import { createVisibleDefinitionScopeClause } from '../lib/definition-scope-where'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['entities.definitions.manage'] },
}

const MAX_DEFINITIONS_PER_BATCH = 1000

const entityMetadataWriteSchema = upsertCustomEntitySchema.extend({ accessRestricted: z.boolean().optional() })

const batchSchema = z
  .object({
    entityId: z.string().regex(/^[a-z0-9_]+:[a-z0-9_]+$/),
    preserveOrder: z.boolean().optional().describe(
      'Keep existing priorities, append new definitions, and leave unchanged visible definitions untouched.',
    ),
    entityMetadata: entityMetadataWriteSchema.omit({ entityId: true }).extend({
      accessRestricted: z.boolean().optional(),
      expectedUpdatedAt: z.iso.datetime().nullish(),
    }).optional(),
    definitions: z
      .array(
        upsertCustomFieldDefSchema
          .omit({ entityId: true })
          .extend({
            configJson: z.any().optional(),
          })
      )
      .max(MAX_DEFINITIONS_PER_BATCH),
  })
  .extend(customFieldEntityConfigSchema.shape)

type IncomingFieldset = z.infer<typeof customFieldEntityConfigSchema>['fieldsets']

function cloneFieldsets(fieldsets?: IncomingFieldset): IncomingFieldset {
  if (!Array.isArray(fieldsets)) return undefined
  return fieldsets.map((fieldset) => ({
    code: fieldset.code,
    label: fieldset.label,
    icon: fieldset.icon,
    description: fieldset.description,
    groups: Array.isArray(fieldset.groups)
      ? fieldset.groups.map((group) => ({
          code: group.code,
          title: group.title,
          hint: group.hint,
        }))
      : undefined,
  }))
}

function normalizeDefinitionConfig(key: string, kind: string, input: Record<string, unknown> | null | undefined) {
  const config = { ...input }
  if (config.label == null || String(config.label).trim() === '') config.label = key
  if (config.formEditable === undefined) config.formEditable = true
  if (config.listVisible === undefined) config.listVisible = true
  if (kind === 'multiline' && (config.editor == null || String(config.editor).trim() === '')) {
    config.editor = 'markdown'
  }
  delete config.priority
  return config
}

function comparableDefinitionConfig(config: Record<string, unknown>) {
  return Array.isArray(config.options)
    ? { ...config, options: normalizeCustomFieldOptions(config.options) }
    : config
}

async function systemEntityError(entityId: string) {
  const { translate } = await resolveTranslations()
  return NextResponse.json({
    error: translate('entities.userEntities.edit.errors.systemEntityRegistration', 'System entities cannot be registered as custom entities'),
    code: SYSTEM_ENTITY_RECORDS_BLOCKED_CODE,
    entityId,
  }, { status: 400 })
}

async function validationError(error: z.ZodError) {
  const { translate } = await resolveTranslations()
  return NextResponse.json({
    error: translate('entities.userEntities.edit.errors.validationFailed', 'Validation failed'),
    details: error.flatten(),
  }, { status: 400 })
}

export async function POST(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.orgId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  let body: unknown
  try { body = await req.json() } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }) }

  const parsed = batchSchema.safeParse(body)
  if (!parsed.success) return validationError(parsed.error)
  const { entityId } = parsed.data

  const container = await createRequestContainer()
  const organizationScope = await resolveOrganizationScopeForRequest({ auth, container, request: req })
  if (
    organizationScope.selectionRejected
    || (auth.tenantId && organizationScope.tenantId && organizationScope.tenantId !== auth.tenantId)
  ) throw forbidden()

  const scope = resolveDefinitionScopeFromOrganizationScope(auth, organizationScope)
  if (
    !scope.organizationId
    || (organizationScope.allowedIds && !organizationScope.allowedIds.includes(scope.organizationId))
    || (organizationScope.filterIds && !organizationScope.filterIds.includes(scope.organizationId))
  ) throw forbidden()

  const scopedAuth = { ...auth, tenantId: scope.tenantId, orgId: scope.organizationId }
  const { resolve } = container
  const em = resolve('em') as any
  let cache: CacheStrategy | undefined
  try {
    cache = resolve('cache') as CacheStrategy
  } catch {}

  if (parsed.data.entityMetadata && isOrmBackedSystemEntityId(em, entityId)) {
    return systemEntityError(entityId)
  }

  const guard = await beginEntitiesMutationGuard({
    container,
    auth: scopedAuth,
    req,
    resourceKind: FIELD_DEFINITION_RESOURCE_KIND,
    resourceId: entityId,
    operation: 'custom',
    mutationPayload: { ...parsed.data, definitionCount: parsed.data.definitions.length },
  })
  if (guard.blockedResponse) return guard.blockedResponse
  const guarded = guard.modifiedPayload
    ? batchSchema.safeParse({ ...parsed.data, ...guard.modifiedPayload, entityId })
    : parsed
  if (!guarded.success) return validationError(guarded.error)
  const { definitions, fieldsets, singleFieldsetPerRecord, preserveOrder = false, entityMetadata } = guarded.data

  if (entityMetadata && isOrmBackedSystemEntityId(em, entityId)) {
    return systemEntityError(entityId)
  }

  if (isAddressCustomFieldHost(entityId) && definitions.some(
    (definition) => definition.isActive !== false && !isSupportedAddressCustomField(definition.key, definition.kind),
  )) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('entities.customFields.address.unsupportedDefinition', 'This field name or type is unavailable for addresses.') }, { status: 400 })
  }

  let afterMetadataSuccess: (() => Promise<void>) | undefined
  let metadataVersion: string | undefined
  let nextVersion: string | null
  await em.begin()
  try {
    const metadataScope = { entityId, ...scope }
    const entity: CustomEntity | null = entityMetadata
      ? await em.findOne(CustomEntity, metadataScope, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
      : null
    const currentVersion = await resolveEntityDefinitionsVersion(em, { entityId, ...scope })
    enforceCommandOptimisticLock({
      resourceKind: FIELD_DEFINITION_RESOURCE_KIND,
      resourceId: entityId,
      current: currentVersion,
      request: req,
    })

    if (entityMetadata) {
      const { expectedUpdatedAt, ...metadataInput } = entityMetadata
      const metadataHeaders = new Headers(req.headers)
      metadataHeaders.delete(OPTIMISTIC_LOCK_HEADER_NAME)
      if (expectedUpdatedAt) metadataHeaders.set(OPTIMISTIC_LOCK_HEADER_NAME, expectedUpdatedAt)
      const metadataRequest = new Request(req.url, { method: req.method, headers: metadataHeaders })
      if (entity) {
        await enforceCommandOptimisticLockWithGuards(container, {
          resourceKind: ENTITY_DEFINITION_RESOURCE_KIND,
          resourceId: entity.id,
          current: entity.updatedAt ?? null,
          request: metadataRequest,
        })
      }
      const input = { entityId, ...metadataInput }
      const metadataGuard = await beginEntitiesMutationGuard({
        container,
        auth: scopedAuth,
        req: metadataRequest,
        resourceKind: ENTITY_DEFINITION_RESOURCE_KIND,
        resourceId: entity?.id ?? entityId,
        operation: entity ? 'update' : 'create',
        mutationPayload: input,
      })
      if (metadataGuard.blockedResponse) {
        await em.rollback()
        return metadataGuard.blockedResponse
      }
      const guardedMetadata = entityMetadataWriteSchema.safeParse({
        ...(metadataGuard.modifiedPayload ?? input),
        entityId,
      })
      if (!guardedMetadata.success) {
        await em.rollback()
        return validationError(guardedMetadata.error)
      }
      await assertEntityRestrictionChangeAllowed(container, auth.sub, entity, {
        accessRestricted: guardedMetadata.data.accessRestricted,
        isActive: guardedMetadata.data.isActive ?? true,
      })
      const savedEntity = await persistCustomEntityMetadata(
        em, container, metadataScope, entity, guardedMetadata.data, guardedMetadata.data.accessRestricted !== undefined,
      )
      await em.flush()
      metadataVersion = savedEntity.updatedAt.toISOString()
      afterMetadataSuccess = metadataGuard.runAfterSuccess
    }

    // Prefetch every existing definition for this entity in a single query, then index
    // by key so the per-definition loop resolves create/update without round trips.
    const defByKey = new Map<string, any>()
    const keys = definitions.map((d) => d.key)
    if (keys.length > 0) {
      const existingDefs = await em.find(CustomFieldDef, {
        ...createExactDefinitionWhere(entityId, { $in: keys }, scope),
      })
      for (const existing of existingDefs) defByKey.set(existing.key, existing)
    }

    const visibleByKey = new Map<string, CustomFieldDef>()
    const inactiveKeys = definitions.filter((definition) => definition.isActive === false).map((definition) => definition.key)
    if ((preserveOrder && keys.length > 0) || inactiveKeys.length > 0) {
      const visibility = { deletedAt: null, isActive: true }
      const where = preserveOrder
        ? { entityId, ...createVisibleDefinitionScopeClause(scope), ...visibility }
        : createVisibleDefinitionWhere(entityId, { $in: inactiveKeys }, scope, visibility)
      const visibleDefinitions = await findWithDecryption<CustomFieldDef>(em, CustomFieldDef, where, undefined, scope)
      for (const visible of visibleDefinitions) {
        const previous = visibleByKey.get(visible.key)
        if (!previous) visibleByKey.set(visible.key, visible)
        else {
          const winner = selectVisibleDefinitionWinner([previous, visible])
          if (winner) visibleByKey.set(visible.key, winner)
        }
      }
    }
    let nextPriority = 0
    if (preserveOrder) {
      for (const visible of visibleByKey.values()) {
        const priority = Number(visible.configJson?.priority ?? 0)
        if (Number.isFinite(priority)) nextPriority = Math.max(nextPriority, priority + 1)
      }
    }

    for (const [idx, d] of definitions.entries()) {
      const where = createExactDefinitionWhere(entityId, d.key, scope)
      let def = defByKey.get(d.key)
      const visible = visibleByKey.get(d.key)
      const cfg = normalizeDefinitionConfig(d.key, d.kind, d.configJson)
      if (preserveOrder) {
        const previous = def ?? visible
        if (
          d.isActive !== false && previous && previous.isActive !== false && !previous.deletedAt &&
          previous.kind === d.kind && isDeepStrictEqual(
            comparableDefinitionConfig(cfg),
            comparableDefinitionConfig(normalizeDefinitionConfig(d.key, previous.kind, previous.configJson)),
          )
        ) continue
        if (!previous) cfg.priority = nextPriority++
        else if (previous.configJson?.priority !== undefined) cfg.priority = previous.configJson.priority
      } else {
        cfg.priority = idx
      }

      if (d.isActive === false) {
        const now = new Date()
        if (!def) {
          def = createScopedDefinitionTombstone(
            em,
            {
              entityId,
              key: d.key,
              kind: d.kind,
              configJson: visible?.configJson ?? cfg,
            },
            scope,
            now,
          )
          defByKey.set(d.key, def)
        } else {
          markDefinitionTombstoned(def, now)
        }
        def.kind = d.kind
        def.configJson = cfg
        def.isActive = false
        def.deletedAt = def.deletedAt ?? now
        def.updatedAt = now
        em.persist(def)
        continue
      }

      if (!def) {
        def = em.create(CustomFieldDef, { ...where, createdAt: new Date() })
        defByKey.set(d.key, def)
      }
      def.kind = d.kind
      def.configJson = cfg
      def.isActive = true
      def.deletedAt = null
      def.updatedAt = new Date()
      em.persist(def)
    }
    if (fieldsets !== undefined || singleFieldsetPerRecord !== undefined) {
      const entityConfigScope: any = { entityId, organizationId: scope.organizationId, tenantId: scope.tenantId }
      let cfg = await em.findOne(CustomFieldEntityConfig, entityConfigScope)
      if (!cfg) cfg = em.create(CustomFieldEntityConfig, { ...entityConfigScope, createdAt: new Date() })
      const existing = normalizeEntityFieldsetConfig(cfg.configJson ?? {})
      const patch = mergeEntityFieldsetConfig(existing, {
        fieldsets: fieldsets !== undefined ? cloneFieldsets(fieldsets) ?? [] : undefined,
        singleFieldsetPerRecord,
      })
      cfg.configJson = {
        fieldsets: patch.fieldsets,
        singleFieldsetPerRecord: patch.singleFieldsetPerRecord,
      }
      cfg.updatedAt = new Date()
      cfg.isActive = true
      em.persist(cfg)
    }
    await em.flush()
    nextVersion = await resolveEntityDefinitionsVersion(em, { entityId, ...scope })
    await em.commit()
  } catch (e) {
    try { await em.rollback() } catch {}
    if (isCrudHttpError(e)) return NextResponse.json(e.body, { status: e.status })
    getTelemetryRuntime()?.reportError(e, {
      module: 'entities',
      code: 'entities.definitions_batch_save_failed',
      attributes: { entityId },
    })
    return NextResponse.json({ error: 'Failed to save definitions batch' }, { status: 500 })
  }

  if (afterMetadataSuccess) {
    await afterMetadataSuccess()
    await invalidateCustomEntityNavigation(container, scope.tenantId)
  }
  await guard.runAfterSuccess()

  await invalidateDefinitionsCache(cache, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    entityIds: [entityId],
  })

  return NextResponse.json({ ok: true, version: nextVersion, ...(metadataVersion ? { metadataVersion } : {}) })
}

const batchResponseSchema = z.object({
  ok: z.literal(true),
  version: z.string().nullable().optional(),
  metadataVersion: z.string().optional(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Entities',
  summary: 'Batch upsert custom field definitions',
  methods: {
    POST: {
      summary: 'Save multiple custom field definitions',
      description: 'Creates or updates definitions and optional custom entity metadata in one transaction. The expected-version header applies to definitions. entityMetadata.expectedUpdatedAt applies to metadata.',
      requestBody: {
        contentType: 'application/json',
        schema: batchSchema,
      },
      responses: [
        {
          status: 200,
          description: 'Definitions saved',
          schema: batchResponseSchema,
        },
        {
          status: 400,
          description: 'Validation error',
          schema: z.object({
            error: z.string(),
            details: z.any().optional(),
          }),
        },
        {
          status: 401,
          description: 'Missing authentication',
          schema: z.object({ error: z.string() }),
        },
        {
          status: 403,
          description: 'Lowering the access restriction requires the manage permission of this entity',
          schema: entityRestrictionRefusedSchema,
        },
        {
          status: 500,
          description: 'Unexpected failure',
          schema: z.object({ error: z.string() }),
        },
      ],
    },
  },
}
