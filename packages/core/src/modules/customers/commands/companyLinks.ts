import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects, emitCrudUndoSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import type { EntityManager } from '@mikro-orm/postgresql'
import { LockMode } from '@mikro-orm/core'
import type { CrudEventsConfig, CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { resolveRedoSnapshot } from '@open-mercato/shared/lib/commands/redo'
import { normalizeIsoToken } from '@open-mercato/shared/lib/crud/optimistic-lock'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  enforceCommandOptimisticLockWithGuards,
  enforceRecordGoneIsConflict,
} from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { E } from '#generated/entities.ids.generated'
import {
  CustomerCompanyLink,
  type CustomerCompanyLinkDependencyType,
  type CustomerCompanyLinkType,
} from '../data/entities'
import {
  companyLinkCreateSchema,
  companyLinkDeleteSchema,
  companyLinkUpdateSchema,
  type CompanyLinkCreateInput,
  type CompanyLinkDeleteInput,
  type CompanyLinkUpdateInput,
} from '../data/validators'
import {
  assertCompanyLinkInvariants,
  canonicalizeCompanyLinkPair,
  companyLinkError,
  forkCompanyLinkWriteManager,
  lockCompanyLinkTypes,
  lockCompanyRows,
  mapCompanyLinkWriteError,
  type CompanyLinkScope,
} from '../lib/companyLinks'
import {
  ensureOrganizationScope,
  ensureTenantScope,
  extractUndoPayload,
  findScopedCustomerCommandTarget,
} from './shared'

export const COMPANY_LINK_RESOURCE_KIND = 'customers.company_link'

export const companyLinkCrudIndexer: CrudIndexerConfig<CustomerCompanyLink> = {
  entityType: E.customers.customer_company_link,
}

export const companyLinkCrudEvents: CrudEventsConfig<CustomerCompanyLink> = {
  module: 'customers',
  entity: 'company_link',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    linkTypeId: ctx.entity?.linkTypeId ?? null,
    sourceCompanyEntityId: ctx.entity?.sourceCompanyEntityId ?? null,
    targetCompanyEntityId: ctx.entity?.targetCompanyEntityId ?? null,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
  }),
}

const COMPANY_RESOURCE_KIND = 'customers.company'

export type CompanyLinkSnapshot = {
  id: string
  organizationId: string
  tenantId: string
  linkTypeId: string
  dependencyType: CustomerCompanyLinkDependencyType
  sourceCompanyEntityId: string
  targetCompanyEntityId: string
  updatedAt: string
  deletedAt: string | null
}

type CompanyLinkUndoPayload = {
  before?: CompanyLinkSnapshot | null
  after?: CompanyLinkSnapshot | null
}

type CompanyLinkResult = { linkId: string }

const lockedSnapshots = new WeakMap<object, CompanyLinkUndoPayload>()

function toSnapshot(row: CustomerCompanyLink): CompanyLinkSnapshot {
  return {
    id: row.id,
    organizationId: row.organizationId,
    tenantId: row.tenantId,
    linkTypeId: row.linkTypeId,
    dependencyType: row.dependencyType,
    sourceCompanyEntityId: row.sourceCompanyEntityId,
    targetCompanyEntityId: row.targetCompanyEntityId,
    updatedAt: row.updatedAt.toISOString(),
    deletedAt: row.deletedAt ? row.deletedAt.toISOString() : null,
  }
}

function snapshotScope(snapshot: CompanyLinkSnapshot): CompanyLinkScope {
  return { tenantId: snapshot.tenantId, organizationId: snapshot.organizationId }
}

async function runLinkWrite(em: EntityManager, label: string, phase: () => Promise<void>): Promise<void> {
  try {
    await withAtomicFlush(em, [phase], { transaction: true, label })
  } catch (error) {
    throw await mapCompanyLinkWriteError(error)
  }
}

