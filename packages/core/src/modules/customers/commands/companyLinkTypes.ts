import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { buildChanges, emitCrudSideEffects, emitCrudUndoSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CrudEventsConfig, CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { resolveRedoSnapshot } from '@open-mercato/shared/lib/commands/redo'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  enforceCommandOptimisticLockWithGuards,
  enforceRecordGoneIsConflict,
} from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { E } from '#generated/entities.ids.generated'
import { CustomerCompanyLinkType, type CustomerCompanyLinkDependencyType } from '../data/entities'
import {
  companyLinkTypeCreateSchema,
  companyLinkTypeDeleteSchema,
  companyLinkTypeUpdateSchema,
  type CompanyLinkTypeCreateInput,
  type CompanyLinkTypeDeleteInput,
  type CompanyLinkTypeUpdateInput,
} from '../data/validators'
import {
  companyLinkError,
  countActiveLinksForType,
  forkCompanyLinkWriteManager,
  lockCompanyLinkTypes,
  mapCompanyLinkWriteError,
  normalizeCompanyLinkTypeName,
  type CompanyLinkScope,
} from '../lib/companyLinks'
import {
  ensureOrganizationBelongsToTenant,
  ensureOrganizationScope,
  ensureTenantScope,
  extractUndoPayload,
  findScopedCustomerCommandTarget,
} from './shared'

export const COMPANY_LINK_TYPE_RESOURCE_KIND = 'customers.company_link_type'

export const companyLinkTypeCrudIndexer: CrudIndexerConfig<CustomerCompanyLinkType> = {
  entityType: E.customers.customer_company_link_type,
}

export const companyLinkTypeCrudEvents: CrudEventsConfig<CustomerCompanyLinkType> = {
  module: 'customers',
  entity: 'company_link_type',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
  }),
}

export type CompanyLinkTypeSnapshot = {
  id: string
  organizationId: string
  tenantId: string
  name: string
  normalizedName: string
  dependencyType: CustomerCompanyLinkDependencyType
  parentLabel: string | null
  childLabel: string | null
  updatedAt: string
  deletedAt: string | null
}

type CompanyLinkTypeUndoPayload = {
  before?: CompanyLinkTypeSnapshot | null
  after?: CompanyLinkTypeSnapshot | null
}

type CompanyLinkTypeResult = { linkTypeId: string }

const lockedSnapshots = new WeakMap<object, CompanyLinkTypeUndoPayload>()

function toSnapshot(row: CustomerCompanyLinkType): CompanyLinkTypeSnapshot {
  return {
    id: row.id,
    organizationId: row.organizationId,
    tenantId: row.tenantId,
    name: row.name,
    normalizedName: row.normalizedName,
    dependencyType: row.dependencyType,
    parentLabel: row.parentLabel ?? null,
    childLabel: row.childLabel ?? null,
    updatedAt: row.updatedAt.toISOString(),
    deletedAt: row.deletedAt ? row.deletedAt.toISOString() : null,
  }
}

function snapshotScope(snapshot: CompanyLinkTypeSnapshot): CompanyLinkScope {
  return { tenantId: snapshot.tenantId, organizationId: snapshot.organizationId }
}

function rowScope(row: CustomerCompanyLinkType) {
  return { id: row.id, tenantId: row.tenantId, organizationId: row.organizationId }
}

async function assertTypeNameAvailable(
  em: EntityManager,
  scope: CompanyLinkScope,
  normalizedName: string,
  excludeId: string | null,
): Promise<void> {
  const taken = await em.count(CustomerCompanyLinkType, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    normalizedName,
    deletedAt: null,
    ...(excludeId ? { id: { $ne: excludeId } } : {}),
  })
  if (taken > 0) throw await companyLinkError('company_link_type_duplicate_name')
}

async function assertTypeUnused(em: EntityManager, row: CustomerCompanyLinkType): Promise<void> {
  const count = await countActiveLinksForType(em, row, row.id)
  if (count > 0) {
    throw await companyLinkError('company_link_type_in_use', { count }, { count })
  }
}

