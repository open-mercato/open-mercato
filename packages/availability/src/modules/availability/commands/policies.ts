import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects, emitCrudUndoSideEffects, requireId } from '@open-mercato/shared/lib/commands/helpers'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { extractUndoPayload, type UndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { runCrudCommandWrite } from '@open-mercato/shared/lib/commands/runCrudCommandWrite'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError, badRequest, conflict, isUniqueViolation } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { CrudEventsConfig } from '@open-mercato/shared/lib/crud/types'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { E } from '#generated/entities.ids.generated'
import { AvailabilityPolicy } from '../data/entities'
import {
  availabilityPolicyCreateSchema,
  availabilityPolicyUpdateSchema,
  availabilityPolicyDeleteSchema,
  availabilityPolicyMergedConstraintsSchema,
  type AvailabilityPolicyCreateInput,
  type AvailabilityPolicyUpdateInput,
} from '../data/validators'
import { buildAvailabilityPolicyCommandWhere, ensureAvailabilityPolicyCommandScope } from './scope'
import { findCatalogTargetIssue, type CatalogTarget, type CatalogTargetIssue } from '../lib/catalogTarget'

const AVAILABILITY_POLICY_ENTITY_ID = E.availability.availability_policy

const policyCrudEvents: CrudEventsConfig<AvailabilityPolicy> = {
  module: 'availability',
  entity: 'policy',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
  }),
}

type AvailabilityPolicySnapshot = {
  id: string
  organizationId: string
  tenantId: string
  storeId: string | null
  productId: string | null
  variantId: string | null
  isStockManaged: boolean | null
  allowBackorder: boolean
  backorderLeadTimeDays: number | null
  preorderReleaseAt: string | null
  lowStockThreshold: number | null
  minOrderQuantity: number | null
  maxOrderQuantity: number | null
  quantityIncrement: number | null
  hideWhenOutOfStock: boolean
  isActive: boolean
  createdAt: string
  updatedAt: string
}

type AvailabilityPolicyUndoPayload = UndoPayload<AvailabilityPolicySnapshot>

const lockedUpdateSnapshots = new WeakMap<{ policyId: string }, AvailabilityPolicySnapshot>()

function toSnapshot(record: AvailabilityPolicy): AvailabilityPolicySnapshot {
  return {
    id: record.id,
    organizationId: record.organizationId,
    tenantId: record.tenantId,
    storeId: record.storeId ?? null,
    productId: record.productId ?? null,
    variantId: record.variantId ?? null,
    isStockManaged: record.isStockManaged ?? null,
    allowBackorder: !!record.allowBackorder,
    backorderLeadTimeDays: record.backorderLeadTimeDays ?? null,
    preorderReleaseAt: record.preorderReleaseAt ? record.preorderReleaseAt.toISOString() : null,
    lowStockThreshold: record.lowStockThreshold ?? null,
    minOrderQuantity: record.minOrderQuantity ?? null,
    maxOrderQuantity: record.maxOrderQuantity ?? null,
    quantityIncrement: record.quantityIncrement ?? null,
    hideWhenOutOfStock: !!record.hideWhenOutOfStock,
    isActive: !!record.isActive,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  }
}

const policyIdSchema = z.string().uuid()

// `prepare` runs before `execute` parses the input, so a malformed id must not reach
// Postgres here (a uuid column cast error is a 500); `execute`'s schema rejects it.
async function loadSnapshot(
  em: EntityManager,
  id: string,
  ctx: CommandRuntimeContext,
): Promise<AvailabilityPolicySnapshot | null> {
  if (!policyIdSchema.safeParse(id).success) return null
  const record = await em.findOne(AvailabilityPolicy, buildAvailabilityPolicyCommandWhere<AvailabilityPolicy>(ctx, { id }))
  if (!record) return null
  ensureAvailabilityPolicyCommandScope(ctx, record)
  return toSnapshot(record)
}

