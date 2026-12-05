import { randomUUID } from 'crypto'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { CrudHttpError, isUniqueViolation } from '@open-mercato/shared/lib/crud/errors'
import type { CrudEventsConfig, CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import { invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { FeatureTogglesService } from '@open-mercato/core/modules/feature_toggles/lib/feature-flag-check'
import type { JsonValue } from '@open-mercato/shared/lib/json'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { E } from '#generated/entities.ids.generated'
import {
  InventoryBalance,
  InventoryLot,
  InventoryMovement,
  InventoryReservation,
  PackingTask,
  PackingTaskLine,
  PickTask,
  PickWave,
  Warehouse,
  WarehouseLocation,
} from '../data/entities'
import {
  packingTaskCompleteSchema,
  packingTaskLinkShipmentSchema,
  packingTaskMarkLabelSchema,
  packingTaskRecordLinkBlockSchema,
  packingTaskRequestLabelSchema,
  packingTaskShipmentLinksSchema,
  packingTaskShipSchema,
  packingTaskStartSchema,
  type PackingTaskCompleteInput,
  type PackingTaskLinkShipmentInput,
  type PackingTaskMarkLabelInput,
  type PackingTaskRecordLinkBlockInput,
  type PackingTaskRequestLabelInput,
  type PackingTaskShipmentLinksInput,
  type PackingTaskShipInput,
  type PackingTaskStartInput,
} from '../data/validators'
import { emitWmsEvent } from '../events'
import { resolveWmsIntegrationToggleEnabled } from '../lib/wmsIntegrationToggles'
import {
  bucketLedgerState,
  recomputeAllocationState,
  type ReservationAllocationBucket,
  type ReservationAllocationState,
  type ReservationBucketState,
} from '../lib/reservationBuckets'
import { withRequiredFeatures } from './featureGuard'
import {
  ensureOrganizationScope,
  ensureTenantScope,
  inventoryBalanceCrudEvents,
  inventoryBalanceCrudIndexer,
  inventoryMovementCrudEvents,
  inventoryMovementCrudIndexer,
  inventoryReservationCrudEvents,
  inventoryReservationCrudIndexer,
  toNumericString,
} from './shared'

type Scope = { tenantId: string; organizationId: string }

type CompletedLine = {
  packingTaskLineId: string
  pickTaskId: string
  catalogVariantId: string
  lotId: string | null
  serialNumber: string | null
  quantity: string
}

function resolveEm(ctx: CommandRuntimeContext): EntityManager {
  return (ctx.container.resolve('em') as EntityManager).fork()
}

async function runInTransaction<TResult>(
  em: EntityManager,
  operation: (trx: EntityManager) => Promise<TResult>,
): Promise<TResult> {
  const transactionalEm = em as EntityManager & {
    transactional?: (callback: (trx: EntityManager) => Promise<TResult>) => Promise<TResult>
  }
  if (typeof transactionalEm.transactional === 'function') {
    return transactionalEm.transactional((trx) => operation(trx))
  }
  return operation(em)
}

function relationId(value: { id?: string } | string | null | undefined): string | null {
  if (typeof value === 'string') return value
  return typeof value?.id === 'string' ? value.id : null
}

function quantityText(value: unknown): string {
  if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return '0'
}

async function dataEngineOf(ctx: CommandRuntimeContext): Promise<DataEngine | null> {
  try {
    return ctx.container.resolve('dataEngine') as DataEngine
  } catch {
    return null
  }
}

async function invalidatePackingQueue(ctx: CommandRuntimeContext, task: PackingTask, reason: string): Promise<void> {
  await invalidateCrudCache(
    ctx.container,
    'wms.packingTask',
    { id: task.id, organizationId: task.organizationId, tenantId: task.tenantId },
    task.tenantId,
    reason,
    ['PackingTask', 'PickWave'],
  )
}

async function emitUpdated(ctx: CommandRuntimeContext, entity: PackingTask): Promise<void> {
  const dataEngine = await dataEngineOf(ctx)
  if (!dataEngine) return
  await emitCrudSideEffects({
    dataEngine,
    action: 'updated',
    entity,
    identifiers: {
      id: entity.id,
      organizationId: entity.organizationId,
      tenantId: entity.tenantId,
    },
    indexer: { entityType: E.wms.packing_task },
  })
}

async function lockWave(em: EntityManager, ctx: CommandRuntimeContext, waveId: string, scope: Scope) {
  const wave = await findOneWithDecryption(
    em,
    PickWave,
    { id: waveId, deletedAt: null },
    { lockMode: LockMode.PESSIMISTIC_WRITE },
    scope,
  )
  if (!wave) throw new CrudHttpError(404, { error: 'Pick wave not found.' })
  ensureTenantScope(ctx, wave.tenantId)
  ensureOrganizationScope(ctx, wave.organizationId)
  return wave
}

async function lockPackingTask(em: EntityManager, ctx: CommandRuntimeContext, taskId: string, scope: Scope) {
  const task = await findOneWithDecryption(
    em,
    PackingTask,
    { id: taskId, deletedAt: null },
    { lockMode: LockMode.PESSIMISTIC_WRITE },
    scope,
  )
  if (!task) throw new CrudHttpError(404, { error: 'Packing task not found.' })
  ensureTenantScope(ctx, task.tenantId)
  ensureOrganizationScope(ctx, task.organizationId)
  return task
}

async function lockWaveThenPackingTask(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  taskId: string,
  scope: Scope,
) {
  const preview = await findOneWithDecryption(em, PackingTask, { id: taskId, deletedAt: null }, undefined, scope)
  if (!preview) throw new CrudHttpError(404, { error: 'Packing task not found.' })
  const waveId = relationId(preview.pickWave)
  if (!waveId) throw new CrudHttpError(404, { error: 'Pick wave not found.' })
  const wave = await lockWave(em, ctx, waveId, scope)
  const task = await lockPackingTask(em, ctx, taskId, scope)
  return { wave, task }
}

async function loadLines(em: EntityManager, scope: Scope, taskId: string): Promise<PackingTaskLine[]> {
  const lines = await findWithDecryption(
    em,
    PackingTaskLine,
    { packingTask: taskId, organizationId: scope.organizationId, deletedAt: null },
    undefined,
    scope,
  )
  return lines
    .filter((line) => line.deletedAt == null)
    .sort((left, right) => left.id.localeCompare(right.id))
}

const startPackingTaskCommand: CommandHandler<PackingTaskStartInput, { ok: true }> = {
  id: 'wms.packing-tasks.start',
  isUndoable: false,
  async execute(rawInput, ctx) {
    const parsed = packingTaskStartSchema.parse(rawInput ?? {})
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope: Scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
    const em = resolveEm(ctx)
    const task = await runInTransaction(em, async (trx) => {
      const locked = await lockWaveThenPackingTask(trx, ctx, parsed.id, scope)
      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: 'wms.packingTask',
        resourceId: locked.task.id,
        current: locked.task.updatedAt,
        request: ctx.request ?? null,
      })
      if (locked.task.status !== 'open') throw new CrudHttpError(409, { error: 'packing_not_open' })
      locked.task.status = 'in_progress'
      await trx.flush()
      return locked.task
    })
    await emitUpdated(ctx, task)
    return { ok: true as const }
  },
  buildLog: async ({ input, ctx }) => {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('wms.audit.packingTask.start', 'Start packing task'),
      resourceKind: 'wms.packingTask',
      context: { cacheAliases: ['PackingTask', 'PickWave'] },
      resourceId: input?.id ?? null,
      tenantId: input?.tenantId ?? ctx.auth?.tenantId ?? null,
      organizationId: input?.organizationId ?? ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
    }
  },
}