async function emitLinkSideEffects(
  ctx: CommandRuntimeContext,
  action: 'created' | 'updated' | 'deleted',
  row: CustomerCompanyLink,
  undo = false,
) {
  const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
  const options = {
    dataEngine,
    action,
    entity: row,
    identifiers: { id: row.id, tenantId: row.tenantId, organizationId: row.organizationId },
    events: companyLinkCrudEvents,
    indexer: companyLinkCrudIndexer,
  }
  if (undo) await emitCrudUndoSideEffects(options)
  else await emitCrudSideEffects(options)
}

async function lockLinkRow(
  em: EntityManager,
  scope: CompanyLinkScope,
  id: string,
): Promise<CustomerCompanyLink | null> {
  return findOneWithDecryption(
    em,
    CustomerCompanyLink,
    { id, tenantId: scope.tenantId, organizationId: scope.organizationId },
    { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
    scope,
  )
}

async function requireActiveType(
  types: Map<string, CustomerCompanyLinkType>,
  typeId: string,
): Promise<CustomerCompanyLinkType> {
  const type = types.get(typeId.toLowerCase())
  if (!type || type.deletedAt) throw await companyLinkError('company_link_type_not_found')
  return type
}

/**
 * The direction a user picked is only valid for the type they saw. A caller that sends the
 * version of that type gets a conflict when the locked row is no longer that version.
 */
async function assertDisplayedTypeCurrent(type: CustomerCompanyLinkType, displayedVersion: string | undefined) {
  if (displayedVersion === undefined) return
  if (normalizeIsoToken(displayedVersion) !== type.updatedAt.toISOString()) throw await companyLinkError('company_link_type_changed')
}

/**
 * Runs every invariant on the canonical pair of `type`. The caller has locked the type rows and
 * passes the ids of the company rows it locked. Returns the pair that must be stored.
 */
async function validatePair(
  em: EntityManager,
  scope: CompanyLinkScope,
  input: {
    type: CustomerCompanyLinkType
    lockedCompanyIds: Set<string>
    sourceCompanyId: string
    targetCompanyId: string
    excludeLinkId: string | null
    checkCardinality: boolean
  },
): Promise<{ sourceCompanyId: string; targetCompanyId: string }> {
  const pair = canonicalizeCompanyLinkPair(input.type.dependencyType, input.sourceCompanyId, input.targetCompanyId)
  if (pair.sourceCompanyId === pair.targetCompanyId) throw await companyLinkError('company_link_self')
  if (!input.lockedCompanyIds.has(pair.sourceCompanyId) || !input.lockedCompanyIds.has(pair.targetCompanyId)) {
    throw await companyLinkError('company_link_company_not_found')
  }
  await assertCompanyLinkInvariants(em, {
    scope,
    type: input.type,
    sourceCompanyId: pair.sourceCompanyId,
    targetCompanyId: pair.targetCompanyId,
    excludeLinkId: input.excludeLinkId,
    checkCardinality: input.checkCardinality,
  })
  return pair
}

/**
 * Undo and redo run only over the state their action left behind. Every replay stamps a new
 * `updatedAt`, so the locked row is compared by its values and by the exact moment it was
 * removed; a timestamp comparison would refuse the second of two undos in a row.
 */
async function assertStateMatches(row: CustomerCompanyLink, snapshot: CompanyLinkSnapshot | null | undefined) {
  if (!snapshot) return
  const current = toSnapshot(row)
  if (
    current.linkTypeId !== snapshot.linkTypeId ||
    current.dependencyType !== snapshot.dependencyType ||
    current.sourceCompanyEntityId !== snapshot.sourceCompanyEntityId ||
    current.targetCompanyEntityId !== snapshot.targetCompanyEntityId ||
    current.deletedAt !== snapshot.deletedAt
  ) {
    throw await companyLinkError('company_link_replay_conflict')
  }
}

async function lockLinkForRedo(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  before: CompanyLinkSnapshot,
): Promise<CustomerCompanyLink> {
  const row = await lockLinkRow(em, snapshotScope(before), before.id)
  if (!row || row.deletedAt) throw await companyLinkError('company_link_not_found')
  await enforceCommandOptimisticLockWithGuards(ctx.container, {
    resourceKind: COMPANY_LINK_RESOURCE_KIND,
    resourceId: row.id,
    current: row.updatedAt,
    request: ctx.request ?? null,
  })
  await assertStateMatches(row, before)
  return row
}

async function assertTypeShapeUnchanged(type: CustomerCompanyLinkType, snapshot: CompanyLinkSnapshot) {
  if (type.dependencyType !== snapshot.dependencyType) throw await companyLinkError('company_link_replay_conflict')
}

async function loadScopedLinkTarget(em: EntityManager, ctx: CommandRuntimeContext, id: string): Promise<CustomerCompanyLink> {
  const target = await findScopedCustomerCommandTarget(em, CustomerCompanyLink, { id, deletedAt: null }, undefined, ctx)
  if (!target) {
    enforceRecordGoneIsConflict({ resourceKind: COMPANY_LINK_RESOURCE_KIND, resourceId: id, request: ctx.request ?? null })
    throw await companyLinkError('company_link_not_found')
  }
  ensureTenantScope(ctx, target.tenantId)
  ensureOrganizationScope(ctx, target.organizationId)
  return target
}

async function lockCurrentLink(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  target: CustomerCompanyLink,
): Promise<CustomerCompanyLink> {
  const expectedTypeId = target.linkTypeId
  const current = await lockLinkRow(em, target, target.id)
  if (!current || current.deletedAt) throw await companyLinkError('company_link_not_found')
  await enforceCommandOptimisticLockWithGuards(ctx.container, {
    resourceKind: COMPANY_LINK_RESOURCE_KIND,
    resourceId: current.id,
    current: current.updatedAt,
    request: ctx.request ?? null,
  })
  if (current.linkTypeId !== expectedTypeId) throw await companyLinkError('company_link_changed')
  return current
}

function ensureSnapshotScope(ctx: CommandRuntimeContext, snapshot: CompanyLinkSnapshot) {
  ensureTenantScope(ctx, snapshot.tenantId)
  ensureOrganizationScope(ctx, snapshot.organizationId)
}

function buildLinkLog(
  translate: (key: string, fallback?: string) => string,
  actionKey: string,
  fallback: string,
  payload: CompanyLinkUndoPayload | undefined,
) {
  const subject = payload?.after ?? payload?.before ?? null
  if (!subject) return null
  return {
    actionLabel: translate(actionKey, fallback),
    resourceKind: COMPANY_LINK_RESOURCE_KIND,
    resourceId: subject.id,
    parentResourceKind: COMPANY_RESOURCE_KIND,
    parentResourceId: subject.sourceCompanyEntityId,
    relatedResourceKind: COMPANY_RESOURCE_KIND,
    relatedResourceId: subject.targetCompanyEntityId,
    tenantId: subject.tenantId,
    organizationId: subject.organizationId,
    snapshotBefore: payload?.before ?? null,
    snapshotAfter: payload?.after ?? null,
    payload: { undo: payload },
  }
}

function resolveUpdatedDirection(
  parsed: CompanyLinkUpdateInput,
  current: CustomerCompanyLink,
): { sourceCompanyId: string; targetCompanyId: string; explicit: boolean } | 'one_side' | 'pair_changed' {
  const hasSource = parsed.sourceCompanyId !== undefined
  const hasTarget = parsed.targetCompanyId !== undefined
  if (!hasSource && !hasTarget) {
    return { sourceCompanyId: current.sourceCompanyEntityId, targetCompanyId: current.targetCompanyEntityId, explicit: false }
  }
  if (!hasSource || !hasTarget) return 'one_side'
  const source = parsed.sourceCompanyId!.toLowerCase()
  const target = parsed.targetCompanyId!.toLowerCase()
  const stored = new Set([current.sourceCompanyEntityId, current.targetCompanyEntityId])
  if (source === target || !stored.has(source) || !stored.has(target)) return 'pair_changed'
  return { sourceCompanyId: source, targetCompanyId: target, explicit: true }
}

const createCompanyLinkCommand: CommandHandler<CompanyLinkCreateInput, CompanyLinkResult> = {
  id: 'customers.company_links.create',
  async execute(rawInput, ctx) {
    const parsed = companyLinkCreateSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
    const em = forkCompanyLinkWriteManager(ctx)
    let row: CustomerCompanyLink | null = null
    await runLinkWrite(em, 'customers.company_links.create', async () => {
      if (parsed.sourceCompanyId.toLowerCase() === parsed.targetCompanyId.toLowerCase()) {
        throw await companyLinkError('company_link_self')
      }
      const types = await lockCompanyLinkTypes(em, scope, [parsed.linkTypeId])
      const type = await requireActiveType(types, parsed.linkTypeId)
      await assertDisplayedTypeCurrent(type, parsed.linkTypeUpdatedAt)
      const pair = await validatePair(em, scope, {
        type,
        lockedCompanyIds: await lockCompanyRows(em, scope, [parsed.sourceCompanyId, parsed.targetCompanyId]),
        sourceCompanyId: parsed.sourceCompanyId,
        targetCompanyId: parsed.targetCompanyId,
        excludeLinkId: null,
        checkCardinality: true,
      })
      row = em.create(CustomerCompanyLink, {
        ...scope,
        linkTypeId: type.id,
        dependencyType: type.dependencyType,
        sourceCompanyEntityId: pair.sourceCompanyId,
        targetCompanyEntityId: pair.targetCompanyId,
      })
      em.persist(row)
    })
    const created = row as unknown as CustomerCompanyLink
    await emitLinkSideEffects(ctx, 'created', created)
    const result = { linkId: created.id }
    lockedSnapshots.set(result, { after: toSnapshot(created) })
    return result
  },
  captureAfter: (_input, result) => lockedSnapshots.get(result)?.after ?? null,
  buildLog: async ({ result }) => {
    const { translate } = await resolveTranslations()
    return buildLinkLog(translate, 'customers.audit.companyLinks.create', 'Add company relationship', lockedSnapshots.get(result))
  },
  undo: async ({ logEntry, ctx }) => {
    const after = extractUndoPayload<CompanyLinkUndoPayload>(logEntry)?.after
    if (!after) return
    ensureSnapshotScope(ctx, after)
    const scope = snapshotScope(after)
    const em = forkCompanyLinkWriteManager(ctx)
    let removed: CustomerCompanyLink | null = null
    await runLinkWrite(em, 'customers.company_links.create.undo', async () => {
      await lockCompanyLinkTypes(em, scope, [after.linkTypeId])
      const row = await lockLinkRow(em, scope, after.id)
      if (!row) throw await companyLinkError('company_link_not_found')
      await assertStateMatches(row, after)
      row.deletedAt = new Date()
      removed = row
    })
    if (removed) await emitLinkSideEffects(ctx, 'deleted', removed, true)
  },
  redo: async ({ logEntry, ctx }) => {
    const snapshot = resolveRedoSnapshot<CompanyLinkSnapshot>(logEntry)
    if (!snapshot) throw await companyLinkError('company_link_not_found')
    ensureSnapshotScope(ctx, snapshot)
    const scope = snapshotScope(snapshot)
    const em = forkCompanyLinkWriteManager(ctx)
    let restored: CustomerCompanyLink | null = null
    await runLinkWrite(em, 'customers.company_links.create.redo', async () => {
      const types = await lockCompanyLinkTypes(em, scope, [snapshot.linkTypeId])
      const lockedCompanyIds = await lockCompanyRows(em, scope, [snapshot.sourceCompanyEntityId, snapshot.targetCompanyEntityId])
      const existing = await lockLinkRow(em, scope, snapshot.id)
      if (existing && !existing.deletedAt) {
        restored = existing
        return
      }
      const type = await requireActiveType(types, snapshot.linkTypeId)
      await assertTypeShapeUnchanged(type, snapshot)
      const pair = await validatePair(em, scope, {
        type,
        lockedCompanyIds,
        sourceCompanyId: snapshot.sourceCompanyEntityId,
        targetCompanyId: snapshot.targetCompanyEntityId,
        excludeLinkId: snapshot.id,
        checkCardinality: true,
      })
      const row = existing ?? em.create(CustomerCompanyLink, {
        id: snapshot.id,
        ...scope,
        linkTypeId: type.id,
        dependencyType: type.dependencyType,
        sourceCompanyEntityId: pair.sourceCompanyId,
        targetCompanyEntityId: pair.targetCompanyId,
      })
      row.linkTypeId = type.id
      row.dependencyType = type.dependencyType
      row.sourceCompanyEntityId = pair.sourceCompanyId
      row.targetCompanyEntityId = pair.targetCompanyId
      row.deletedAt = null
      em.persist(row)
      restored = row
    })
    const row = restored as unknown as CustomerCompanyLink
    await emitLinkSideEffects(ctx, 'created', row)
    const result = { linkId: row.id }
    lockedSnapshots.set(result, { after: toSnapshot(row) })
    return result
  },
}

const updateCompanyLinkCommand: CommandHandler<CompanyLinkUpdateInput, CompanyLinkResult> = {
  id: 'customers.company_links.update',
  async execute(rawInput, ctx) {
    const parsed = companyLinkUpdateSchema.parse(rawInput)
    const em = forkCompanyLinkWriteManager(ctx)
    const target = await loadScopedLinkTarget(em, ctx, parsed.id)
    const scope = { tenantId: target.tenantId, organizationId: target.organizationId }
    let before: CompanyLinkSnapshot | null = null
    let updated: CustomerCompanyLink | null = null
    await runLinkWrite(em, 'customers.company_links.update', async () => {
      const nextTypeId = parsed.linkTypeId ?? target.linkTypeId
      const types = await lockCompanyLinkTypes(em, scope, [target.linkTypeId, nextTypeId])
      const lockedCompanyIds = await lockCompanyRows(em, scope, [target.sourceCompanyEntityId, target.targetCompanyEntityId])
      const current = await lockCurrentLink(em, ctx, target)
      const nextType = await requireActiveType(types, nextTypeId)
      await assertDisplayedTypeCurrent(nextType, parsed.linkTypeUpdatedAt)
      const direction = resolveUpdatedDirection(parsed, current)
      if (direction === 'one_side') throw await companyLinkError('company_link_direction_required')
      if (direction === 'pair_changed') throw await companyLinkError('company_link_pair_changed')
      if (nextType.dependencyType === 'parent_child' && current.dependencyType === 'equal' && !direction.explicit) {
        throw await companyLinkError('company_link_direction_required')
      }
      const pair = await validatePair(em, scope, {
        type: nextType,
        lockedCompanyIds,
        sourceCompanyId: direction.sourceCompanyId,
        targetCompanyId: direction.targetCompanyId,
        excludeLinkId: current.id,
        checkCardinality: false,
      })
      before = toSnapshot(current)
      current.linkTypeId = nextType.id
      current.dependencyType = nextType.dependencyType
      current.sourceCompanyEntityId = pair.sourceCompanyId
      current.targetCompanyEntityId = pair.targetCompanyId
      current.updatedAt = new Date()
      updated = current
    })
    const row = updated as unknown as CustomerCompanyLink
    await emitLinkSideEffects(ctx, 'updated', row)
    const result = { linkId: row.id }
    lockedSnapshots.set(result, { before, after: toSnapshot(row) })
    return result
  },
  captureAfter: (_input, result) => lockedSnapshots.get(result)?.after ?? null,
  buildLog: async ({ result }) => {
    const { translate } = await resolveTranslations()
    return buildLinkLog(translate, 'customers.audit.companyLinks.update', 'Update company relationship', lockedSnapshots.get(result))
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<CompanyLinkUndoPayload>(logEntry)
    const before = payload?.before
    const after = payload?.after
    if (!before || !after) return
    ensureSnapshotScope(ctx, before)
    const scope = snapshotScope(before)
    const em = forkCompanyLinkWriteManager(ctx)
    let restored: CustomerCompanyLink | null = null
    await runLinkWrite(em, 'customers.company_links.update.undo', async () => {
      const types = await lockCompanyLinkTypes(em, scope, [after.linkTypeId, before.linkTypeId])
      const lockedCompanyIds = await lockCompanyRows(em, scope, [before.sourceCompanyEntityId, before.targetCompanyEntityId])
      const row = await lockLinkRow(em, scope, before.id)
      if (!row || row.deletedAt) throw await companyLinkError('company_link_not_found')
      await assertStateMatches(row, after)
      const type = await requireActiveType(types, before.linkTypeId)
      await assertTypeShapeUnchanged(type, before)
      const pair = await validatePair(em, scope, {
        type,
        lockedCompanyIds,
        sourceCompanyId: before.sourceCompanyEntityId,
        targetCompanyId: before.targetCompanyEntityId,
        excludeLinkId: row.id,
        checkCardinality: false,
      })
      row.linkTypeId = type.id
      row.dependencyType = type.dependencyType
      row.sourceCompanyEntityId = pair.sourceCompanyId
      row.targetCompanyEntityId = pair.targetCompanyId
      row.updatedAt = new Date()
      restored = row
    })
    if (restored) await emitLinkSideEffects(ctx, 'updated', restored, true)
  },
  redo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<CompanyLinkUndoPayload>(logEntry)
    const undone = payload?.before
    const target = payload?.after
    if (!undone || !target) throw await companyLinkError('company_link_not_found')
    ensureSnapshotScope(ctx, undone)
    const scope = snapshotScope(undone)
    const em = forkCompanyLinkWriteManager(ctx)
    let before: CompanyLinkSnapshot | null = null
    let updated: CustomerCompanyLink | null = null
    await runLinkWrite(em, 'customers.company_links.update.redo', async () => {
      const types = await lockCompanyLinkTypes(em, scope, [undone.linkTypeId, target.linkTypeId])
      const lockedCompanyIds = await lockCompanyRows(em, scope, [target.sourceCompanyEntityId, target.targetCompanyEntityId])
      const row = await lockLinkForRedo(em, ctx, undone)
      const type = await requireActiveType(types, target.linkTypeId)
      await assertTypeShapeUnchanged(type, target)
      const pair = await validatePair(em, scope, {
        type,
        lockedCompanyIds,
        sourceCompanyId: target.sourceCompanyEntityId,
        targetCompanyId: target.targetCompanyEntityId,
        excludeLinkId: row.id,
        checkCardinality: false,
      })
      before = toSnapshot(row)
      row.linkTypeId = type.id
      row.dependencyType = type.dependencyType
      row.sourceCompanyEntityId = pair.sourceCompanyId
      row.targetCompanyEntityId = pair.targetCompanyId
      row.updatedAt = new Date()
      updated = row
    })
    const row = updated as unknown as CustomerCompanyLink
    await emitLinkSideEffects(ctx, 'updated', row)
    const result = { linkId: row.id }
    lockedSnapshots.set(result, { before, after: toSnapshot(row) })
    return result
  },
}