async function assertDependencyTypeChangeAllowed(
  em: EntityManager,
  row: CustomerCompanyLinkType,
  next: CustomerCompanyLinkDependencyType,
): Promise<void> {
  if (row.dependencyType === next) return
  const count = await countActiveLinksForType(em, row, row.id)
  if (count > 0) throw await companyLinkError('company_link_type_dependency_type_locked', { count })
}

/**
 * Undo and redo run only over the state their action left behind. Every replay stamps a new
 * `updatedAt`, so the locked row is compared by its values and by the exact moment it was
 * removed; a timestamp comparison would refuse the second of two undos in a row.
 */
async function assertStateMatches(
  row: CustomerCompanyLinkType,
  snapshot: CompanyLinkTypeSnapshot | null | undefined,
): Promise<void> {
  if (!snapshot) return
  const current = toSnapshot(row)
  if (
    current.name !== snapshot.name ||
    current.normalizedName !== snapshot.normalizedName ||
    current.dependencyType !== snapshot.dependencyType ||
    current.parentLabel !== snapshot.parentLabel ||
    current.childLabel !== snapshot.childLabel ||
    current.deletedAt !== snapshot.deletedAt
  ) {
    throw await companyLinkError('company_link_replay_conflict')
  }
}

async function lockTypeForRedo(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  before: CompanyLinkTypeSnapshot,
): Promise<CustomerCompanyLinkType> {
  const row = await lockSnapshotType(em, ctx, before)
  if (!row || row.deletedAt) throw await companyLinkError('company_link_type_not_found')
  await enforceCommandOptimisticLockWithGuards(ctx.container, {
    resourceKind: COMPANY_LINK_TYPE_RESOURCE_KIND,
    resourceId: row.id,
    current: row.updatedAt,
    request: ctx.request ?? null,
  })
  await assertStateMatches(row, before)
  return row
}

function applySnapshot(row: CustomerCompanyLinkType, snapshot: CompanyLinkTypeSnapshot) {
  row.name = snapshot.name
  row.normalizedName = snapshot.normalizedName
  row.dependencyType = snapshot.dependencyType
  row.parentLabel = snapshot.parentLabel
  row.childLabel = snapshot.childLabel
}

async function runTypeWrite(em: EntityManager, label: string, phase: () => Promise<void>): Promise<void> {
  try {
    await withAtomicFlush(em, [phase], { transaction: true, label })
  } catch (error) {
    throw await mapCompanyLinkWriteError(error)
  }
}

async function emitTypeSideEffects(
  ctx: CommandRuntimeContext,
  action: 'created' | 'updated' | 'deleted',
  row: CustomerCompanyLinkType,
  undo = false,
) {
  const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
  const options = {
    dataEngine,
    action,
    entity: row,
    identifiers: rowScope(row),
    events: companyLinkTypeCrudEvents,
    indexer: companyLinkTypeCrudIndexer,
  }
  if (undo) await emitCrudUndoSideEffects(options)
  else await emitCrudSideEffects(options)
}

async function lockScopedType(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  id: string,
): Promise<CustomerCompanyLinkType> {
  const target = await findScopedCustomerCommandTarget(em, CustomerCompanyLinkType, { id, deletedAt: null }, undefined, ctx)
  if (!target) {
    enforceRecordGoneIsConflict({ resourceKind: COMPANY_LINK_TYPE_RESOURCE_KIND, resourceId: id, request: ctx.request ?? null })
    throw await companyLinkError('company_link_type_not_found')
  }
  ensureTenantScope(ctx, target.tenantId)
  ensureOrganizationScope(ctx, target.organizationId)
  const locked = (await lockCompanyLinkTypes(em, target, [id])).get(id.toLowerCase())
  if (!locked || locked.deletedAt) throw await companyLinkError('company_link_type_not_found')
  await enforceCommandOptimisticLockWithGuards(ctx.container, {
    resourceKind: COMPANY_LINK_TYPE_RESOURCE_KIND,
    resourceId: locked.id,
    current: locked.updatedAt,
    request: ctx.request ?? null,
  })
  return locked
}