const completePackingTaskCommand: CommandHandler<PackingTaskCompleteInput, { ok: true; status: 'done' }> = {
  id: 'wms.packing-tasks.complete',
  isUndoable: false,
  async execute(rawInput, ctx) {
    const parsed = packingTaskCompleteSchema.parse(rawInput ?? {})
    if (parsed.quantityPacked !== undefined) {
      throw new CrudHttpError(422, { error: 'packing_quantity_not_accepted' })
    }
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope: Scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
    const em = resolveEm(ctx)
    const outcome = await runInTransaction(em, async (trx) => {
      const locked = await lockWaveThenPackingTask(trx, ctx, parsed.id, scope)
      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: 'wms.packingTask',
        resourceId: locked.task.id,
        current: locked.task.updatedAt,
        request: ctx.request ?? null,
      })
      if (locked.task.status !== 'in_progress') {
        throw new CrudHttpError(409, { error: 'packing_not_in_progress' })
      }
      const lines = await loadLines(trx, scope, locked.task.id)
      const payloadLines: CompletedLine[] = lines.map((line) => {
        const quantity = quantityText(line.quantityPicked)
        line.quantityPacked = quantity
        return {
          packingTaskLineId: line.id,
          pickTaskId: line.pickTaskId,
          catalogVariantId: line.catalogVariantId,
          lotId: line.lotId ?? null,
          serialNumber: line.serialNumber ?? null,
          quantity,
        }
      })
      locked.task.status = 'done'
      await trx.flush()
      return { task: locked.task, lines: payloadLines }
    })
    await emitUpdated(ctx, outcome.task)
    await emitWmsEvent('wms.packing.completed', {
      packingTaskId: outcome.task.id,
      pickWaveId: relationId(outcome.task.pickWave),
      warehouseId: relationId(outcome.task.warehouse),
      salesOrderId: outcome.task.salesOrderId,
      packLocationId: outcome.task.packLocationId,
      lines: outcome.lines,
      tenantId: outcome.task.tenantId,
      organizationId: outcome.task.organizationId,
    }).catch(() => undefined)
    return { ok: true as const, status: 'done' as const }
  },
  buildLog: async ({ input, ctx }) => {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('wms.audit.packingTask.complete', 'Complete packing task'),
      resourceKind: 'wms.packingTask',
      context: { cacheAliases: ['PackingTask', 'PickWave'] },
      resourceId: input?.id ?? null,
      tenantId: input?.tenantId ?? ctx.auth?.tenantId ?? null,
      organizationId: input?.organizationId ?? ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
    }
  },
}

function assertSystemDispatch(ctx: CommandRuntimeContext): void {
  if (ctx.auth) throw new CrudHttpError(403, { error: 'wms.system_only' })
}

function metadataRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return { ...(value as Record<string, unknown>) }
}