const deleteCompanyLinkCommand: CommandHandler<CompanyLinkDeleteInput, CompanyLinkResult> = {
  id: 'customers.company_links.delete',
  async execute(rawInput, ctx) {
    const parsed = companyLinkDeleteSchema.parse(rawInput)
    const em = forkCompanyLinkWriteManager(ctx)
    const target = await loadScopedLinkTarget(em, ctx, parsed.id)
    const scope = { tenantId: target.tenantId, organizationId: target.organizationId }
    let before: CompanyLinkSnapshot | null = null
    let deleted: CustomerCompanyLink | null = null
    await runLinkWrite(em, 'customers.company_links.delete', async () => {
      await lockCompanyLinkTypes(em, scope, [target.linkTypeId])
      const current = await lockCurrentLink(em, ctx, target)
      before = toSnapshot(current)
      current.deletedAt = new Date()
      current.updatedAt = new Date()
      deleted = current
    })
    const row = deleted as unknown as CustomerCompanyLink
    await emitLinkSideEffects(ctx, 'deleted', row)
    const result = { linkId: row.id }
    lockedSnapshots.set(result, { before, after: toSnapshot(row) })
    return result
  },
  buildLog: async ({ result }) => {
    const { translate } = await resolveTranslations()
    return buildLinkLog(translate, 'customers.audit.companyLinks.delete', 'Remove company relationship', lockedSnapshots.get(result))
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<CompanyLinkUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    ensureSnapshotScope(ctx, before)
    const scope = snapshotScope(before)
    const em = forkCompanyLinkWriteManager(ctx)
    let restored: CustomerCompanyLink | null = null
    await runLinkWrite(em, 'customers.company_links.delete.undo', async () => {
      const types = await lockCompanyLinkTypes(em, scope, [before.linkTypeId])
      const lockedCompanyIds = await lockCompanyRows(em, scope, [before.sourceCompanyEntityId, before.targetCompanyEntityId])
      const row = await lockLinkRow(em, scope, before.id)
      if (!row) {
        const companyGone = !lockedCompanyIds.has(before.sourceCompanyEntityId) || !lockedCompanyIds.has(before.targetCompanyEntityId)
        throw await companyLinkError(companyGone ? 'company_link_company_not_found' : 'company_link_not_found')
      }
      if (!row.deletedAt) return
      await assertStateMatches(row, payload?.after)
      const type = await requireActiveType(types, before.linkTypeId)
      await assertTypeShapeUnchanged(type, before)
      const pair = await validatePair(em, scope, {
        type,
        lockedCompanyIds,
        sourceCompanyId: before.sourceCompanyEntityId,
        targetCompanyId: before.targetCompanyEntityId,
        excludeLinkId: row.id,
        checkCardinality: true,
      })
      row.sourceCompanyEntityId = pair.sourceCompanyId
      row.targetCompanyEntityId = pair.targetCompanyId
      row.deletedAt = null
      row.updatedAt = new Date()
      restored = row
    })
    if (restored) await emitLinkSideEffects(ctx, 'created', restored, true)
  },
  redo: async ({ logEntry, ctx }) => {
    const undone = extractUndoPayload<CompanyLinkUndoPayload>(logEntry)?.before
    if (!undone) throw await companyLinkError('company_link_not_found')
    ensureSnapshotScope(ctx, undone)
    const scope = snapshotScope(undone)
    const em = forkCompanyLinkWriteManager(ctx)
    let before: CompanyLinkSnapshot | null = null
    let deleted: CustomerCompanyLink | null = null
    await runLinkWrite(em, 'customers.company_links.delete.redo', async () => {
      await lockCompanyLinkTypes(em, scope, [undone.linkTypeId])
      const row = await lockLinkForRedo(em, ctx, undone)
      before = toSnapshot(row)
      row.deletedAt = new Date()
      row.updatedAt = new Date()
      deleted = row
    })
    const row = deleted as unknown as CustomerCompanyLink
    await emitLinkSideEffects(ctx, 'deleted', row)
    const result = { linkId: row.id }
    lockedSnapshots.set(result, { before, after: toSnapshot(row) })
    return result
  },
}

registerCommand(createCompanyLinkCommand)
registerCommand(updateCompanyLinkCommand)
registerCommand(deleteCompanyLinkCommand)

export { createCompanyLinkCommand, updateCompanyLinkCommand, deleteCompanyLinkCommand }