async function lockSnapshotType(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  snapshot: CompanyLinkTypeSnapshot,
): Promise<CustomerCompanyLinkType | null> {
  ensureTenantScope(ctx, snapshot.tenantId)
  ensureOrganizationScope(ctx, snapshot.organizationId)
  return (await lockCompanyLinkTypes(em, snapshotScope(snapshot), [snapshot.id])).get(snapshot.id.toLowerCase()) ?? null
}

function buildTypeLog(
  translate: (key: string, fallback?: string) => string,
  actionKey: string,
  fallback: string,
  payload: CompanyLinkTypeUndoPayload | undefined,
) {
  const subject = payload?.after ?? payload?.before ?? null
  if (!subject) return null
  return {
    actionLabel: translate(actionKey, fallback),
    resourceKind: COMPANY_LINK_TYPE_RESOURCE_KIND,
    resourceId: subject.id,
    tenantId: subject.tenantId,
    organizationId: subject.organizationId,
    snapshotBefore: payload?.before ?? null,
    snapshotAfter: payload?.after ?? null,
    changes:
      payload?.before && payload?.after
        ? buildChanges(
            payload.before as unknown as Record<string, unknown>,
            payload.after as unknown as Record<string, unknown>,
            ['name', 'dependencyType', 'parentLabel', 'childLabel', 'deletedAt'],
          )
        : undefined,
    payload: { undo: payload },
  }
}

const createCompanyLinkTypeCommand: CommandHandler<CompanyLinkTypeCreateInput, CompanyLinkTypeResult> = {
  id: 'customers.company_link_types.create',
  async execute(rawInput, ctx) {
    const parsed = companyLinkTypeCreateSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
    const em = forkCompanyLinkWriteManager(ctx)
    await ensureOrganizationBelongsToTenant(em, scope)
    const normalizedName = normalizeCompanyLinkTypeName(parsed.name)
    let row: CustomerCompanyLinkType | null = null
    await runTypeWrite(em, 'customers.company_link_types.create', async () => {
      await assertTypeNameAvailable(em, scope, normalizedName, null)
      row = em.create(CustomerCompanyLinkType, {
        ...scope,
        name: parsed.name,
        normalizedName,
        dependencyType: parsed.dependencyType,
        parentLabel: parsed.parentLabel,
        childLabel: parsed.childLabel,
      })
      em.persist(row)
    })
    const created = row as unknown as CustomerCompanyLinkType
    await emitTypeSideEffects(ctx, 'created', created)
    const result = { linkTypeId: created.id }
    lockedSnapshots.set(result, { after: toSnapshot(created) })
    return result
  },
  captureAfter: (_input, result) => lockedSnapshots.get(result)?.after ?? null,
  buildLog: async ({ result }) => {
    const { translate } = await resolveTranslations()
    return buildTypeLog(translate, 'customers.audit.companyLinkTypes.create', 'Create relationship type', lockedSnapshots.get(result))
  },
  undo: async ({ logEntry, ctx }) => {
    const after = extractUndoPayload<CompanyLinkTypeUndoPayload>(logEntry)?.after
    if (!after) return
    const em = forkCompanyLinkWriteManager(ctx)
    let removed: CustomerCompanyLinkType | null = null
    await runTypeWrite(em, 'customers.company_link_types.create.undo', async () => {
      const row = await lockSnapshotType(em, ctx, after)
      if (!row) throw await companyLinkError('company_link_type_not_found')
      await assertStateMatches(row, after)
      await assertTypeUnused(em, row)
      row.deletedAt = new Date()
      removed = row
    })
    if (removed) await emitTypeSideEffects(ctx, 'deleted', removed, true)
  },
  redo: async ({ logEntry, ctx }) => {
    const snapshot = resolveRedoSnapshot<CompanyLinkTypeSnapshot>(logEntry)
    if (!snapshot) throw await companyLinkError('company_link_type_not_found')
    const em = forkCompanyLinkWriteManager(ctx)
    let restored: CustomerCompanyLinkType | null = null
    await runTypeWrite(em, 'customers.company_link_types.create.redo', async () => {
      const existing = await lockSnapshotType(em, ctx, snapshot)
      if (existing && !existing.deletedAt) {
        restored = existing
        return
      }
      await assertTypeNameAvailable(em, snapshotScope(snapshot), snapshot.normalizedName, snapshot.id)
      const row = existing ?? em.create(CustomerCompanyLinkType, {
        id: snapshot.id,
        ...snapshotScope(snapshot),
        name: snapshot.name,
        normalizedName: snapshot.normalizedName,
        dependencyType: snapshot.dependencyType,
      })
      applySnapshot(row, snapshot)
      row.deletedAt = null
      em.persist(row)
      restored = row
    })
    const row = restored as unknown as CustomerCompanyLinkType
    await emitTypeSideEffects(ctx, 'created', row)
    const result = { linkTypeId: row.id }
    lockedSnapshots.set(result, { after: toSnapshot(row) })
    return result
  },
}

