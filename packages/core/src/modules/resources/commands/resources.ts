import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { buildChanges, emitCrudSideEffects, emitCrudUndoSideEffects, parseWithCustomFields, setCustomFieldsIfAny } from '@open-mercato/shared/lib/commands/helpers'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { buildCustomFieldResetMap, diffCustomFieldChanges, loadCustomFieldSnapshot, type CustomFieldSnapshot } from '@open-mercato/shared/lib/commands/customFieldSnapshots'
import { resolveRedoSnapshot } from '@open-mercato/shared/lib/commands/redo'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import { Dictionary, DictionaryEntry } from '@open-mercato/core/modules/dictionaries/data/entities'
import { ResourcesResource, ResourcesResourceTag, ResourcesResourceTagAssignment, ResourcesResourceType } from '../data/entities'
import {
  resourcesResourceCreateSchema,
  resourcesResourceUpdateSchema,
  type ResourcesResourceCreateInput,
  type ResourcesResourceUpdateInput,
} from '../data/validators'
import { resourcesResourceCrudEvents } from '../lib/crud'
import { lockResourceType } from '../lib/resourceTypeLock'
import { ensureResourceScope, findResourceRecord, requireResourceRecordId, extractUndoPayload } from './shared'
import { RESOURCES_CAPACITY_UNIT_DICTIONARY_KEY } from '../lib/capacityUnits'
import { isDictionariesModuleEnabled } from '../lib/optionalModules'
import { E } from '#generated/entities.ids.generated'

const resourceCrudIndexer: CrudIndexerConfig<ResourcesResource> = {
  entityType: E.resources.resources_resource,
}

type CapacityUnitSnapshot = {
  value: string
  name: string
  color: string | null
  icon: string | null
}

type ResourceSnapshot = {
  id: string
  tenantId: string
  organizationId: string
  name: string
  description: string | null
  resourceTypeId: string | null
  capacity: number | null
  capacityUnitValue: string | null
  capacityUnitName: string | null
  capacityUnitColor: string | null
  capacityUnitIcon: string | null
  appearanceIcon: string | null
  appearanceColor: string | null
  isActive: boolean
  availabilityRuleSetId: string | null
  customFieldsetCode: string | null
  tags: string[]
  deletedAt: string | null
  customFields?: CustomFieldSnapshot | null
}

type ResourceUndoPayload = {
  before?: ResourceSnapshot | null
  after?: ResourceSnapshot | null
  customBefore?: CustomFieldSnapshot | null
  customAfter?: CustomFieldSnapshot | null
}

async function resolveCapacityUnit(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  rawValue: string,
): Promise<CapacityUnitSnapshot> {
  const trimmed = rawValue.trim()
  if (!trimmed) {
    throw new CrudHttpError(400, { error: 'Capacity unit is required.' })
  }
  const dictionary = isDictionariesModuleEnabled() && (!hasEnabledModulesRegistry() || isModuleEnabled('dictionaries')) && await findOneWithDecryption(
    em,
    Dictionary,
    {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      key: RESOURCES_CAPACITY_UNIT_DICTIONARY_KEY,
      deletedAt: null,
      isActive: true,
    },
    undefined,
    scope,
  )
  if (!dictionary) {
    throw new CrudHttpError(400, { error: 'Capacity unit dictionary is not configured.' })
  }
  const normalizedValue = trimmed.toLowerCase()
  const entry = await findOneWithDecryption(
    em,
    DictionaryEntry,
    {
      dictionary,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      normalizedValue,
    },
    { populate: ['dictionary'] },
    scope,
  )
  if (!entry) {
    throw new CrudHttpError(400, { error: 'Capacity unit not found.' })
  }
  return {
    value: entry.value,
    name: entry.label?.trim().length ? entry.label : entry.value,
    color: entry.color ?? null,
    icon: entry.icon ?? null,
  }
}

function normalizeTagIds(tags?: Array<string | null | undefined>): string[] {
  if (!Array.isArray(tags)) return []
  const set = new Set<string>()
  tags.forEach((id) => {
    if (typeof id === 'string' && id.trim().length > 0) set.add(id.trim())
  })
  return Array.from(set)
}