function applyUndoSnapshot(record: AvailabilityPolicy, snapshot: AvailabilityPolicySnapshot): void {
  record.storeId = snapshot.storeId
  record.productId = snapshot.productId
  record.variantId = snapshot.variantId
  record.isStockManaged = snapshot.isStockManaged
  record.allowBackorder = snapshot.allowBackorder
  record.backorderLeadTimeDays = snapshot.backorderLeadTimeDays
  record.preorderReleaseAt = snapshot.preorderReleaseAt ? new Date(snapshot.preorderReleaseAt) : null
  record.lowStockThreshold = snapshot.lowStockThreshold
  record.minOrderQuantity = snapshot.minOrderQuantity
  record.maxOrderQuantity = snapshot.maxOrderQuantity
  record.quantityIncrement = snapshot.quantityIncrement
  record.hideWhenOutOfStock = snapshot.hideWhenOutOfStock
  record.isActive = snapshot.isActive
  record.updatedAt = new Date()
}

async function emitPolicyUndoSideEffects(
  ctx: CommandRuntimeContext,
  action: 'created' | 'updated' | 'deleted',
  record: AvailabilityPolicy,
): Promise<void> {
  const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
  await emitCrudUndoSideEffects({
    dataEngine,
    action,
    entity: record,
    identifiers: { id: record.id, organizationId: record.organizationId, tenantId: record.tenantId },
    events: policyCrudEvents,
  })
}

async function throwDuplicateTargetConflict(): Promise<never> {
  const { translate } = await resolveTranslations()
  throw conflict(translate('availability.policies.errors.duplicateTarget', 'A policy already exists for this store/product/variant combination.'))
}

const catalogTargetIssueMessages: Record<CatalogTargetIssue, { key: string; fallback: string }> = {
  productNotFound: { key: 'availability.errors.productNotFound', fallback: 'No such product' },
  variantNotFound: { key: 'availability.errors.variantNotFound', fallback: 'No such variant' },
  variantProductMismatch: {
    key: 'availability.check.errors.variantProductMismatch',
    fallback: 'The variant does not belong to the selected product',
  },
}

// A policy row naming a variant of another product, or a missing variant, would silently
// decide another item's availability. A row for a product the catalog does not (yet)
// have decides nothing, so the product itself is not looked up.
async function assertPolicyCatalogTarget(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  target: CatalogTarget,
): Promise<void> {
  const issue = await findCatalogTargetIssue(em, ctx.container, target, { checkProduct: false })
  if (!issue) return
  const { translate } = await resolveTranslations()
  const message = catalogTargetIssueMessages[issue]
  throw badRequest(translate(message.key, message.fallback))
}

async function throwUndoConflict(): Promise<never> {
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(409, {
    error: translate(
      'availability.policies.errors.undoConflict',
      'This policy changed since the action you are undoing. Undo was refused.',
    ),
    code: 'availability.policies.errors.undoConflict',
  })
}

function withoutTimestamps(snapshot: AvailabilityPolicySnapshot): Omit<AvailabilityPolicySnapshot, 'createdAt' | 'updatedAt'> {
  const { createdAt: _createdAt, updatedAt: _updatedAt, ...content } = snapshot
  return content
}

async function lockUnchangedPolicy(
  em: EntityManager,
  after: AvailabilityPolicySnapshot,
): Promise<{ record: AvailabilityPolicy | null; stale: boolean }> {
  const record = await findOneWithDecryption(
    em,
    AvailabilityPolicy,
    { id: after.id, tenantId: after.tenantId, organizationId: after.organizationId },
    { lockMode: LockMode.PESSIMISTIC_WRITE },
    { tenantId: after.tenantId, organizationId: after.organizationId },
  )
  if (!record) return { record: null, stale: false }
  const stale = record.deletedAt != null || !isDeepStrictEqual(withoutTimestamps(toSnapshot(record)), withoutTimestamps(after))
  return { record, stale }
}