const updateCompanyLinkTypeCommand: CommandHandler<CompanyLinkTypeUpdateInput, CompanyLinkTypeResult> = {
  id: 'customers.company_link_types.update',
  async execute(rawInput, ctx) {
    const parsed = companyLinkTypeUpdateSchema.parse(rawInput)
    const em = forkCompanyLinkWriteManager(ctx)
    let before: CompanyLinkTypeSnapshot | null = null
    let updated: CustomerCompanyLinkType | null = null
    await runTypeWrite(em, 'customers.company_link_types.update', async () => {
      const row = await lockScopedType(em, ctx, parsed.id)
      before = toSnapshot(row)
      const name = parsed.name ?? row.name
      const dependencyType = parsed.dependencyType ?? row.dependencyType
      const parentLabel = dependencyType === 'equal' ? null : parsed.parentLabel !== undefined ? parsed.parentLabel : row.parentLabel ?? null
      const childLabel = dependencyType === 'equal' ? null : parsed.childLabel !== undefined ? parsed.childLabel : row.childLabel ?? null
      if (dependencyType === 'parent_child' && (!parentLabel || !childLabel)) {
        throw await companyLinkError('company_link_type_labels_required')
      }
      await assertDependencyTypeChangeAllowed(em, row, dependencyType)
      const normalizedName = normalizeCompanyLinkTypeName(name)
      if (normalizedName !== row.normalizedName) await assertTypeNameAvailable(em, row, normalizedName, row.id)
      row.name = name
      row.normalizedName = normalizedName
      row.dependencyType = dependencyType
      row.parentLabel = parentLabel
      row.childLabel = childLabel
      row.updatedAt = new Date()
      updated = row
    })
    const row = updated as unknown as CustomerCompanyLinkType
    await emitTypeSideEffects(ctx, 'updated', row)
    const result = { linkTypeId: row.id }
    lockedSnapshots.set(result, { before, after: toSnapshot(row) })
    return result
  },
  captureAfter: (_input, result) => lockedSnapshots.get(result)?.after ?? null,
  buildLog: async ({ result }) => {
    const { translate } = await resolveTranslations()
    return buildTypeLog(translate, 'customers.audit.companyLinkTypes.update', 'Update relationship type', lockedSnapshots.get(result))
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<CompanyLinkTypeUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = forkCompanyLinkWriteManager(ctx)
    let restored: CustomerCompanyLinkType | null = null
    await runTypeWrite(em, 'customers.company_link_types.update.undo', async () => {
      const row = await lockSnapshotType(em, ctx, before)
      if (!row || row.deletedAt) throw await companyLinkError('company_link_type_not_found')
      await assertStateMatches(row, payload?.after)
      await assertDependencyTypeChangeAllowed(em, row, before.dependencyType)
      if (before.normalizedName !== row.normalizedName) {
        await assertTypeNameAvailable(em, row, before.normalizedName, row.id)
      }
      applySnapshot(row, before)
      row.updatedAt = new Date()
      restored = row
    })
    if (restored) await emitTypeSideEffects(ctx, 'updated', restored, true)
  },
  redo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<CompanyLinkTypeUndoPayload>(logEntry)
    const undone = payload?.before
    const target = payload?.after
    if (!undone || !target) throw await companyLinkError('company_link_type_not_found')
    const em = forkCompanyLinkWriteManager(ctx)
    let before: CompanyLinkTypeSnapshot | null = null
    let updated: CustomerCompanyLinkType | null = null
    await runTypeWrite(em, 'customers.company_link_types.update.redo', async () => {
      const row = await lockTypeForRedo(em, ctx, undone)
      await assertDependencyTypeChangeAllowed(em, row, target.dependencyType)
      if (target.normalizedName !== row.normalizedName) await assertTypeNameAvailable(em, row, target.normalizedName, row.id)
      before = toSnapshot(row)
      applySnapshot(row, target)
      row.updatedAt = new Date()
      updated = row
    })
    const row = updated as unknown as CustomerCompanyLinkType
    await emitTypeSideEffects(ctx, 'updated', row)
    const result = { linkTypeId: row.id }
    lockedSnapshots.set(result, { before, after: toSnapshot(row) })
    return result
  },
}

