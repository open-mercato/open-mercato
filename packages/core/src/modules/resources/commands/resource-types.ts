import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { buildChanges, emitCrudSideEffects, emitCrudUndoSideEffects, parseWithCustomFields, setCustomFieldsIfAny } from '@open-mercato/shared/lib/commands/helpers'
import { buildCustomFieldResetMap, diffCustomFieldChanges, loadCustomFieldSnapshot, type CustomFieldSnapshot } from '@open-mercato/shared/lib/commands/customFieldSnapshots'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import type { CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import { ResourcesResource, ResourcesResourceType } from '../data/entities'
import {
  resourcesResourceTypeCreateSchema,
  resourcesResourceTypeUpdateSchema,
  type ResourcesResourceTypeCreateInput,
  type ResourcesResourceTypeUpdateInput,
} from '../data/validators'
import { resourcesResourceTypeCrudEvents } from '../lib/crud'
import { lockResourceType } from '../lib/resourceTypeLock'
import { makeCreateRedo } from '@open-mercato/shared/lib/commands/redo'
import { ensureResourceScope, findResourceRecord, requireResourceRecordId, extractUndoPayload } from './shared'
import { E } from '#generated/entities.ids.generated'

const resourceTypeCrudIndexer: CrudIndexerConfig<ResourcesResourceType> = {
  entityType: E.resources.resources_resource_type,
}

type ResourceTypeSnapshot = {
  id: string
  tenantId: string
  organizationId: string
  name: string
  description: string | null
  appearanceIcon: string | null
  appearanceColor: string | null
  deletedAt: string | null
}

type ResourceTypeUndoPayload = {
  before?: ResourceTypeSnapshot | null
  after?: ResourceTypeSnapshot | null
  customBefore?: CustomFieldSnapshot | null
  customAfter?: CustomFieldSnapshot | null
}

async function loadResourceTypeSnapshot(em: EntityManager, ctx: CommandRuntimeContext, id: string): Promise<ResourceTypeSnapshot | null> {
  const resourceType = await findResourceRecord(em, ResourcesResourceType, ctx, id, { live: true })
  if (!resourceType) return null
  return {
    id: resourceType.id,
    tenantId: resourceType.tenantId,
    organizationId: resourceType.organizationId,
    name: resourceType.name,
    description: resourceType.description ?? null,
    appearanceIcon: resourceType.appearanceIcon ?? null,
    appearanceColor: resourceType.appearanceColor ?? null,
    deletedAt: resourceType.deletedAt ? resourceType.deletedAt.toISOString() : null,
  }
}

async function loadResourceTypeCustomSnapshot(em: EntityManager, snapshot: ResourceTypeSnapshot): Promise<CustomFieldSnapshot> {
  return loadCustomFieldSnapshot(em, {
    entityId: E.resources.resources_resource_type,
    recordId: snapshot.id,
    tenantId: snapshot.tenantId,
    organizationId: snapshot.organizationId,
  })
}

async function assertNoAssignedResources(
  em: EntityManager,
  resourceType: ResourcesResourceType,
  status: 400 | 409,
): Promise<void> {
  const assignedCount = await em.count(ResourcesResource, {
    resourceTypeId: resourceType.id,
    deletedAt: null,
    tenantId: resourceType.tenantId,
    organizationId: resourceType.organizationId,
  })
  if (assignedCount === 0) return
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(status, {
    error: translate('resources.resourceTypes.errors.deleteAssigned', 'Resource type has assigned resources.'),
    code: 'resources.resourceTypes.errors.deleteAssigned',
  })
}

const createResourceTypeCommand: CommandHandler<ResourcesResourceTypeCreateInput, { resourceTypeId: string }> = {
  id: 'resources.resourceTypes.create',
  replayAuthorization: { features: ['resources.manage_resources'] },
  async execute(rawInput, ctx) {
    const { parsed, custom } = parseWithCustomFields(resourcesResourceTypeCreateSchema, rawInput)
    await ensureResourceScope(ctx, parsed)

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const now = new Date()
    const record = em.create(ResourcesResourceType, {
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
      name: parsed.name,
      description: parsed.description ?? null,
      appearanceIcon: parsed.appearanceIcon ?? null,
      appearanceColor: parsed.appearanceColor ?? null,
      createdAt: now,
      updatedAt: now,
    })
    em.persist(record)
    const dataEngine = ctx.container.resolve<DataEngine>('dataEngine')
    await withAtomicFlush(em, [
      () => undefined,
      async () => {
        await setCustomFieldsIfAny({
          dataEngine,
          transactionalEm: em,
          entityId: E.resources.resources_resource_type,
          recordId: record.id,
          tenantId: record.tenantId,
          organizationId: record.organizationId,
          values: custom,
        })
      },
    ], { transaction: true })

    await emitCrudSideEffects({
      dataEngine,
      action: 'created',
      entity: record,
      identifiers: {
        id: record.id,
        organizationId: record.organizationId,
        tenantId: record.tenantId,
      },
      events: resourcesResourceTypeCrudEvents,
      indexer: resourceTypeCrudIndexer,
    })
    return { resourceTypeId: record.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const snapshot = await loadResourceTypeSnapshot(em, ctx, result.resourceTypeId)
    if (!snapshot) return null
    const custom = await loadResourceTypeCustomSnapshot(em, snapshot)
    return { snapshot, custom }
  },
  buildLog: async ({ result, ctx }) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const snapshot = await loadResourceTypeSnapshot(em, ctx, result.resourceTypeId)
    if (!snapshot) return null
    const custom = await loadResourceTypeCustomSnapshot(em, snapshot)
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('resources.audit.resourceTypes.create', 'Create resource type'),
      resourceKind: 'resources.resourceType',
      resourceId: snapshot.id,
      tenantId: snapshot.tenantId,
      organizationId: snapshot.organizationId,
      snapshotAfter: snapshot,
      payload: {
        undo: {
          after: snapshot,
          customAfter: custom,
        } satisfies ResourceTypeUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<ResourceTypeUndoPayload>(logEntry)
    const after = payload?.after
    if (!after) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const resourceType = await findResourceRecord(em, ResourcesResourceType, ctx, after.id, { snapshot: after })
    if (resourceType) {
      let deleted = false
      await withAtomicFlush(em, [
        async () => {
          await lockResourceType(em, resourceType.id)
          const isLive = await em.count(ResourcesResourceType, {
            id: resourceType.id,
            tenantId: resourceType.tenantId,
            organizationId: resourceType.organizationId,
            deletedAt: null,
          }) > 0
          if (!isLive) return
          await assertNoAssignedResources(em, resourceType, 409)
          resourceType.deletedAt = new Date()
          resourceType.updatedAt = new Date()
          deleted = true
        },
      ], { transaction: true })
      if (!deleted) return

      const dataEngine = (ctx.container.resolve('dataEngine') as DataEngine)
      await emitCrudUndoSideEffects({
        dataEngine,
        action: 'deleted',
        entity: resourceType,
        identifiers: {
          id: resourceType.id,
          organizationId: resourceType.organizationId,
          tenantId: resourceType.tenantId,
        },
        events: resourcesResourceTypeCrudEvents,
      indexer: resourceTypeCrudIndexer,
      })
    }
  },
  redo: makeCreateRedo<ResourcesResourceType, ResourceTypeSnapshot, ResourcesResourceTypeCreateInput, { resourceTypeId: string }>({
    entityClass: ResourcesResourceType,
    transaction: true,
    findRow: ({ em, ctx, id, snapshot }) => findResourceRecord(em, ResourcesResourceType, ctx, id, { snapshot }),
    buildResult: (entity) => ({ resourceTypeId: entity.id }),
    events: resourcesResourceTypeCrudEvents,
    indexer: resourceTypeCrudIndexer,
    afterRestore: async ({ em, ctx, entity, logEntry }) => {
      const payload = extractUndoPayload<ResourceTypeUndoPayload>(logEntry)
      if (!payload?.customAfter) return
      const dataEngine = (ctx.container.resolve('dataEngine') as DataEngine)
      const reset = buildCustomFieldResetMap(payload.customAfter, undefined)
      await setCustomFieldsIfAny({
        dataEngine,
        entityId: E.resources.resources_resource_type,
        transactionalEm: em,
        recordId: entity.id,
        tenantId: entity.tenantId,
        organizationId: entity.organizationId,
        values: reset,
      })
    },
  }),
}

const updateResourceTypeCommand: CommandHandler<ResourcesResourceTypeUpdateInput, { resourceTypeId: string }> = {
  id: 'resources.resourceTypes.update',
  replayAuthorization: { features: ['resources.manage_resources'] },
  async prepare(rawInput, ctx) {
    const { parsed } = parseWithCustomFields(resourcesResourceTypeUpdateSchema, rawInput)
    const em = (ctx.container.resolve('em') as EntityManager)
    const snapshot = await loadResourceTypeSnapshot(em, ctx, parsed.id)
    if (!snapshot) return {}
    const custom = await loadResourceTypeCustomSnapshot(em, snapshot)
    return { before: snapshot, customBefore: custom }
  },
  async execute(rawInput, ctx) {
    const { parsed, custom } = parseWithCustomFields(resourcesResourceTypeUpdateSchema, rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const record = await findResourceRecord(em, ResourcesResourceType, ctx, parsed.id, { live: true })
    const { translate } = await resolveTranslations()
    const notFoundMsg = translate('resources.resourceTypes.errors.notFound', 'Resource type not found.')
    if (!record) throw new CrudHttpError(404, { error: notFoundMsg })

    if (parsed.name !== undefined) record.name = parsed.name
    if (parsed.description !== undefined) record.description = parsed.description ?? null
    if (parsed.appearanceIcon !== undefined) record.appearanceIcon = parsed.appearanceIcon ?? null
    if (parsed.appearanceColor !== undefined) record.appearanceColor = parsed.appearanceColor ?? null
    record.updatedAt = new Date()

    const dataEngine = ctx.container.resolve<DataEngine>('dataEngine')
    await withAtomicFlush(em, [
      () => undefined,
      async () => {
        await setCustomFieldsIfAny({
          dataEngine,
          transactionalEm: em,
          entityId: E.resources.resources_resource_type,
          recordId: record.id,
          tenantId: record.tenantId,
          organizationId: record.organizationId,
          values: custom,
        })
      },
    ], { transaction: true })

    await emitCrudSideEffects({
      dataEngine,
      action: 'updated',
      entity: record,
      identifiers: {
        id: record.id,
        organizationId: record.organizationId,
        tenantId: record.tenantId,
      },
      events: resourcesResourceTypeCrudEvents,
      indexer: resourceTypeCrudIndexer,
    })
    return { resourceTypeId: record.id }
  },
  buildLog: async ({ snapshots, ctx }) => {
    const before = snapshots.before as ResourceTypeSnapshot | undefined
    if (!before) return null
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const after = await loadResourceTypeSnapshot(em, ctx, before.id)
    if (!after) return null
    const customBefore = (snapshots as { customBefore?: CustomFieldSnapshot | null }).customBefore ?? undefined
    const customAfter = await loadResourceTypeCustomSnapshot(em, after)
    const changes = buildChanges(before as unknown as Record<string, unknown>, after as unknown as Record<string, unknown>, [
      'name',
      'description',
      'appearanceIcon',
      'appearanceColor',
      'deletedAt',
    ])
    const customChanges = diffCustomFieldChanges(customBefore, customAfter)
    if (Object.keys(customChanges).length) {
      changes.customFields = { from: customBefore ?? null, to: customAfter ?? null }
    }
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('resources.audit.resourceTypes.update', 'Update resource type'),
      resourceKind: 'resources.resourceType',
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      snapshotAfter: after,
      changes,
      payload: {
        undo: {
          before,
          after,
          customBefore: customBefore ?? null,
          customAfter,
        } satisfies ResourceTypeUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<ResourceTypeUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const resourceType = await findResourceRecord(em, ResourcesResourceType, ctx, before.id, { snapshot: before })
    if (!resourceType) return
    resourceType.name = before.name
    resourceType.description = before.description ?? null
    resourceType.appearanceIcon = before.appearanceIcon ?? null
    resourceType.appearanceColor = before.appearanceColor ?? null
    resourceType.deletedAt = before.deletedAt ? new Date(before.deletedAt) : null
    resourceType.updatedAt = new Date()
    const dataEngine = ctx.container.resolve<DataEngine>('dataEngine')
    await withAtomicFlush(em, [
      () => undefined,
      async () => {
        if (payload.customBefore || payload.customAfter) {
          const currentCustom = await loadCustomFieldSnapshot(em, {
            entityId: E.resources.resources_resource_type,
            recordId: resourceType.id,
            tenantId: resourceType.tenantId,
            organizationId: resourceType.organizationId,
          })
          const reset = buildCustomFieldResetMap(payload.customBefore ?? undefined, currentCustom ?? undefined)
          await setCustomFieldsIfAny({
            dataEngine,
            transactionalEm: em,
            entityId: E.resources.resources_resource_type,
            recordId: resourceType.id,
            tenantId: resourceType.tenantId,
            organizationId: resourceType.organizationId,
            values: reset,
          })
        }
      },
    ], { transaction: true })

    await emitCrudUndoSideEffects({
      dataEngine,
      action: 'updated',
      entity: resourceType,
      identifiers: {
        id: resourceType.id,
        organizationId: resourceType.organizationId,
        tenantId: resourceType.tenantId,
      },
      events: resourcesResourceTypeCrudEvents,
      indexer: resourceTypeCrudIndexer,
    })
  },
}

const deleteResourceTypeCommand: CommandHandler<{ id?: string }, { resourceTypeId: string }> = {
  id: 'resources.resourceTypes.delete',
  replayAuthorization: { features: ['resources.manage_resources'] },
  async prepare(input, ctx) {
    const id = await requireResourceRecordId(input)
    const em = (ctx.container.resolve('em') as EntityManager)
    const snapshot = await loadResourceTypeSnapshot(em, ctx, id)
    if (!snapshot) return {}
    const custom = await loadResourceTypeCustomSnapshot(em, snapshot)
    return { before: snapshot, customBefore: custom }
  },
  async execute(input, ctx) {
    const id = await requireResourceRecordId(input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const record = await findResourceRecord(em, ResourcesResourceType, ctx, id, { live: true })
    const { translate } = await resolveTranslations()
    const notFoundMsg = translate('resources.resourceTypes.errors.notFound', 'Resource type not found.')
    if (!record) throw new CrudHttpError(404, { error: notFoundMsg })
    await withAtomicFlush(em, [
      async () => {
        await lockResourceType(em, record.id)
        await assertNoAssignedResources(em, record, 400)
        record.deletedAt = new Date()
        record.updatedAt = new Date()
      },
    ], { transaction: true })

    const dataEngine = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudSideEffects({
      dataEngine,
      action: 'deleted',
      entity: record,
      identifiers: {
        id: record.id,
        organizationId: record.organizationId,
        tenantId: record.tenantId,
      },
      events: resourcesResourceTypeCrudEvents,
      indexer: resourceTypeCrudIndexer,
    })
    return { resourceTypeId: record.id }
  },
  buildLog: async ({ snapshots }) => {
    const before = snapshots.before as ResourceTypeSnapshot | undefined
    if (!before) return null
    const customBefore = (snapshots as { customBefore?: CustomFieldSnapshot | null }).customBefore ?? undefined
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('resources.audit.resourceTypes.delete', 'Delete resource type'),
      resourceKind: 'resources.resourceType',
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      payload: {
        undo: {
          before,
          customBefore: customBefore ?? null,
        } satisfies ResourceTypeUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<ResourceTypeUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let resourceType = await findResourceRecord(em, ResourcesResourceType, ctx, before.id, { snapshot: before })
    if (!resourceType) {
      resourceType = em.create(ResourcesResourceType, {
        id: before.id,
        tenantId: before.tenantId,
        organizationId: before.organizationId,
        name: before.name,
        description: before.description ?? null,
        appearanceIcon: before.appearanceIcon ?? null,
        appearanceColor: before.appearanceColor ?? null,
        deletedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      em.persist(resourceType)
    } else {
      resourceType.name = before.name
      resourceType.description = before.description ?? null
      resourceType.appearanceIcon = before.appearanceIcon ?? null
      resourceType.appearanceColor = before.appearanceColor ?? null
      resourceType.deletedAt = null
      resourceType.updatedAt = new Date()
    }
    const dataEngine = ctx.container.resolve<DataEngine>('dataEngine')
    await withAtomicFlush(em, [
      () => undefined,
      async () => {
        if (payload.customBefore) {
          const reset = buildCustomFieldResetMap(payload.customBefore, undefined)
          await setCustomFieldsIfAny({
            dataEngine,
            transactionalEm: em,
            entityId: E.resources.resources_resource_type,
            recordId: resourceType.id,
            tenantId: resourceType.tenantId,
            organizationId: resourceType.organizationId,
            values: reset,
          })
        }
      },
    ], { transaction: true })

    await emitCrudUndoSideEffects({
      dataEngine,
      action: 'created',
      entity: resourceType,
      identifiers: {
        id: resourceType.id,
        organizationId: resourceType.organizationId,
        tenantId: resourceType.tenantId,
      },
      events: resourcesResourceTypeCrudEvents,
      indexer: resourceTypeCrudIndexer,
    })
  },
}

registerCommand(createResourceTypeCommand)
registerCommand(updateResourceTypeCommand)
registerCommand(deleteResourceTypeCommand)