function writeMetadata(task: PackingTask, metadata: Record<string, unknown>): void {
  task.metadata = (Object.keys(metadata).length > 0 ? metadata : null) as PackingTask['metadata']
}

function clearLinkBlockReason(task: PackingTask): boolean {
  const metadata = metadataRecord(task.metadata)
  if (metadata.linkBlockReason === undefined) return false
  delete metadata.linkBlockReason
  writeMetadata(task, metadata)
  return true
}

const SHIPMENT_LINK_INDEX = 'wms_packing_tasks_org_shipment_unique_idx'

const linkPackingShipmentCommand: CommandHandler<PackingTaskLinkShipmentInput, { ok: true; salesShipmentId: string }> = {
  id: 'wms.packing-tasks.link-shipment',
  isUndoable: false,
  async execute(rawInput, ctx) {
    assertSystemDispatch(ctx)
    const parsed = packingTaskLinkShipmentSchema.parse(rawInput ?? {})
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope: Scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
    const em = resolveEm(ctx)
    const linked = await runInTransaction(em, async (trx) => {
      const locked = await lockWaveThenPackingTask(trx, ctx, parsed.id, scope)
      if (locked.task.salesShipmentId === parsed.salesShipmentId) {
        const changed = clearLinkBlockReason(locked.task)
        if (changed) {
          locked.task.updatedAt = new Date()
          await trx.flush()
        }
        return { task: locked.task, changed }
      }
      if (locked.task.salesShipmentId) {
        throw new CrudHttpError(409, { error: 'shipment_already_linked' })
      }
      const occupied = await findWithDecryption(
        trx,
        PackingTask,
        { salesShipmentId: parsed.salesShipmentId, deletedAt: null },
        undefined,
        scope,
      )
      const taken = occupied.some((row) => row.id !== locked.task.id && row.deletedAt == null && row.salesShipmentId === parsed.salesShipmentId)
      if (taken) throw new CrudHttpError(409, { error: 'shipment_already_linked' })
      const previousShipmentId = locked.task.salesShipmentId ?? null
      const previousMetadata = locked.task.metadata
      locked.task.salesShipmentId = parsed.salesShipmentId
      clearLinkBlockReason(locked.task)
      locked.task.updatedAt = new Date()
      try {
        await trx.flush()
      } catch (error) {
        locked.task.salesShipmentId = previousShipmentId
        locked.task.metadata = previousMetadata
        if (isUniqueViolation(error, SHIPMENT_LINK_INDEX)) {
          throw new CrudHttpError(409, { error: 'shipment_already_linked' })
        }
        throw error
      }
      return { task: locked.task, changed: true }
    })
    if (linked.changed) {
      await emitUpdated(ctx, linked.task)
      await invalidatePackingQueue(ctx, linked.task, 'wms.packing-tasks.link-shipment')
    }
    return { ok: true as const, salesShipmentId: parsed.salesShipmentId }
  },
  buildLog: async ({ input, ctx }) => ({
    skipLog: true,
    actionLabel: '[internal] Link packing shipment',
    resourceKind: 'wms.packingTask',
    context: { cacheAliases: ['PackingTask', 'PickWave'] },
    resourceId: input?.id ?? null,
    tenantId: input?.tenantId ?? ctx.auth?.tenantId ?? null,
    organizationId: input?.organizationId ?? ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
  }),
}

const packingShipmentLinksCommand: CommandHandler<
  PackingTaskShipmentLinksInput,
  { salesShipmentId: string | null; occupiedShipmentIds: string[] }
> = {
  id: 'wms.packing-tasks.shipment-links',
  isUndoable: false,
  async execute(rawInput, ctx) {
    assertSystemDispatch(ctx)
    const parsed = packingTaskShipmentLinksSchema.parse(rawInput ?? {})
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope: Scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
    const em = resolveEm(ctx)
    const task = await findOneWithDecryption(em, PackingTask, { id: parsed.id, deletedAt: null }, undefined, scope)
    if (!task) throw new CrudHttpError(404, { error: 'Packing task not found.' })
    ensureTenantScope(ctx, task.tenantId)
    ensureOrganizationScope(ctx, task.organizationId)
    const linked = await findWithDecryption(
      em,
      PackingTask,
      { salesShipmentId: { $ne: null }, deletedAt: null },
      undefined,
      scope,
    )
    const occupiedShipmentIds = linked
      .filter((row) => row.id !== task.id && row.deletedAt == null && typeof row.salesShipmentId === 'string')
      .map((row) => row.salesShipmentId as string)
    return { salesShipmentId: task.salesShipmentId ?? null, occupiedShipmentIds }
  },
}

const recordPackingLinkBlockCommand: CommandHandler<PackingTaskRecordLinkBlockInput, { ok: true }> = {
  id: 'wms.packing-tasks.record-link-block',
  isUndoable: false,
  async execute(rawInput, ctx) {
    assertSystemDispatch(ctx)
    const parsed = packingTaskRecordLinkBlockSchema.parse(rawInput ?? {})
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope: Scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
    const em = resolveEm(ctx)
    const recorded = await runInTransaction(em, async (trx) => {
      const locked = await lockWaveThenPackingTask(trx, ctx, parsed.id, scope)
      if (locked.task.salesShipmentId) return { task: locked.task, changed: false }
      const metadata = metadataRecord(locked.task.metadata)
      if (parsed.reason == null) delete metadata.linkBlockReason
      else metadata.linkBlockReason = parsed.reason
      writeMetadata(locked.task, metadata)
      locked.task.updatedAt = new Date()
      await trx.flush()
      return { task: locked.task, changed: true }
    })
    if (recorded.changed) {
      await emitUpdated(ctx, recorded.task)
      await invalidatePackingQueue(ctx, recorded.task, 'wms.packing-tasks.record-link-block')
    }
    return { ok: true as const }
  },
}