const deleteCompanyLinkTypeCommand: CommandHandler<CompanyLinkTypeDeleteInput, CompanyLinkTypeResult> = {
  id: 'customers.company_link_types.delete',
  async execute(rawInput, ctx) {
    const parsed = companyLinkTypeDeleteSchema.parse(rawInput)
    const em = forkCompanyLinkWriteManager(ctx)
    let before: CompanyLinkTypeSnapshot | null = null
    let deleted: CustomerCompanyLinkType | null = null
    await runTypeWrite(em, 'customers.company_link_types.delete', async () => {
      const row = await lockScopedType(em, ctx, parsed.id)
      await assertTypeUnused(em, row)
      before = toSnapshot(row)
      row.deletedAt = new Date()
      row.updatedAt = new Date()
      deleted = row
    })
    const row = deleted as unknown as CustomerCompanyLinkType
    await emitTypeSideEffects(ctx, 'deleted', row)
    const result = { linkTypeId: row.id }
    lockedSnapshots.set(result, { before, after: toSnapshot(row) })
    return result
  },
  buildLog: async ({ result }) => {
    const { translate } = await resolveTranslations()
    return buildTypeLog(translate, 'customers.audit.companyLinkTypes.delete', 'Delete relationship type', lockedSnapshots.get(result))
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<CompanyLinkTypeUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = forkCompanyLinkWriteManager(ctx)
    let restored: CustomerCompanyLinkType | null = null
    await runTypeWrite(em, 'customers.company_link_types.delete.undo', async () => {
      const row = await lockSnapshotType(em, ctx, before)
      if (!row) throw await companyLinkError('company_link_type_not_found')
      if (!row.deletedAt) return
      await assertStateMatches(row, payload?.after)
      await assertTypeNameAvailable(em, row, before.normalizedName, row.id)
      applySnapshot(row, before)
      row.deletedAt = null
      row.updatedAt = new Date()
      restored = row
    })
    if (restored) await emitTypeSideEffects(ctx, 'created', restored, true)
  },
  redo: async ({ logEntry, ctx }) => {
    const undone = extractUndoPayload<CompanyLinkTypeUndoPayload>(logEntry)?.before
    if (!undone) throw await companyLinkError('company_link_type_not_found')
    const em = forkCompanyLinkWriteManager(ctx)
    let before: CompanyLinkTypeSnapshot | null = null
    let deleted: CustomerCompanyLinkType | null = null
    await runTypeWrite(em, 'customers.company_link_types.delete.redo', async () => {
      const row = await lockTypeForRedo(em, ctx, undone)
      await assertTypeUnused(em, row)
      before = toSnapshot(row)
      row.deletedAt = new Date()
      row.updatedAt = new Date()
      deleted = row
    })
    const row = deleted as unknown as CustomerCompanyLinkType
    await emitTypeSideEffects(ctx, 'deleted', row)
    const result = { linkTypeId: row.id }
    lockedSnapshots.set(result, { before, after: toSnapshot(row) })
    return result
  },
}

registerCommand(createCompanyLinkTypeCommand)
registerCommand(updateCompanyLinkTypeCommand)
registerCommand(deleteCompanyLinkTypeCommand)

export { createCompanyLinkTypeCommand, updateCompanyLinkTypeCommand, deleteCompanyLinkTypeCommand }