async function flushUndo(em: EntityManager): Promise<void> {
  try {
    await em.flush()
  } catch (err) {
    if (isUniqueViolation(err, 'availability_policies_scope_target_unique')) await throwDuplicateTargetConflict()
    throw err
  }
}

const createPolicyCommand: CommandHandler<AvailabilityPolicyCreateInput, { policyId: string }> = {
  id: 'availability.policies.create',
  replayAuthorization: { features: ['availability.policies.manage'] },
  async execute(input, ctx) {
    const parsed = availabilityPolicyCreateSchema.parse(input)
    ensureAvailabilityPolicyCommandScope(ctx, parsed)
    await assertPolicyCatalogTarget((ctx.container.resolve('em') as EntityManager).fork(), ctx, {
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
      productId: parsed.productId,
      variantId: parsed.variantId,
    })

    const record = new AvailabilityPolicy()
    record.organizationId = parsed.organizationId
    record.tenantId = parsed.tenantId
    record.storeId = parsed.storeId ?? null
    record.productId = parsed.productId ?? null
    record.variantId = parsed.variantId ?? null
    record.isStockManaged = parsed.isStockManaged ?? null
    record.allowBackorder = parsed.allowBackorder ?? false
    record.backorderLeadTimeDays = parsed.backorderLeadTimeDays ?? null
    record.preorderReleaseAt = parsed.preorderReleaseAt ?? null
    record.lowStockThreshold = parsed.lowStockThreshold ?? null
    record.minOrderQuantity = parsed.minOrderQuantity ?? null
    record.maxOrderQuantity = parsed.maxOrderQuantity ?? null
    record.quantityIncrement = parsed.quantityIncrement ?? null
    record.hideWhenOutOfStock = parsed.hideWhenOutOfStock ?? false
    record.isActive = parsed.isActive ?? true

    try {
      await runCrudCommandWrite({
        ctx,
        entityId: AVAILABILITY_POLICY_ENTITY_ID,
        action: 'created',
        scope: { tenantId: record.tenantId, organizationId: record.organizationId },
        events: policyCrudEvents,
        sideEffect: () => ({
          entity: record,
          identifiers: { id: record.id, organizationId: record.organizationId, tenantId: record.tenantId },
        }),
        phases: [({ em }) => { em.persist(record) }],
      })
    } catch (err) {
      if (isUniqueViolation(err, 'availability_policies_scope_target_unique')) await throwDuplicateTargetConflict()
      throw err
    }

    return { policyId: record.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return loadSnapshot(em, result.policyId, ctx)
  },
  buildLog: async ({ snapshots }) => {
    const after = snapshots.after as AvailabilityPolicySnapshot | undefined
    if (!after) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('availability.audit.create', 'Create availability policy'),
      resourceKind: 'availability.policy',
      resourceId: after.id,
      tenantId: after.tenantId,
      organizationId: after.organizationId,
      snapshotAfter: after,
      payload: { undo: { after } },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<AvailabilityPolicyUndoPayload>(logEntry)
    const after = payload?.after ?? null
    if (!after) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const { record, stale } = await em.transactional(async (tx) => {
      const locked = await lockUnchangedPolicy(tx, after)
      if (!locked.record || locked.stale) return locked
      locked.record.deletedAt = new Date()
      await tx.flush()
      return locked
    })
    if (stale) await throwUndoConflict()
    if (!record) return
    await emitPolicyUndoSideEffects(ctx, 'deleted', record)
  },
}

const updatePolicyCommand: CommandHandler<AvailabilityPolicyUpdateInput, { policyId: string }> = {
  id: 'availability.policies.update',
  replayAuthorization: { features: ['availability.policies.manage'] },
  prepareSnapshotInsideTransaction: true,
  async prepare(input, ctx) {
    requireId(input.id, 'Availability policy ID is required')
    const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager)
    const before = await loadSnapshot(em, input.id, ctx)
    return { before }
  },
  async execute(input, ctx) {
    requireId(input.id, 'Availability policy ID is required')
    const parsed = availabilityPolicyUpdateSchema.parse(input)

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const result = { policyId: parsed.id }
    let record!: AvailabilityPolicy

    try {
      await withAtomicFlush(em, [
        async () => {
          const current = await findOneWithDecryption(
            em,
            AvailabilityPolicy,
            buildAvailabilityPolicyCommandWhere<AvailabilityPolicy>(ctx, { id: parsed.id }),
            { lockMode: LockMode.PESSIMISTIC_WRITE },
          )
          if (!current) throw new CrudHttpError(404, { error: 'Availability policy not found' })
          ensureAvailabilityPolicyCommandScope(ctx, current)
          record = current
          result.policyId = record.id
          await ctx.beforeTransactionalWrite?.(em, input)

          const merged = {
            storeId: parsed.storeId !== undefined ? parsed.storeId : record.storeId,
            productId: parsed.productId !== undefined ? parsed.productId : record.productId,
            variantId: parsed.variantId !== undefined ? parsed.variantId : record.variantId,
            isStockManaged: parsed.isStockManaged !== undefined ? parsed.isStockManaged : record.isStockManaged,
            allowBackorder: parsed.allowBackorder !== undefined ? parsed.allowBackorder : record.allowBackorder,
            backorderLeadTimeDays:
              parsed.backorderLeadTimeDays !== undefined ? parsed.backorderLeadTimeDays : record.backorderLeadTimeDays,
            minOrderQuantity: parsed.minOrderQuantity !== undefined ? parsed.minOrderQuantity : record.minOrderQuantity,
            maxOrderQuantity: parsed.maxOrderQuantity !== undefined ? parsed.maxOrderQuantity : record.maxOrderQuantity,
          }
          availabilityPolicyMergedConstraintsSchema.parse(merged)
          if (parsed.productId !== undefined || parsed.variantId !== undefined) {
            await assertPolicyCatalogTarget(em, ctx, {
              tenantId: record.tenantId,
              organizationId: record.organizationId,
              productId: merged.productId,
              variantId: merged.variantId,
            })
          }

          if (parsed.storeId !== undefined) record.storeId = parsed.storeId
          if (parsed.productId !== undefined) record.productId = parsed.productId
          if (parsed.variantId !== undefined) record.variantId = parsed.variantId
          if (parsed.isStockManaged !== undefined) record.isStockManaged = parsed.isStockManaged
          if (parsed.allowBackorder !== undefined) record.allowBackorder = parsed.allowBackorder
          if (parsed.backorderLeadTimeDays !== undefined) record.backorderLeadTimeDays = parsed.backorderLeadTimeDays
          if (parsed.preorderReleaseAt !== undefined) record.preorderReleaseAt = parsed.preorderReleaseAt
          if (parsed.lowStockThreshold !== undefined) record.lowStockThreshold = parsed.lowStockThreshold
          if (parsed.minOrderQuantity !== undefined) record.minOrderQuantity = parsed.minOrderQuantity
          if (parsed.maxOrderQuantity !== undefined) record.maxOrderQuantity = parsed.maxOrderQuantity
          if (parsed.quantityIncrement !== undefined) record.quantityIncrement = parsed.quantityIncrement
          if (parsed.hideWhenOutOfStock !== undefined) record.hideWhenOutOfStock = parsed.hideWhenOutOfStock
          if (parsed.isActive !== undefined) record.isActive = parsed.isActive
          record.updatedAt = new Date()
        },
        () => { lockedUpdateSnapshots.set(result, toSnapshot(record)) },
      ], { transaction: true, label: 'availability.policies.update' })
    } catch (err) {
      if (isUniqueViolation(err, 'availability_policies_scope_target_unique')) await throwDuplicateTargetConflict()
      throw err
    }

    await emitCrudSideEffects({
      dataEngine: ctx.container.resolve<DataEngine>('dataEngine'),
      action: 'updated',
      entity: record,
      identifiers: { id: record.id, organizationId: record.organizationId, tenantId: record.tenantId },
      syncOrigin: null,
      events: policyCrudEvents,
    })

    return result
  },
  captureAfter: (_input, result) => lockedUpdateSnapshots.get(result),
  buildLog: async ({ snapshots }) => {
    const before = snapshots.before as AvailabilityPolicySnapshot | undefined
    const after = snapshots.after as AvailabilityPolicySnapshot | undefined
    if (!after) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('availability.audit.update', 'Update availability policy'),
      resourceKind: 'availability.policy',
      resourceId: after.id,
      tenantId: after.tenantId,
      organizationId: after.organizationId,
      snapshotBefore: before ?? undefined,
      snapshotAfter: after,
      payload: { undo: { before, after } },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<AvailabilityPolicyUndoPayload>(logEntry)
    const before = payload?.before ?? null
    if (!before) return
    const after = payload?.after ?? null
    if (!after) return throwUndoConflict()
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const { record, stale } = await em.transactional(async (tx) => {
      const locked = await lockUnchangedPolicy(tx, after)
      if (!locked.record || locked.stale) return locked
      if (before.productId !== after.productId || before.variantId !== after.variantId) {
        await assertPolicyCatalogTarget(tx, ctx, before)
      }
      applyUndoSnapshot(locked.record, before)
      await flushUndo(tx)
      return locked
    })
    if (stale) await throwUndoConflict()
    if (!record) return
    await emitPolicyUndoSideEffects(ctx, 'updated', record)
  },
}