const QUANTITY_EPSILON = 0.000001

type ShipResponse = { ok: true; status: 'shipped'; movementIds: string[] }

type ShipLinePlan = {
  line: PackingTaskLine
  reservation: InventoryReservation
  balanceId: string
  quantity: number
}

function toNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

function canonicalQuantity(value: number): string {
  const text = value.toFixed(4).replace(/\.?0+$/, '')
  return text.length > 0 ? text : '0'
}

function setNumeric(target: { [key: string]: unknown }, key: string, value: number) {
  target[key] = toNumericString(value)
}

function readMetadata(value: JsonValue | null | undefined): Record<string, JsonValue> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return { ...(value as Record<string, JsonValue>) }
}

function readBuckets(reservation: InventoryReservation): {
  metadata: Record<string, JsonValue>
  buckets: ReservationAllocationBucket[]
  allocationState: ReservationAllocationState | undefined
} {
  const metadata = readMetadata(reservation.metadata ?? null)
  const raw = Array.isArray(metadata.allocatedBuckets) ? metadata.allocatedBuckets : []
  const allocationState =
    metadata.allocationState === 'reserved' || metadata.allocationState === 'partial' || metadata.allocationState === 'allocated'
      ? metadata.allocationState
      : undefined
  const buckets = raw.flatMap((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return []
    const bucket = entry as Record<string, JsonValue>
    const quantity = toNumber(bucket.quantity)
    if (!(quantity > 0)) return []
    const state: ReservationBucketState | undefined =
      bucket.state === 'reserved' || bucket.state === 'allocated' ? bucket.state : undefined
    const parsed: ReservationAllocationBucket = {
      balanceId: typeof bucket.balanceId === 'string' ? bucket.balanceId : undefined,
      locationId: typeof bucket.locationId === 'string' ? bucket.locationId : '',
      lotId: typeof bucket.lotId === 'string' ? bucket.lotId : null,
      serialNumber: typeof bucket.serialNumber === 'string' ? bucket.serialNumber : null,
      quantity,
      state,
    }
    return [parsed]
  })
  return { metadata, buckets, allocationState }
}

function writeBuckets(
  reservation: InventoryReservation,
  metadata: Record<string, JsonValue>,
  buckets: ReservationAllocationBucket[],
) {
  reservation.metadata = {
    ...metadata,
    allocatedBuckets: buckets as unknown as JsonValue,
    allocationState: recomputeAllocationState(buckets),
  }
}

function recomputeWaveStatus(wave: PickWave, tasks: PickTask[], packingTasks: PackingTask[]) {
  if (wave.status === 'draft') return
  const active = tasks.filter((task) => !task.deletedAt)
  const livePacking = packingTasks.filter((task) => !task.deletedAt)
  if (active.length === 0 && livePacking.length === 0) return
  if (active.every((task) => task.status === 'cancelled') && livePacking.length === 0) {
    wave.status = 'cancelled'
    return
  }
  const packingStillOpen = livePacking.some((task) => task.status !== 'shipped')
  if (active.some((task) => task.status === 'in_progress') || packingStillOpen) {
    wave.status = 'in_progress'
    return
  }
  if (active.some((task) => task.status === 'open')) {
    wave.status = 'released'
    return
  }
  wave.status = 'completed'
}

function actorId(ctx: CommandRuntimeContext): string {
  return typeof ctx.auth?.sub === 'string' && ctx.auth.sub.length > 0
    ? ctx.auth.sub
    : '00000000-0000-4000-8000-000000000000'
}

function shipMovementKey(taskId: string, lineId: string): string {
  return `ship:${taskId}:${lineId}`
}

async function requirePackLocation(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  warehouseId: string,
  packLocationId: string,
  scope: Scope,
) {
  const warehouse = await findOneWithDecryption(
    em,
    Warehouse,
    { id: warehouseId, deletedAt: null },
    undefined,
    scope,
  )
  if (!warehouse?.packLocationId || warehouse.packLocationId !== packLocationId) {
    throw new CrudHttpError(409, { error: 'pack_location_missing' })
  }
  const location = await findOneWithDecryption(
    em,
    WarehouseLocation,
    { id: warehouse.packLocationId, deletedAt: null },
    undefined,
    scope,
  )
  if (!location || !location.isActive || location.type !== 'staging') {
    throw new CrudHttpError(409, { error: 'pack_location_missing' })
  }
  ensureTenantScope(ctx, location.tenantId)
  ensureOrganizationScope(ctx, location.organizationId)
  if (relationId(location.warehouse) !== warehouse.id) {
    throw new CrudHttpError(409, { error: 'pack_location_missing' })
  }
  return location
}