async function loadResourceSnapshot(em: EntityManager, ctx: CommandRuntimeContext, id: string): Promise<ResourceSnapshot | null> {
  const resource = await findResourceRecord(em, ResourcesResource, ctx, id, { live: true })
  if (!resource) return null
  const scope = { tenantId: resource.tenantId, organizationId: resource.organizationId }
  const assignments = await findWithDecryption(
    em, ResourcesResourceTagAssignment,
    { resource: resource.id, ...scope },
    undefined, scope,
  )
  const tags = assignments
    .map((assignment) => (assignment.tag as ResourcesResourceTag | undefined)?.id ?? null)
    .filter((tagId): tagId is string => typeof tagId === 'string' && tagId.length > 0)
    .sort((a, b) => a.localeCompare(b))
  return {
    id: resource.id,
    tenantId: resource.tenantId,
    organizationId: resource.organizationId,
    name: resource.name,
    description: resource.description ?? null,
    resourceTypeId: resource.resourceTypeId ?? null,
    capacity: resource.capacity ?? null,
    capacityUnitValue: resource.capacityUnitValue ?? null,
    capacityUnitName: resource.capacityUnitName ?? null,
    capacityUnitColor: resource.capacityUnitColor ?? null,
    capacityUnitIcon: resource.capacityUnitIcon ?? null,
    appearanceIcon: resource.appearanceIcon ?? null,
    appearanceColor: resource.appearanceColor ?? null,
    isActive: resource.isActive,
    availabilityRuleSetId: resource.availabilityRuleSetId ?? null,
    customFieldsetCode: resource.customFieldsetCode ?? null,
    tags,
    deletedAt: resource.deletedAt ? resource.deletedAt.toISOString() : null,
  }
}

async function loadResourceCustomSnapshot(em: EntityManager, snapshot: ResourceSnapshot): Promise<CustomFieldSnapshot> {
  return loadCustomFieldSnapshot(em, {
    entityId: E.resources.resources_resource,
    recordId: snapshot.id,
    tenantId: snapshot.tenantId,
    organizationId: snapshot.organizationId,
  })
}

