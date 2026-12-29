import type { CommandHandler, CommandReplayAuthorizationArgs } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { tenantCreateSchema, tenantUpdateSchema } from '@open-mercato/core/modules/directory/data/validators'
import { Tenant } from '@open-mercato/core/modules/directory/data/entities'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { LockMode } from '@mikro-orm/core'
import { CrudHttpError, forbidden } from '@open-mercato/shared/lib/crud/errors'
import { requireSuperAdmin } from '@open-mercato/core/modules/auth/lib/tenantAccess'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { E } from '#generated/entities.ids.generated'
import {
  parseWithCustomFields,
  setCustomFieldsIfAny,
  emitCrudSideEffects,
  emitCrudUndoSideEffects,
  buildChanges,
  requireId,
} from '@open-mercato/shared/lib/commands/helpers'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import {
  acquireTenantLifecycleLock,
  assertTenantPurgeInterlock,
} from '@open-mercato/core/modules/directory/lib/tenantLifecycleLock'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { CrudEventsConfig, CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import { randomUUID } from 'node:crypto'
import type { AwilixContainer } from 'awilix'
import { isTenantDataEncryptionEnabled, resolveEncryptionUnavailablePolicy } from '@open-mercato/shared/lib/encryption/toggles'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { provisionNewScopeWriteDek, type WriteKeyService } from '@open-mercato/shared/lib/encryption/serviceKeys'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { makeCreateRedo } from '@open-mercato/shared/lib/commands/redo'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('directory').child({ component: 'tenants' })

export const tenantCrudEvents: CrudEventsConfig = {
  module: 'directory',
  entity: 'tenant',
  persistent: true,
}

export const tenantCrudIndexer: CrudIndexerConfig = {
  entityType: E.directory.tenant,
}

function serializeTenant(entity: Tenant) {
  return {
    id: String(entity.id),
    name: entity.name,
    isActive: !!entity.isActive,
    createdAt: entity.createdAt ? entity.createdAt.toISOString() : null,
    updatedAt: entity.updatedAt ? entity.updatedAt.toISOString() : null,
    deletedAt: entity.deletedAt ? entity.deletedAt.toISOString() : null,
  }
}

type TenantPayload = Record<string, unknown>

/**
 * Provisions the new tenant's DEK before any row is written (D10, D14): the KMS call comes first, so
 * no transaction is held open across it and a failure leaves no tenant row behind. Under
 * `OM_ENCRYPTION_UNAVAILABLE_POLICY=reject` a missing key fails the command with
 * `EncryptionUnavailableError`; under `plaintext` the tenant is created and the service warns. A
 * replacement service without `requireWriteDek` provisions through `createDek` (D42).
 */
async function provisionTenantDek(container: AwilixContainer, tenantId: string): Promise<void> {
  if (!isTenantDataEncryptionEnabled()) return
  const service = tryResolve<WriteKeyService>(container, 'tenantEncryptionService')
  if (!service) {
    if (resolveEncryptionUnavailablePolicy() === 'plaintext') {
      logger.warn('No tenant encryption service registered; creating the tenant without a DEK', { tenantId })
      return
    }
    throw new EncryptionUnavailableError()
  }
  const dek = await provisionNewScopeWriteDek(service, tenantId)
  if (dek) logger.info('Created tenant DEK', { tenantId })
}
type SerializedTenant = ReturnType<typeof serializeTenant>

type TenantUndoPayload = {
  before?: SerializedTenant | null
}

async function runWithTenantLifecycleInterlock<T>(
  em: EntityManager,
  container: AwilixContainer,
  tenantId: string,
  action: 'restore' | 'update' | 'delete',
  work: (tx: EntityManager) => Promise<T>,
): Promise<T> {
  const isolated = typeof (em as { fork?: unknown }).fork === 'function' ? em.fork() : em
  if (typeof (isolated as { transactional?: unknown }).transactional === 'function') {
    return isolated.transactional(async (tx) => {
      await acquireTenantLifecycleLock(tx, tenantId)
      await assertTenantPurgeInterlock(container, tx, tenantId, action)
      return work(tx)
    })
  }
  await acquireTenantLifecycleLock(isolated, tenantId)
  await assertTenantPurgeInterlock(container, isolated, tenantId, action)
  return work(isolated)
}

async function restoreSoftDeletedTenant(
  em: EntityManager,
  container: AwilixContainer,
  tenantId: string,
): Promise<Tenant> {
  return runWithTenantLifecycleInterlock(em, container, tenantId, 'restore', async (tx) => {
    const tenant = await tx.findOne(
      Tenant,
      { id: tenantId } as FilterQuery<Tenant>,
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
    )
    if (!tenant) {
      throw new CrudHttpError(404, { error: 'Tenant not found', code: 'tenant_not_found' })
    }
    tenant.deletedAt = null
    tenant.updatedAt = new Date()
    if (typeof (tx as { persist?: unknown }).persist === 'function') {
      tx.persist(tenant)
    }
    if (typeof (tx as { flush?: unknown }).flush === 'function') {
      await tx.flush()
    }
    return tenant
  })
}

async function authorizeTenantReplay({ ctx }: CommandReplayAuthorizationArgs<unknown>): Promise<void> {
  if (ctx.systemActor === true && !ctx.auth) return
  if (!ctx.auth?.sub) throw forbidden('Forbidden')
  const rbac = tryResolve<Partial<RbacService>>(ctx.container, 'rbacService')
  const em = ctx.transactionalEm ?? tryResolve<EntityManager>(ctx.container, 'em')
  if (rbac && typeof rbac.loadAclWithEntityManager === 'function' && em) {
    const acl = await rbac.loadAclWithEntityManager(em, ctx.auth.sub, {
      tenantId: ctx.auth.tenantId ?? null,
      organizationId: null,
      tenantWide: true,
    })
    if (acl?.isSuperAdmin !== true) {
      throw forbidden('Forbidden')
    }
    return
  }
  await requireSuperAdmin(ctx)
}

const createTenantRedo = makeCreateRedo<Tenant, SerializedTenant, TenantPayload, Tenant>({
  entityClass: Tenant,
  buildResult: (entity) => entity,
  events: tenantCrudEvents,
  indexer: tenantCrudIndexer,
})

const createTenantCommand: CommandHandler<TenantPayload, Tenant> = {
  id: 'directory.tenants.create',
  replayAuthorization: {
    requireSuperAdmin: true,
    tenantWide: true,
  },
  authorizeReplay: authorizeTenantReplay,
  async execute(rawInput, ctx) {
    await requireSuperAdmin(ctx)
    const { parsed, custom } = parseWithCustomFields(tenantCreateSchema, rawInput)
    const de = (ctx.container.resolve('dataEngine') as DataEngine)

    const tenantId = randomUUID()
    await provisionTenantDek(ctx.container, tenantId)

    const tenant = await de.createOrmEntity({
      entity: Tenant,
      data: {
        id: tenantId,
        name: parsed.name,
        isActive: parsed.isActive ?? true,
      },
    })

    await setCustomFieldsIfAny({
      dataEngine: de,
      entityId: E.directory.tenant,
      recordId: String(tenant.id),
      organizationId: null,
      tenantId: ctx.auth?.tenantId ?? null,
      values: custom,
    })

    const identifiers = {
      id: String(tenant.id),
      organizationId: null,
      tenantId: null,
    }

    await emitCrudSideEffects({
      dataEngine: de,
      action: 'created',
      entity: tenant,
      identifiers,
      events: tenantCrudEvents,
      indexer: tenantCrudIndexer,
    })

    return tenant
  },
  captureAfter: (_input, result) => serializeTenant(result),
  buildLog: async ({ snapshots, result, ctx }) => {
    const { translate } = await resolveTranslations()
    const after = (snapshots.after as SerializedTenant | undefined) ?? serializeTenant(result)
    return {
      actionLabel: translate('directory.audit.tenants.create', 'Create tenant'),
      resourceKind: 'directory.tenant',
      resourceId: String(result.id),
      tenantId: ctx.auth?.tenantId ?? null,
      snapshotAfter: after,
      payload: { undo: { after } },
    }
  },
  redo: async (params) => {
    await authorizeTenantReplay({
      operation: 'redo',
      input: params.input,
      ctx: params.ctx,
      logEntry: params.logEntry,
    })
    return createTenantRedo(params)
  },
}

const updateTenantCommand: CommandHandler<TenantPayload, Tenant> = {
  id: 'directory.tenants.update',
  async prepare(rawInput, ctx) {
    await requireSuperAdmin(ctx)
    const { parsed } = parseWithCustomFields(tenantUpdateSchema, rawInput)
    const em = (ctx.container.resolve('em') as EntityManager)
    const current = await em.findOne(Tenant, { id: parsed.id, deletedAt: null })
    if (!current) throw new CrudHttpError(404, { error: 'Tenant not found' })
    return { before: serializeTenant(current) }
  },
  async execute(rawInput, ctx) {
    await requireSuperAdmin(ctx)
    const { parsed, custom } = parseWithCustomFields(tenantUpdateSchema, rawInput)
    const em = ctx.container.resolve('em') as EntityManager
    await runWithTenantLifecycleInterlock(em, ctx.container, parsed.id, 'update', async () => undefined)
    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    const tenant = await de.updateOrmEntity({
      entity: Tenant,
      where: { id: parsed.id, deletedAt: null } as FilterQuery<Tenant>,
      apply: (entity) => {
        if (parsed.name !== undefined) entity.name = parsed.name
        if (parsed.isActive !== undefined) entity.isActive = parsed.isActive
        entity.updatedAt = new Date()
      },
    })
    if (!tenant) throw new CrudHttpError(404, { error: 'Tenant not found' })

    await setCustomFieldsIfAny({
      dataEngine: de,
      entityId: E.directory.tenant,
      recordId: String(tenant.id),
      organizationId: null,
      tenantId: ctx.auth?.tenantId ?? null,
      values: custom,
    })

    const identifiers = {
      id: String(tenant.id),
      organizationId: null,
      tenantId: null,
    }

    await emitCrudSideEffects({
      dataEngine: de,
      action: 'updated',
      entity: tenant,
      identifiers,
      events: tenantCrudEvents,
      indexer: tenantCrudIndexer,
    })

    return tenant
  },
  captureAfter: (_input, result) => serializeTenant(result),
  buildLog: async ({ result, snapshots, ctx }) => {
    const { translate } = await resolveTranslations()
    const beforeRecord = (snapshots.before ?? null) as Record<string, unknown> | null
    const after = serializeTenant(result)
    const changes = buildChanges(beforeRecord, after as Record<string, unknown>, ['name', 'isActive'])
    return {
      actionLabel: translate('directory.audit.tenants.update', 'Update tenant'),
      resourceKind: 'directory.tenant',
      resourceId: String(result.id),
      changes,
      tenantId: ctx.auth?.tenantId ?? null,
    }
  },
}

const deleteTenantCommand: CommandHandler<{ body: any; query: Record<string, string> }, Tenant> = {
  id: 'directory.tenants.delete',
  replayAuthorization: {
    requireSuperAdmin: true,
    tenantWide: true,
  },
  authorizeReplay: authorizeTenantReplay,
  async prepare(input, ctx) {
    await requireSuperAdmin(ctx)
    const id = requireId(input, 'Tenant id required')
    const em = (ctx.container.resolve('em') as EntityManager)
    const existing = await em.findOne(Tenant, { id, deletedAt: null })
    return existing ? { before: serializeTenant(existing) } : {}
  },
  async execute(rawInput, ctx) {
    await requireSuperAdmin(ctx)
    const id = requireId(rawInput, 'Tenant id required')
    const em = ctx.container.resolve('em') as EntityManager
    await runWithTenantLifecycleInterlock(em, ctx.container, id, 'delete', async () => undefined)
    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    const tenant = await de.deleteOrmEntity({
      entity: Tenant,
      where: { id, deletedAt: null } as FilterQuery<Tenant>,
      soft: true,
      softDeleteField: 'deletedAt',
    })
    if (!tenant) throw new CrudHttpError(404, { error: 'Tenant not found' })

    const identifiers = {
      id: String(id),
      organizationId: null,
      tenantId: null,
    }

    await emitCrudSideEffects({
      dataEngine: de,
      action: 'deleted',
      entity: tenant,
      identifiers,
      events: tenantCrudEvents,
      indexer: tenantCrudIndexer,
    })

    return tenant
  },
  async undo({ logEntry, ctx }) {
    await authorizeTenantReplay({ operation: 'undo', input: {}, ctx, logEntry })
    const payload = extractUndoPayload<TenantUndoPayload>(logEntry)
    const before = payload?.before ?? null
    const id = String(before?.id ?? logEntry?.resourceId ?? '').trim()
    if (!id) throw new CrudHttpError(400, { error: 'Tenant id required' })

    const em = ctx.container.resolve('em') as EntityManager
    const de = ctx.container.resolve('dataEngine') as DataEngine
    const restored = await restoreSoftDeletedTenant(em, ctx.container, id)

    const identifiers = {
      id: String(restored.id),
      organizationId: null,
      tenantId: null,
    }

    await emitCrudUndoSideEffects({
      dataEngine: de,
      action: 'updated',
      entity: restored,
      identifiers,
      events: tenantCrudEvents,
      indexer: tenantCrudIndexer,
    })
  },
  buildLog: async ({ snapshots, input, ctx }) => {
    const { translate } = await resolveTranslations()
    const beforeSnapshot = (snapshots.before ?? null) as SerializedTenant | null
    const id = String(input?.body?.id ?? input?.query?.id ?? '')
    const fallbackId = beforeSnapshot?.id ?? null
    return {
      actionLabel: translate('directory.audit.tenants.delete', 'Delete tenant'),
      resourceKind: 'directory.tenant',
      resourceId: id || fallbackId || null,
      snapshotBefore: beforeSnapshot ?? null,
      payload: beforeSnapshot ? { undo: { before: beforeSnapshot } } : undefined,
      tenantId: ctx.auth?.tenantId ?? null,
    }
  },
}

const restoreTenantCommand: CommandHandler<TenantPayload, Tenant> = {
  id: 'directory.tenants.restore',
  async prepare(rawInput, ctx) {
    await requireSuperAdmin(ctx)
    const id = requireId(rawInput, 'Tenant id required')
    const em = ctx.container.resolve('em') as EntityManager
    const existing = await em.findOne(Tenant, { id })
    if (!existing) throw new CrudHttpError(404, { error: 'Tenant not found' })
    return { before: serializeTenant(existing) }
  },
  async execute(rawInput, ctx) {
    await requireSuperAdmin(ctx)
    const id = requireId(rawInput, 'Tenant id required')
    const em = ctx.container.resolve('em') as EntityManager
    const de = ctx.container.resolve('dataEngine') as DataEngine
    const restored = await restoreSoftDeletedTenant(em, ctx.container, id)

    const identifiers = {
      id: String(restored.id),
      organizationId: null,
      tenantId: null,
    }

    await emitCrudSideEffects({
      dataEngine: de,
      action: 'updated',
      entity: restored,
      identifiers,
      events: tenantCrudEvents,
      indexer: tenantCrudIndexer,
    })

    return restored
  },
  captureAfter: (_input, result) => serializeTenant(result),
  buildLog: async ({ snapshots, result, ctx }) => {
    const { translate } = await resolveTranslations()
    const beforeRecord = (snapshots.before ?? null) as Record<string, unknown> | null
    const after = serializeTenant(result)
    const changes = buildChanges(beforeRecord, after as Record<string, unknown>, ['deletedAt', 'isActive'])
    return {
      actionLabel: translate('directory.audit.tenants.restore', 'Restore tenant'),
      resourceKind: 'directory.tenant',
      resourceId: String(result.id),
      changes,
      snapshotBefore: beforeRecord ?? null,
      snapshotAfter: after,
      tenantId: ctx.auth?.tenantId ?? null,
    }
  },
}

registerCommand(createTenantCommand)
registerCommand(updateTenantCommand)
registerCommand(deleteTenantCommand)
registerCommand(restoreTenantCommand)