function consumeAllocatedBucket(
  reservation: InventoryReservation,
  working: Map<string, ReservationAllocationBucket[]>,
  packLocationId: string,
  line: PackingTaskLine,
  quantity: number,
): string {
  const { allocationState } = readBuckets(reservation)
  const buckets = working.get(reservation.id) ?? []
  const index = buckets.findIndex((bucket) =>
    bucket.locationId === packLocationId
    && typeof bucket.balanceId === 'string'
    && (bucket.lotId ?? null) === (line.lotId ?? null)
    && (bucket.serialNumber ?? null) === (line.serialNumber ?? null)
    && bucketLedgerState(bucket, allocationState) === 'allocated'
    && bucket.quantity + QUANTITY_EPSILON >= quantity,
  )
  if (index < 0) throw new CrudHttpError(409, { error: 'insufficient_stock' })
  const bucket = buckets[index]!
  const balanceId = bucket.balanceId
  if (!balanceId) throw new CrudHttpError(409, { error: 'invalid_tracking_state' })
  bucket.quantity -= quantity
  if (bucket.quantity <= QUANTITY_EPSILON) buckets.splice(index, 1)
  return balanceId
}

function applyShipLine(
  reservation: InventoryReservation,
  balance: InventoryBalance,
  packLocationId: string,
  line: PackingTaskLine,
  quantity: number,
) {
  if (toNumber(balance.quantityOnHand) + QUANTITY_EPSILON < quantity) {
    throw new CrudHttpError(409, { error: 'insufficient_stock' })
  }
  if (toNumber(balance.quantityAllocated) + QUANTITY_EPSILON < quantity) {
    throw new CrudHttpError(409, { error: 'insufficient_stock' })
  }
  const { metadata, buckets, allocationState } = readBuckets(reservation)
  const index = buckets.findIndex((bucket) =>
    bucket.balanceId === balance.id
    && bucket.locationId === packLocationId
    && (bucket.lotId ?? null) === (line.lotId ?? null)
    && (bucket.serialNumber ?? null) === (line.serialNumber ?? null)
    && bucketLedgerState(bucket, allocationState) === 'allocated'
    && bucket.quantity + QUANTITY_EPSILON >= quantity,
  )
  if (index < 0) throw new CrudHttpError(409, { error: 'insufficient_stock' })
  const bucket = buckets[index]!
  const next = buckets.filter((_, bucketIndex) => bucketIndex !== index)
  const leftover = bucket.quantity - quantity
  if (leftover > QUANTITY_EPSILON) {
    next.push({ ...bucket, quantity: leftover, state: 'allocated' })
  }
  const nextQuantity = Math.max(0, toNumber(reservation.quantity) - quantity)
  setNumeric(reservation as unknown as Record<string, unknown>, 'quantity', nextQuantity)
  if (nextQuantity <= QUANTITY_EPSILON) reservation.status = 'fulfilled'
  setNumeric(balance as unknown as Record<string, unknown>, 'quantityOnHand', toNumber(balance.quantityOnHand) - quantity)
  setNumeric(balance as unknown as Record<string, unknown>, 'quantityAllocated', toNumber(balance.quantityAllocated) - quantity)
  writeBuckets(reservation, metadata, next)
}

async function emitRecord<TEntity extends { id: string; organizationId: string; tenantId: string }>(
  ctx: CommandRuntimeContext,
  action: 'created' | 'updated',
  entity: TEntity,
  indexer?: CrudIndexerConfig<TEntity>,
  events?: CrudEventsConfig<TEntity>,
) {
  const dataEngine = await dataEngineOf(ctx)
  if (!dataEngine) return
  await emitCrudSideEffects({
    dataEngine,
    action,
    entity,
    identifiers: {
      id: entity.id,
      organizationId: entity.organizationId,
      tenantId: entity.tenantId,
    },
    indexer,
    events,
  })
}