async function syncResourcesResourceTags(em: EntityManager, params: {
  resourceId: string
  organizationId: string
  tenantId: string
  tagIds?: Array<string | null | undefined> | null
  ignoreMissing?: boolean
}) {
  if (params.tagIds === undefined) return
  const tagIds = normalizeTagIds(params.tagIds ?? [])
  if (tagIds.length === 0) {
    await em.nativeDelete(ResourcesResourceTagAssignment, { resource: params.resourceId, tenantId: params.tenantId, organizationId: params.organizationId })
    return
  }
  const tagsInScope = await findWithDecryption(em, ResourcesResourceTag, {
    id: { $in: tagIds },
    organizationId: params.organizationId,
    tenantId: params.tenantId,
  }, undefined, { tenantId: params.tenantId, organizationId: params.organizationId })
  if (!params.ignoreMissing && tagsInScope.length !== tagIds.length) {
    throw new CrudHttpError(400, { error: 'One or more tags not found for this scope' })
  }
  const byId = new Map(tagsInScope.map((tag) => [tag.id, tag]))
  await em.nativeDelete(ResourcesResourceTagAssignment, { resource: params.resourceId, tenantId: params.tenantId, organizationId: params.organizationId })
  const resource = em.getReference(ResourcesResource, params.resourceId)
  for (const tagId of tagIds) {
    const tag = byId.get(tagId)
    if (!tag) continue
    const assignment = em.create(ResourcesResourceTagAssignment, {
      organizationId: params.organizationId,
      tenantId: params.tenantId,
      resource,
      tag,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    em.persist(assignment)
  }
}

type ResourceScope = { tenantId: string; organizationId: string }

async function assertRuleSetAssignable(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  scope: ResourceScope,
  id: string | null | undefined,
) {
  if (!id) return
  const exists = tryResolve<(em: EntityManager, scope: ResourceScope, id: string) => Promise<boolean>>(
    ctx.container, 'plannerRuleSetExists',
  )
  if (!exists || !await exists(em, { tenantId: scope.tenantId, organizationId: scope.organizationId }, id)) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(400, { error: translate('resources.resources.errors.ruleSetUnavailable', 'This availability rule set is unavailable.') })
  }
}

async function countResourceTypes(
  em: EntityManager,
  resourceTypeId: string,
  scope: ResourceScope,
  state: 'live' | 'deleted',
): Promise<number> {
  return em.count(ResourcesResourceType, {
    id: resourceTypeId,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    deletedAt: state === 'live' ? null : { $ne: null },
  })
}

async function assertResourceTypeAssignable(
  em: EntityManager,
  resourceTypeId: string | null | undefined,
  scope: ResourceScope,
): Promise<void> {
  if (!resourceTypeId) return
  await lockResourceType(em, resourceTypeId)
  if (await countResourceTypes(em, resourceTypeId, scope, 'live') > 0) return
  throw await resourceTypeUnavailableError(400)
}

async function resourceTypeUnavailableError(status: 400 | 409): Promise<CrudHttpError> {
  const { translate } = await resolveTranslations()
  return new CrudHttpError(status, {
    error: translate('resources.resources.errors.resourceTypeUnavailable', 'The selected resource type is no longer available.'),
    code: 'resources.resources.errors.resourceTypeUnavailable',
  })
}

async function assertResourceTypeRestorable(
  em: EntityManager,
  record: ResourcesResource | null,
  resourceTypeId: string | null | undefined,
  scope: ResourceScope,
): Promise<void> {
  if (!resourceTypeId) return
  await lockResourceType(em, resourceTypeId)
  if (record && await em.count(ResourcesResource, {
    id: record.id,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    resourceTypeId,
    deletedAt: null,
  }) > 0) return
  if (await countResourceTypes(em, resourceTypeId, scope, 'live') > 0) return
  if (await countResourceTypes(em, resourceTypeId, scope, 'deleted') === 0) {
    throw await resourceTypeUnavailableError(409)
  }
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(409, {
    error: translate(
      'resources.resources.errors.resourceTypeDeleted',
      'This would put the resource on a deleted resource type. Restore the resource type first.',
    ),
    code: 'resources.resources.errors.resourceTypeDeleted',
  })
}

const createResourceCommand: CommandHandler<ResourcesResourceCreateInput, { resourceId: string }> = {
  id: 'resources.resources.create',
  replayAuthorization: { features: ['resources.manage_resources'] },
  async execute(rawInput, ctx) {
    const { parsed, custom } = parseWithCustomFields(resourcesResourceCreateSchema, rawInput)
    await ensureResourceScope(ctx, parsed)

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const now = new Date()
    const unitValue =
      typeof parsed.capacityUnitValue === 'string' ? parsed.capacityUnitValue.trim() : ''
    const unitSnapshot = unitValue
      ? await resolveCapacityUnit(em, { tenantId: parsed.tenantId, organizationId: parsed.organizationId }, unitValue)
      : null
    const record = em.create(ResourcesResource, {
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
      name: parsed.name,
      description: parsed.description ?? null,
      resourceTypeId: parsed.resourceTypeId ?? null,
      capacity: parsed.capacity ?? null,
      capacityUnitValue: unitSnapshot?.value ?? null,
      capacityUnitName: unitSnapshot?.name ?? null,
      capacityUnitColor: unitSnapshot?.color ?? null,
      capacityUnitIcon: unitSnapshot?.icon ?? null,
      appearanceIcon: parsed.appearanceIcon ?? null,
      appearanceColor: parsed.appearanceColor ?? null,
      isActive: parsed.isActive ?? true,
      availabilityRuleSetId: parsed.availabilityRuleSetId ?? null,
      customFieldsetCode: parsed.customFieldsetCode ?? null,
      createdAt: now,
      updatedAt: now,
    })
    const dataEngine = ctx.container.resolve<DataEngine>('dataEngine')
    await withAtomicFlush(em, [
      async () => {
        await assertResourceTypeAssignable(em, parsed.resourceTypeId, parsed)
        await assertRuleSetAssignable(em, ctx, parsed, parsed.availabilityRuleSetId)
        em.persist(record)
        await em.flush()
      },
      () => syncResourcesResourceTags(em, {
        resourceId: record.id,
        organizationId: record.organizationId,
        tenantId: record.tenantId,
        tagIds: parsed.tags,
      }),
      async () => {
        await setCustomFieldsIfAny({
          dataEngine,
          transactionalEm: em,
          entityId: E.resources.resources_resource,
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
      events: resourcesResourceCrudEvents,
      indexer: resourceCrudIndexer,
    })
    return { resourceId: record.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const snapshot = await loadResourceSnapshot(em, ctx, result.resourceId)
    if (!snapshot) return null
    const custom = await loadResourceCustomSnapshot(em, snapshot)
    return { snapshot, custom }
  },
  buildLog: async ({ result, ctx }) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const snapshot = await loadResourceSnapshot(em, ctx, result?.resourceId ?? '')
    if (!snapshot) return null
    const custom = await loadResourceCustomSnapshot(em, snapshot)
    const snapshotWithCustom: ResourceSnapshot = custom
      ? { ...snapshot, customFields: custom }
      : snapshot
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('resources.audit.resources.create', 'Create resource'),
      resourceKind: 'resources.resource',
      resourceId: snapshotWithCustom.id,
      tenantId: snapshotWithCustom.tenantId,
      organizationId: snapshotWithCustom.organizationId,
      snapshotAfter: snapshotWithCustom,
      payload: {
        undo: {
          after: snapshotWithCustom,
          customAfter: custom,
        } satisfies ResourceUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<ResourceUndoPayload>(logEntry)
    const after = payload?.after
    if (!after) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const record = await findResourceRecord(em, ResourcesResource, ctx, after.id, { snapshot: after })
    if (record) {
      record.deletedAt = new Date()
      record.updatedAt = new Date()
      await em.flush()

      const dataEngine = (ctx.container.resolve('dataEngine') as DataEngine)
      await emitCrudUndoSideEffects({
        dataEngine,
        action: 'deleted',
        entity: record,
        identifiers: {
          id: record.id,
          organizationId: record.organizationId,
          tenantId: record.tenantId,
        },
        events: resourcesResourceCrudEvents,
      indexer: resourceCrudIndexer,
      })
    }
  },
  redo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<ResourceUndoPayload>(logEntry)
    const after = resolveRedoSnapshot<ResourceSnapshot>(logEntry)
    if (!after) {
      throw new CrudHttpError(400, { error: '[internal] redo snapshot unavailable for resource create' })
    }
    const fallbackCustomAfter = (after as ResourceSnapshot).customFields ?? null
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let record = await findResourceRecord(em, ResourcesResource, ctx, after.id, { snapshot: after })
    const dataEngine = ctx.container.resolve<DataEngine>('dataEngine')
    await withAtomicFlush(em, [
      async () => {
        await assertResourceTypeRestorable(em, record, after.resourceTypeId, after)
        await assertRuleSetAssignable(em, ctx, after, after.availabilityRuleSetId)
        if (!record) {
          record = em.create(ResourcesResource, {
            id: after.id,
            tenantId: after.tenantId,
            organizationId: after.organizationId,
            name: after.name,
            description: after.description ?? null,
            resourceTypeId: after.resourceTypeId ?? null,
            capacity: after.capacity ?? null,
            capacityUnitValue: after.capacityUnitValue ?? null,
            capacityUnitName: after.capacityUnitName ?? null,
            capacityUnitColor: after.capacityUnitColor ?? null,
            capacityUnitIcon: after.capacityUnitIcon ?? null,
            appearanceIcon: after.appearanceIcon ?? null,
            appearanceColor: after.appearanceColor ?? null,
            isActive: after.isActive,
            availabilityRuleSetId: after.availabilityRuleSetId ?? null,
            customFieldsetCode: after.customFieldsetCode ?? null,
            deletedAt: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          })
          em.persist(record)
        } else {
          record.name = after.name
          record.description = after.description ?? null
          record.resourceTypeId = after.resourceTypeId ?? null
          record.capacity = after.capacity ?? null
          record.capacityUnitValue = after.capacityUnitValue ?? null
          record.capacityUnitName = after.capacityUnitName ?? null
          record.capacityUnitColor = after.capacityUnitColor ?? null
          record.capacityUnitIcon = after.capacityUnitIcon ?? null
          record.appearanceIcon = after.appearanceIcon ?? null
          record.appearanceColor = after.appearanceColor ?? null
          record.isActive = after.isActive
          record.availabilityRuleSetId = after.availabilityRuleSetId ?? null
          record.customFieldsetCode = after.customFieldsetCode ?? null
          record.deletedAt = null
          record.updatedAt = new Date()
        }
        await em.flush()
      },
      () => syncResourcesResourceTags(em, {
        resourceId: (record as ResourcesResource).id,
        organizationId: (record as ResourcesResource).organizationId,
        tenantId: (record as ResourcesResource).tenantId,
        tagIds: after.tags,
        ignoreMissing: true,
      }),
      async () => {
        if (!record) return
        const customAfter = payload?.customAfter ?? fallbackCustomAfter ?? undefined
        if (customAfter) {
          const reset = buildCustomFieldResetMap(customAfter, undefined)
          await setCustomFieldsIfAny({
            dataEngine,
            transactionalEm: em,
            entityId: E.resources.resources_resource,
            recordId: record.id,
            tenantId: record.tenantId,
            organizationId: record.organizationId,
            values: reset,
          })
        }
      },
    ], { transaction: true })
    const resolvedRecord = record as ResourcesResource

    await emitCrudSideEffects({
      dataEngine,
      action: 'created',
      entity: resolvedRecord,
      identifiers: {
        id: resolvedRecord.id,
        organizationId: resolvedRecord.organizationId,
        tenantId: resolvedRecord.tenantId,
      },
      events: resourcesResourceCrudEvents,
      indexer: resourceCrudIndexer,
    })
    return { resourceId: resolvedRecord.id }
  },
}

const updateResourceCommand: CommandHandler<ResourcesResourceUpdateInput, { resourceId: string; updatedAt: string }> = {
  id: 'resources.resources.update',
  replayAuthorization: { features: ['resources.manage_resources'] },
  async prepare(rawInput, ctx) {
    const { parsed } = parseWithCustomFields(resourcesResourceUpdateSchema, rawInput)
    const em = (ctx.container.resolve('em') as EntityManager)
    const snapshot = await loadResourceSnapshot(em, ctx, parsed.id)
    if (!snapshot) return {}
    const custom = await loadResourceCustomSnapshot(em, snapshot)
    return { before: snapshot, customBefore: custom }
  },
  async execute(rawInput, ctx) {
    const { parsed, custom } = parseWithCustomFields(resourcesResourceUpdateSchema, rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const record = await findResourceRecord(em, ResourcesResource, ctx, parsed.id, { live: true })
    const { translate } = await resolveTranslations()
    const notFoundMsg = translate('resources.resources.form.errors.notFound', 'Resource not found.')
    if (!record) throw new CrudHttpError(404, { error: notFoundMsg })
    const resourceTypeChanged = parsed.resourceTypeId !== undefined && parsed.resourceTypeId !== record.resourceTypeId

    let capacityUnit: CapacityUnitSnapshot | null | undefined
    if (parsed.capacityUnitValue !== undefined) {
      const unitValue =
        typeof parsed.capacityUnitValue === 'string' ? parsed.capacityUnitValue.trim() : ''
      capacityUnit = unitValue
        ? await resolveCapacityUnit(
            em,
            { tenantId: record.tenantId, organizationId: record.organizationId },
            unitValue,
          )
        : null
    }
    const dataEngine = ctx.container.resolve<DataEngine>('dataEngine')
    await withAtomicFlush(em, [
      async () => {
        if (resourceTypeChanged) await assertResourceTypeAssignable(em, parsed.resourceTypeId, record)
        if (parsed.availabilityRuleSetId !== record.availabilityRuleSetId) {
          await assertRuleSetAssignable(em, ctx, record, parsed.availabilityRuleSetId)
        }
        if (parsed.capacityUnitValue !== undefined) {
          record.capacityUnitValue = capacityUnit?.value ?? null
          record.capacityUnitName = capacityUnit?.name ?? null
          record.capacityUnitColor = capacityUnit?.color ?? null
          record.capacityUnitIcon = capacityUnit?.icon ?? null
        }
        if (parsed.name !== undefined) record.name = parsed.name
        if (parsed.description !== undefined) record.description = parsed.description ?? null
        if (parsed.resourceTypeId !== undefined) record.resourceTypeId = parsed.resourceTypeId ?? null
        if (parsed.capacity !== undefined) record.capacity = parsed.capacity ?? null
        if (parsed.appearanceIcon !== undefined) record.appearanceIcon = parsed.appearanceIcon ?? null
        if (parsed.appearanceColor !== undefined) record.appearanceColor = parsed.appearanceColor ?? null
        if (parsed.availabilityRuleSetId !== undefined) record.availabilityRuleSetId = parsed.availabilityRuleSetId ?? null
        if (parsed.customFieldsetCode !== undefined) record.customFieldsetCode = parsed.customFieldsetCode ?? null
        record.updatedAt = new Date()
        if (parsed.isActive !== undefined) record.isActive = parsed.isActive
      },
      () => syncResourcesResourceTags(em, {
        resourceId: record.id,
        organizationId: record.organizationId,
        tenantId: record.tenantId,
        tagIds: parsed.tags,
      }),
      async () => {
        await setCustomFieldsIfAny({
          dataEngine,
          transactionalEm: em,
          entityId: E.resources.resources_resource,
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
      events: resourcesResourceCrudEvents,
      indexer: resourceCrudIndexer,
    })
    return { resourceId: record.id, updatedAt: record.updatedAt.toISOString() }
  },
  buildLog: async ({ snapshots, ctx }) => {
    const before = snapshots.before as ResourceSnapshot | undefined
    if (!before) return null
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const after = await loadResourceSnapshot(em, ctx, before.id)
    if (!after) return null
    const customBefore = (snapshots as { customBefore?: CustomFieldSnapshot | null }).customBefore ?? undefined
    const customAfter = await loadResourceCustomSnapshot(em, after)
    const beforeWithCustom: ResourceSnapshot = customBefore
      ? { ...before, customFields: customBefore }
      : before
    const afterWithCustom: ResourceSnapshot = customAfter
      ? { ...after, customFields: customAfter }
      : after
    const changes = buildChanges(before as unknown as Record<string, unknown>, after as unknown as Record<string, unknown>, [
      'name',
      'description',
      'resourceTypeId',
      'capacity',
      'capacityUnitValue',
      'capacityUnitName',
      'capacityUnitColor',
      'capacityUnitIcon',
      'appearanceIcon',
      'appearanceColor',
      'isActive',
      'availabilityRuleSetId',
      'customFieldsetCode',
      'deletedAt',
    ])
    if (before.tags.join(',') !== after.tags.join(',')) {
      changes.tags = { from: before.tags, to: after.tags }
    }
    const customChanges = diffCustomFieldChanges(customBefore, customAfter)
    if (Object.keys(customChanges).length) {
      changes.customFields = { from: customBefore ?? null, to: customAfter ?? null }
    }
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('resources.audit.resources.update', 'Update resource'),
      resourceKind: 'resources.resource',
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: beforeWithCustom,
      snapshotAfter: afterWithCustom,
      changes,
      payload: {
        undo: {
          before: beforeWithCustom,
          after: afterWithCustom,
          customBefore: customBefore ?? null,
          customAfter,
        } satisfies ResourceUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<ResourceUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const fallbackCustomBefore = (before as ResourceSnapshot).customFields ?? null
    const fallbackCustomAfter = (payload?.after as ResourceSnapshot | null | undefined)?.customFields ?? null
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const record = await findResourceRecord(em, ResourcesResource, ctx, before.id, { snapshot: before })
    if (!record) return
    const dataEngine = ctx.container.resolve<DataEngine>('dataEngine')
    await withAtomicFlush(em, [
      async () => {
        await assertResourceTypeRestorable(em, record, before.resourceTypeId, before)
        await assertRuleSetAssignable(em, ctx, before, before.availabilityRuleSetId)
        record.name = before.name
        record.description = before.description ?? null
        record.resourceTypeId = before.resourceTypeId ?? null
        record.capacity = before.capacity ?? null
        record.capacityUnitValue = before.capacityUnitValue ?? null
        record.capacityUnitName = before.capacityUnitName ?? null
        record.capacityUnitColor = before.capacityUnitColor ?? null
        record.capacityUnitIcon = before.capacityUnitIcon ?? null
        record.appearanceIcon = before.appearanceIcon ?? null
        record.appearanceColor = before.appearanceColor ?? null
        record.isActive = before.isActive
        record.availabilityRuleSetId = before.availabilityRuleSetId ?? null
        record.customFieldsetCode = before.customFieldsetCode ?? null
        record.deletedAt = before.deletedAt ? new Date(before.deletedAt) : null
        record.updatedAt = new Date()
      },
      () => syncResourcesResourceTags(em, {
        resourceId: record.id,
        organizationId: record.organizationId,
        tenantId: record.tenantId,
        tagIds: before.tags,
        ignoreMissing: true,
      }),
      async () => {
        const customBefore = payload.customBefore ?? fallbackCustomBefore ?? undefined
        const customAfter = payload.customAfter ?? fallbackCustomAfter ?? undefined
        if (customBefore || customAfter) {
          const reset = buildCustomFieldResetMap(customBefore, customAfter)
          await setCustomFieldsIfAny({
            dataEngine,
            transactionalEm: em,
            entityId: E.resources.resources_resource,
            recordId: record.id,
            tenantId: record.tenantId,
            organizationId: record.organizationId,
            values: reset,
          })
        }
      },
    ], { transaction: true })
    await emitCrudUndoSideEffects({
      dataEngine,
      action: 'updated',
      entity: record,
      identifiers: {
        id: record.id,
        organizationId: record.organizationId,
        tenantId: record.tenantId,
      },
      events: resourcesResourceCrudEvents,
      indexer: resourceCrudIndexer,
    })
  },
}

const deleteResourceCommand: CommandHandler<{ id?: string }, { resourceId: string }> = {
  id: 'resources.resources.delete',
  replayAuthorization: { features: ['resources.manage_resources'] },
  async prepare(input, ctx) {
    const id = await requireResourceRecordId(input)
    const em = (ctx.container.resolve('em') as EntityManager)
    const snapshot = await loadResourceSnapshot(em, ctx, id)
    if (!snapshot) return {}
    const custom = await loadResourceCustomSnapshot(em, snapshot)
    return { before: snapshot, customBefore: custom }
  },
  async execute(input, ctx) {
    const id = await requireResourceRecordId(input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const record = await findResourceRecord(em, ResourcesResource, ctx, id, { live: true })
    const { translate } = await resolveTranslations()
    const notFoundMsg = translate('resources.resources.form.errors.notFound', 'Resource not found.')
    if (!record) throw new CrudHttpError(404, { error: notFoundMsg })
    record.deletedAt = new Date()
    record.updatedAt = new Date()
    await em.flush()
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
      events: resourcesResourceCrudEvents,
      indexer: resourceCrudIndexer,
    })
    return { resourceId: record.id }
  },
  buildLog: async ({ snapshots }) => {
    const before = snapshots.before as ResourceSnapshot | undefined
    if (!before) return null
    const customBefore = (snapshots as { customBefore?: CustomFieldSnapshot | null }).customBefore ?? undefined
    const beforeWithCustom: ResourceSnapshot = customBefore
      ? { ...before, customFields: customBefore }
      : before
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('resources.audit.resources.delete', 'Delete resource'),
      resourceKind: 'resources.resource',
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: beforeWithCustom,
      payload: {
        undo: {
          before: beforeWithCustom,
          customBefore: customBefore ?? null,
        } satisfies ResourceUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<ResourceUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const fallbackCustomBefore = (before as ResourceSnapshot).customFields ?? null
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let record = await findResourceRecord(em, ResourcesResource, ctx, before.id, { snapshot: before })
    const dataEngine = ctx.container.resolve<DataEngine>('dataEngine')
    await withAtomicFlush(em, [
      async () => {
        await assertResourceTypeRestorable(em, record, before.resourceTypeId, before)
        await assertRuleSetAssignable(em, ctx, before, before.availabilityRuleSetId)
        if (!record) {
          record = em.create(ResourcesResource, {
            id: before.id,
            tenantId: before.tenantId,
            organizationId: before.organizationId,
            name: before.name,
            description: before.description ?? null,
            resourceTypeId: before.resourceTypeId ?? null,
            capacity: before.capacity ?? null,
            capacityUnitValue: before.capacityUnitValue ?? null,
            capacityUnitName: before.capacityUnitName ?? null,
            capacityUnitColor: before.capacityUnitColor ?? null,
            capacityUnitIcon: before.capacityUnitIcon ?? null,
            appearanceIcon: before.appearanceIcon ?? null,
            appearanceColor: before.appearanceColor ?? null,
            isActive: before.isActive,
            availabilityRuleSetId: before.availabilityRuleSetId ?? null,
            customFieldsetCode: before.customFieldsetCode ?? null,
            deletedAt: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          })
          em.persist(record)
        } else {
          record.name = before.name
          record.description = before.description ?? null
          record.resourceTypeId = before.resourceTypeId ?? null
          record.capacity = before.capacity ?? null
          record.capacityUnitValue = before.capacityUnitValue ?? null
          record.capacityUnitName = before.capacityUnitName ?? null
          record.capacityUnitColor = before.capacityUnitColor ?? null
          record.capacityUnitIcon = before.capacityUnitIcon ?? null
          record.appearanceIcon = before.appearanceIcon ?? null
          record.appearanceColor = before.appearanceColor ?? null
          record.isActive = before.isActive
          record.availabilityRuleSetId = before.availabilityRuleSetId ?? null
          record.customFieldsetCode = before.customFieldsetCode ?? null
          record.deletedAt = null
          record.updatedAt = new Date()
        }
        await em.flush()
      },
      () => syncResourcesResourceTags(em, {
        resourceId: (record as ResourcesResource).id,
        organizationId: (record as ResourcesResource).organizationId,
        tenantId: (record as ResourcesResource).tenantId,
        tagIds: before.tags,
        ignoreMissing: true,
      }),
      async () => {
        if (!record) return
        const customBefore = payload.customBefore ?? fallbackCustomBefore ?? undefined
        if (customBefore) {
          const reset = buildCustomFieldResetMap(customBefore, undefined)
          await setCustomFieldsIfAny({
            dataEngine,
            transactionalEm: em,
            entityId: E.resources.resources_resource,
            recordId: record.id,
            tenantId: record.tenantId,
            organizationId: record.organizationId,
            values: reset,
          })
        }
      },
    ], { transaction: true })
    const resolvedRecord = record as ResourcesResource

    await emitCrudUndoSideEffects({
      dataEngine,
      action: 'created',
      entity: resolvedRecord,
      identifiers: {
        id: resolvedRecord.id,
        organizationId: resolvedRecord.organizationId,
        tenantId: resolvedRecord.tenantId,
      },
      events: resourcesResourceCrudEvents,
      indexer: resourceCrudIndexer,
    })
  },
}

registerCommand(createResourceCommand)
registerCommand(updateResourceCommand)
registerCommand(deleteResourceCommand)