const deletePolicyCommand: CommandHandler<{ id: string; organizationId: string; tenantId: string }, { policyId: string }> = {
  id: 'availability.policies.delete',
  replayAuthorization: { features: ['availability.policies.manage'] },
  async prepare(input, ctx) {
    requireId(input.id, 'Availability policy ID is required')
    const em = ctx.container.resolve('em') as EntityManager
    const before = await loadSnapshot(em, input.id, ctx)
    return { before }
  },
  async execute(input, ctx) {
    const parsed = availabilityPolicyDeleteSchema.parse(input)
    requireId(parsed.id, 'Availability policy ID is required')

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const record = await em.findOne(AvailabilityPolicy, buildAvailabilityPolicyCommandWhere<AvailabilityPolicy>(ctx, { id: parsed.id }))
    if (!record) throw new CrudHttpError(404, { error: 'Availability policy not found' })
    ensureAvailabilityPolicyCommandScope(ctx, record)

    await runCrudCommandWrite({
      ctx,
      em,
      entityId: AVAILABILITY_POLICY_ENTITY_ID,
      action: 'deleted',
      scope: { tenantId: record.tenantId, organizationId: record.organizationId },
      events: policyCrudEvents,
      sideEffect: () => ({
        entity: record,
        identifiers: { id: record.id, organizationId: record.organizationId, tenantId: record.tenantId },
      }),
      phases: [
        ({ em: forkedEm }) => {
          const target = forkedEm.getReference(AvailabilityPolicy, record.id)
          target.deletedAt = new Date()
        },
      ],
    })

    return { policyId: record.id }
  },
  buildLog: async ({ snapshots }) => {
    const before = snapshots.before as AvailabilityPolicySnapshot | undefined
    if (!before) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('availability.audit.delete', 'Delete availability policy'),
      resourceKind: 'availability.policy',
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      payload: { undo: { before } },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<AvailabilityPolicyUndoPayload>(logEntry)
    const before = payload?.before ?? null
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const record = await em.findOne(AvailabilityPolicy, { id: before.id })
    if (!record) return
    record.deletedAt = null
    record.updatedAt = new Date()
    await flushUndo(em)
    await emitPolicyUndoSideEffects(ctx, 'created', record)
  },
}

registerCommand(createPolicyCommand)
registerCommand(updatePolicyCommand)
registerCommand(deletePolicyCommand)

export { createPolicyCommand, updatePolicyCommand, deletePolicyCommand }