const shipPackingTaskCommand: CommandHandler<PackingTaskShipInput, ShipResponse> = {
  id: 'wms.packing-tasks.ship',
  isUndoable: false,
  async execute(rawInput, ctx) {
    const parsed = packingTaskShipSchema.parse(rawInput ?? {})
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope: Scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
    const em = resolveEm(ctx)
    const outcome = await runInTransaction(em, async (trx) => {
      const locked = await lockWaveThenPackingTask(trx, ctx, parsed.id, scope)
      const lines = await loadLines(trx, scope, locked.task.id)
      const stored = new Map<string, InventoryMovement>()
      for (const line of lines) {
        const existing = await findOneWithDecryption(
          trx,
          InventoryMovement,
          {
            organizationId: scope.organizationId,
            idempotencyKey: shipMovementKey(locked.task.id, line.id),
            deletedAt: null,
          },
          undefined,
          scope,
        )
        if (existing) stored.set(line.id, existing)
      }
      if (lines.length > 0 && stored.size === lines.length) {
        return {
          replay: true as const,
          response: {
            ok: true as const,
            status: 'shipped' as const,
            movementIds: lines.map((line) => stored.get(line.id)!.id),
          },
        }
      }
      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: 'wms.packingTask',
        resourceId: locked.task.id,
        current: locked.task.updatedAt,
        request: ctx.request ?? null,
      })
      if (locked.task.status !== 'done') throw new CrudHttpError(409, { error: 'packing_not_done' })
      if (!locked.task.salesShipmentId) throw new CrudHttpError(409, { error: 'shipment_link_missing' })
      const warehouseId = relationId(locked.task.warehouse)
      if (!warehouseId) throw new CrudHttpError(404, { error: 'Warehouse not found.' })
      await requirePackLocation(trx, ctx, warehouseId, locked.task.packLocationId, scope)
      const pickIds = [...new Set(lines.filter((line) => !stored.has(line.id)).map((line) => line.pickTaskId))]
      const listedPicks = pickIds.length === 0
        ? []
        : await findWithDecryption(
          trx,
          PickTask,
          { id: { $in: pickIds }, organizationId: scope.organizationId, deletedAt: null },
          undefined,
          scope,
        )
      const picks = new Map(listedPicks.map((pick) => [pick.id, pick]))
      const reservationIds = [...new Set(
        lines
          .filter((line) => !stored.has(line.id))
          .map((line) => {
            const pick = picks.get(line.pickTaskId)
            if (!pick) throw new CrudHttpError(409, { error: 'invalid_tracking_state' })
            ensureTenantScope(ctx, pick.tenantId)
            ensureOrganizationScope(ctx, pick.organizationId)
            return pick.reservationId
          }),
      )].sort()
      const reservations = new Map<string, InventoryReservation>()
      for (const reservationId of reservationIds) {
        const reservation = await findOneWithDecryption(
          trx,
          InventoryReservation,
          { id: reservationId, deletedAt: null },
          { lockMode: LockMode.PESSIMISTIC_WRITE },
          scope,
        )
        if (!reservation) throw new CrudHttpError(409, { error: 'invalid_tracking_state' })
        ensureTenantScope(ctx, reservation.tenantId)
        ensureOrganizationScope(ctx, reservation.organizationId)
        reservations.set(reservation.id, reservation)
      }
      const working = new Map<string, ReservationAllocationBucket[]>()
      for (const reservation of reservations.values()) {
        working.set(reservation.id, readBuckets(reservation).buckets.map((bucket) => ({ ...bucket })))
      }
      const neededByReservation = new Map<string, number>()
      const plans: ShipLinePlan[] = []
      for (const line of lines) {
        if (stored.has(line.id)) continue
        const pick = picks.get(line.pickTaskId)
        if (!pick) throw new CrudHttpError(409, { error: 'invalid_tracking_state' })
        const reservation = reservations.get(pick.reservationId)
        if (!reservation) throw new CrudHttpError(409, { error: 'invalid_tracking_state' })
        const quantity = toNumber(line.quantityPacked)
        if (quantity <= QUANTITY_EPSILON) throw new CrudHttpError(409, { error: 'invalid_tracking_state' })
        const balanceId = consumeAllocatedBucket(reservation, working, locked.task.packLocationId, line, quantity)
        neededByReservation.set(reservation.id, (neededByReservation.get(reservation.id) ?? 0) + quantity)
        plans.push({ line, reservation, balanceId, quantity })
      }
      for (const [reservationId, needed] of neededByReservation) {
        const reservation = reservations.get(reservationId)
        if (!reservation || toNumber(reservation.quantity) + QUANTITY_EPSILON < needed) {
          throw new CrudHttpError(409, { error: 'insufficient_stock' })
        }
      }
      const balanceIds = [...new Set(plans.map((plan) => plan.balanceId))].sort()
      const balances = new Map<string, InventoryBalance>()
      for (const balanceId of balanceIds) {
        const balance = await findOneWithDecryption(
          trx,
          InventoryBalance,
          { id: balanceId, deletedAt: null },
          { lockMode: LockMode.PESSIMISTIC_WRITE },
          scope,
        )
        if (!balance) throw new CrudHttpError(409, { error: 'invalid_tracking_state' })
        ensureTenantScope(ctx, balance.tenantId)
        ensureOrganizationScope(ctx, balance.organizationId)
        balances.set(balance.id, balance)
      }
      const neededByBalance = new Map<string, number>()
      for (const plan of plans) neededByBalance.set(plan.balanceId, (neededByBalance.get(plan.balanceId) ?? 0) + plan.quantity)
      for (const [balanceId, needed] of neededByBalance) {
        const balance = balances.get(balanceId)
        if (!balance) throw new CrudHttpError(409, { error: 'invalid_tracking_state' })
        if (toNumber(balance.quantityOnHand) + QUANTITY_EPSILON < needed) {
          throw new CrudHttpError(409, { error: 'insufficient_stock' })
        }
        if (toNumber(balance.quantityAllocated) + QUANTITY_EPSILON < needed) {
          throw new CrudHttpError(409, { error: 'insufficient_stock' })
        }
      }
      const movements: InventoryMovement[] = []
      const movementIds: string[] = []
      const performedAt = new Date()
      for (const line of lines) {
        const existing = stored.get(line.id)
        if (existing) {
          movementIds.push(existing.id)
          continue
        }
        const plan = plans.find((candidate) => candidate.line.id === line.id)
        const balance = plan ? balances.get(plan.balanceId) : undefined
        if (!plan || !balance) throw new CrudHttpError(409, { error: 'invalid_tracking_state' })
        applyShipLine(plan.reservation, balance, locked.task.packLocationId, line, plan.quantity)
        const movement = trx.create(InventoryMovement, {
          id: randomUUID(),
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          warehouse: trx.getReference(Warehouse, warehouseId),
          locationFrom: trx.getReference(WarehouseLocation, locked.task.packLocationId),
          locationTo: null,
          catalogVariantId: line.catalogVariantId,
          lot: line.lotId ? trx.getReference(InventoryLot, line.lotId) : null,
          serialNumber: line.serialNumber ?? null,
          quantity: canonicalQuantity(plan.quantity),
          type: 'ship',
          referenceType: 'so',
          referenceId: locked.task.salesOrderId,
          performedBy: actorId(ctx),
          performedAt,
          receivedAt: performedAt,
          reason: null,
          reasonCode: null,
          metadata: { packingTaskId: locked.task.id },
          idempotencyKey: shipMovementKey(locked.task.id, line.id),
        })
        trx.persist(movement)
        movements.push(movement)
        movementIds.push(movement.id)
      }
      const previousWaveStatus = locked.wave.status
      locked.task.status = 'shipped'
      const wavePicks = await findWithDecryption(
        trx,
        PickTask,
        { pickWave: locked.wave.id, organizationId: scope.organizationId, deletedAt: null },
        undefined,
        scope,
      )
      const wavePacking = await findWithDecryption(
        trx,
        PackingTask,
        { pickWave: locked.wave.id, organizationId: scope.organizationId, deletedAt: null },
        undefined,
        scope,
      )
      const packingTasks = wavePacking.map((task) => (task.id === locked.task.id ? locked.task : task))
      if (!packingTasks.some((task) => task.id === locked.task.id)) packingTasks.push(locked.task)
      recomputeWaveStatus(locked.wave, wavePicks, packingTasks)
      await trx.flush()
      return {
        replay: false as const,
        response: { ok: true as const, status: 'shipped' as const, movementIds },
        task: locked.task,
        wave: locked.wave,
        waveCompleted: previousWaveStatus !== 'completed' && locked.wave.status === 'completed',
        pickTaskCount: wavePicks.filter((pick) => !pick.deletedAt).length,
        shippedPackingTaskCount: packingTasks.filter((task) => !task.deletedAt && task.status === 'shipped').length,
        reservations: [...reservations.values()],
        balances: [...balances.values()],
        movements,
      }
    })
    if (outcome.replay) return outcome.response
    await emitUpdated(ctx, outcome.task)
    await emitRecord(ctx, 'updated', outcome.wave, { entityType: E.wms.pick_wave })
    for (const reservation of outcome.reservations) {
      await emitRecord(
        ctx,
        'updated',
        reservation,
        inventoryReservationCrudIndexer,
        inventoryReservationCrudEvents,
      )
    }
    for (const balance of outcome.balances) {
      await emitRecord(ctx, 'updated', balance, inventoryBalanceCrudIndexer, inventoryBalanceCrudEvents)
    }
    for (const movement of outcome.movements) {
      await emitRecord(ctx, 'created', movement, inventoryMovementCrudIndexer, inventoryMovementCrudEvents)
    }
    await emitWmsEvent('wms.packing.shipped', {
      packingTaskId: outcome.task.id,
      salesShipmentId: outcome.task.salesShipmentId,
      salesOrderId: outcome.task.salesOrderId,
      movementIds: outcome.response.movementIds,
      tenantId: outcome.task.tenantId,
      organizationId: outcome.task.organizationId,
    }).catch(() => undefined)
    if (outcome.waveCompleted) {
      await emitWmsEvent('wms.pick_wave.completed', {
        pickWaveId: outcome.wave.id,
        warehouseId: relationId(outcome.wave.warehouse) ?? relationId(outcome.task.warehouse),
        pickTaskCount: outcome.pickTaskCount,
        shippedPackingTaskCount: outcome.shippedPackingTaskCount,
        tenantId: outcome.wave.tenantId,
        organizationId: outcome.wave.organizationId,
      }).catch(() => undefined)
    }
    return outcome.response
  },
  buildLog: async ({ input, ctx }) => {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('wms.audit.packingTask.ship', 'Ship packing task'),
      resourceKind: 'wms.packingTask',
      context: { cacheAliases: ['PackingTask', 'PickWave'] },
      resourceId: input?.id ?? null,
      tenantId: input?.tenantId ?? ctx.auth?.tenantId ?? null,
      organizationId: input?.organizationId ?? ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
    }
  },
}

type LabelRequestResponse = { ok: true; labelStatus: 'requested'; labelRequestId: string }
type LabelMarkResponse = { ok: true; labelStatus: PackingTask['labelStatus'] }

async function labelEmissionEnabled(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  tenantId: string,
): Promise<boolean> {
  let featureTogglesService: FeatureTogglesService
  try {
    featureTogglesService = ctx.container.resolve('featureTogglesService') as FeatureTogglesService
  } catch {
    return true
  }
  return resolveWmsIntegrationToggleEnabled(
    featureTogglesService,
    em,
    'wms_integration_shipping_shipments',
    tenantId,
  )
}

const requestPackingLabelCommand: CommandHandler<PackingTaskRequestLabelInput, LabelRequestResponse> = {
  id: 'wms.packing-tasks.request-label',
  isUndoable: false,
  async execute(rawInput, ctx) {
    const parsed = packingTaskRequestLabelSchema.parse(rawInput ?? {})
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope: Scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
    const em = resolveEm(ctx)
    const outcome = await runInTransaction(em, async (trx) => {
      const locked = await lockWaveThenPackingTask(trx, ctx, parsed.id, scope)
      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: 'wms.packingTask',
        resourceId: locked.task.id,
        current: locked.task.updatedAt,
        request: ctx.request ?? null,
      })
      if (locked.task.status !== 'done' && locked.task.status !== 'shipped') {
        throw new CrudHttpError(409, { error: 'label_requires_packed' })
      }
      if (!locked.task.salesShipmentId) throw new CrudHttpError(409, { error: 'shipment_link_missing' })
      const currentStatus = locked.task.labelStatus
      const currentRequestId = locked.task.labelRequestId ?? null
      if (currentStatus === 'requested' || currentStatus === 'printed') {
        if (!currentRequestId) throw new CrudHttpError(409, { error: 'invalid_tracking_state' })
        return { task: locked.task, response: replayLabel(currentRequestId), emit: null }
      }
      if (currentStatus !== 'none' && currentStatus !== 'failed') {
        throw new CrudHttpError(409, { error: 'invalid_tracking_state' })
      }
      const enabled = await labelEmissionEnabled(ctx, trx, scope.tenantId)
      if (!enabled) throw new CrudHttpError(409, { error: 'label_integration_disabled' })
      const labelRequestId = randomUUID()
      locked.task.labelRequestId = labelRequestId
      locked.task.labelStatus = 'requested'
      locked.task.updatedAt = new Date()
      await trx.flush()
      return {
        task: locked.task,
        response: { ok: true as const, labelStatus: 'requested' as const, labelRequestId },
        emit: {
          packingTaskId: locked.task.id,
          labelRequestId,
          salesOrderId: locked.task.salesOrderId,
          salesShipmentId: locked.task.salesShipmentId,
          warehouseId: relationId(locked.task.warehouse),
          tenantId: locked.task.tenantId,
          organizationId: locked.task.organizationId,
        },
      }
    })
    if (outcome.emit) {
      await emitUpdated(ctx, outcome.task)
      await emitWmsEvent('wms.packing.label_requested', outcome.emit).catch(() => undefined)
    }
    return outcome.response
  },
  buildLog: async ({ input, ctx }) => {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('wms.audit.packingTask.requestLabel', 'Request packing label'),
      resourceKind: 'wms.packingTask',
      context: { cacheAliases: ['PackingTask', 'PickWave'] },
      resourceId: input?.id ?? null,
      tenantId: input?.tenantId ?? ctx.auth?.tenantId ?? null,
      organizationId: input?.organizationId ?? ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
    }
  },
}

function replayLabel(labelRequestId: string): LabelRequestResponse {
  return { ok: true, labelStatus: 'requested', labelRequestId }
}

async function markLabel(
  rawInput: unknown,
  ctx: CommandRuntimeContext,
  apply: 'printed' | 'failed',
): Promise<LabelMarkResponse> {
  assertSystemDispatch(ctx)
  const parsed = packingTaskMarkLabelSchema.parse(rawInput ?? {})
  ensureTenantScope(ctx, parsed.tenantId)
  ensureOrganizationScope(ctx, parsed.organizationId)
  const scope: Scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
  const em = resolveEm(ctx)
  const outcome = await runInTransaction(em, async (trx) => {
    const locked = await lockWaveThenPackingTask(trx, ctx, parsed.id, scope)
    const task = locked.task
    const sameRequest = task.labelRequestId === parsed.labelRequestId
    if (!sameRequest || (task.labelStatus !== apply && task.labelStatus !== 'requested')) {
      return { task, changed: false }
    }
    if (task.labelStatus === apply) return { task, changed: false }
    task.labelStatus = apply
    task.updatedAt = new Date()
    await trx.flush()
    return { task, changed: true }
  })
  if (outcome.changed) await emitUpdated(ctx, outcome.task)
  return { ok: true, labelStatus: outcome.task.labelStatus }
}

const markPackingLabelPrintedCommand: CommandHandler<PackingTaskMarkLabelInput, LabelMarkResponse> = {
  id: 'wms.packing-tasks.mark-label-printed',
  isUndoable: false,
  execute: (rawInput, ctx) => markLabel(rawInput, ctx, 'printed'),
}

const markPackingLabelFailedCommand: CommandHandler<PackingTaskMarkLabelInput, LabelMarkResponse> = {
  id: 'wms.packing-tasks.mark-label-failed',
  isUndoable: false,
  execute: (rawInput, ctx) => markLabel(rawInput, ctx, 'failed'),
}

registerCommand(withRequiredFeatures(startPackingTaskCommand, [['wms.manage_packing']]))
registerCommand(withRequiredFeatures(completePackingTaskCommand, [['wms.manage_packing']]))
registerCommand(withRequiredFeatures(shipPackingTaskCommand, [['wms.manage_packing']]))
registerCommand(withRequiredFeatures(requestPackingLabelCommand, [['wms.print_labels']]))
registerCommand(linkPackingShipmentCommand)
registerCommand(packingShipmentLinksCommand)
registerCommand(recordPackingLinkBlockCommand)
registerCommand(markPackingLabelPrintedCommand)
registerCommand(markPackingLabelFailedCommand)
