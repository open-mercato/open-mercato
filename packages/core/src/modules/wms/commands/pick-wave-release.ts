import { LockMode } from '@mikro-orm/core'
import { randomUUID } from 'crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { JsonValue } from '@open-mercato/shared/lib/json'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { E } from '#generated/entities.ids.generated'
import {
  InventoryBalance,
  InventoryReservation,
  PackingTask,
  PickTask,
  PickWave,
  Warehouse,
  WarehouseLocation,
} from '../data/entities'
import {
  pickWaveCancelSchema,
  pickWaveReleaseSchema,
  type PickWaveCancelInput,
  type PickWaveReleaseInput,
} from '../data/validators'
import { emitWmsEvent } from '../events'
import { bucketLedgerState } from '../lib/reservationBuckets'
import { withRequiredFeatures } from './featureGuard'
import {
  allocateAllReservedBuckets,
  returnAllocatedBucketsToReserved,
} from './inventory-actions'
import {
  ensureOrganizationScope,
  ensureTenantScope,
  inventoryBalanceCrudEvents,
  inventoryBalanceCrudIndexer,
  inventoryReservationCrudEvents,
  inventoryReservationCrudIndexer,
  toNumericString,
} from './shared'

type Scope = { tenantId: string; organizationId: string }

type ReleaseResult = { pickTaskIds: string[] }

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

function readMetadata(value: JsonValue | null | undefined): Record<string, JsonValue> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return { ...(value as Record<string, JsonValue>) }
}

function storedRelease(metadata: Record<string, JsonValue>): { key: string; ids: string[] } | null {
  const key = metadata.releaseIdempotencyKey
  const ids = metadata.releasedPickTaskIds
  if (typeof key !== 'string' || key.length === 0) return null
  if (!Array.isArray(ids) || ids.length === 0 || ids.some((id) => typeof id !== 'string')) return null
  return { key, ids: ids as string[] }
}

function hasReservedBucket(reservation: InventoryReservation): boolean {
  const metadata = readMetadata(reservation.metadata ?? null)
  const allocationState = metadata.allocationState
  const buckets = Array.isArray(metadata.allocatedBuckets) ? metadata.allocatedBuckets : []
  return buckets.some((bucket) => {
    if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) return false
    const quantity = typeof bucket.quantity === 'number' ? bucket.quantity : Number(bucket.quantity)
    const state = bucket.state === 'reserved' || bucket.state === 'allocated' ? bucket.state : undefined
    const reservationState =
      allocationState === 'reserved' || allocationState === 'partial' || allocationState === 'allocated'
        ? allocationState
        : undefined
    return bucketLedgerState({ state }, reservationState) === 'reserved' && quantity > 0
  })
}

function qualifies(reservation: InventoryReservation, warehouseId: string): boolean {
  if (reservation.status !== 'active' || reservation.orderCancelledAt) return false
  if (reservation.sourceType !== 'order') return false
  if (relationId(reservation.warehouse) !== warehouseId) return false
  return hasReservedBucket(reservation)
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

async function loadWarehouse(em: EntityManager, ctx: CommandRuntimeContext, warehouseId: string, scope: Scope) {
  const warehouse = await findOneWithDecryption(
    em,
    Warehouse,
    { id: warehouseId, deletedAt: null },
    undefined,
    scope,
  )
  if (!warehouse) throw new CrudHttpError(404, { error: 'Warehouse not found.' })
  ensureTenantScope(ctx, warehouse.tenantId)
  ensureOrganizationScope(ctx, warehouse.organizationId)
  return warehouse
}

async function requirePackLocation(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  warehouse: Warehouse,
  scope: Scope,
) {
  if (!warehouse.packLocationId) throw new CrudHttpError(409, { error: 'pack_location_missing' })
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

async function loadOrderReservations(
  em: EntityManager,
  scope: Scope,
  warehouseId: string,
  orderId: string,
) {
  return findWithDecryption(
    em,
    InventoryReservation,
    {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      sourceType: 'order',
      sourceId: orderId,
      warehouse: warehouseId,
      status: 'active',
      deletedAt: null,
    },
    undefined,
    scope,
  )
}

function missingOrders(orderIds: string[], reservationsByOrder: Map<string, InventoryReservation[]>, warehouseId: string) {
  return orderIds.filter((orderId) => !(reservationsByOrder.get(orderId) ?? []).some((reservation) => qualifies(reservation, warehouseId)))
}

async function emitUpdated(ctx: CommandRuntimeContext, entity: { id: string; organizationId: string; tenantId: string }, entityType: string) {
  let dataEngine: DataEngine | null = null
  try {
    dataEngine = ctx.container.resolve('dataEngine') as DataEngine
  } catch {
    dataEngine = null
  }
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
    indexer: { entityType },
  })
}

async function emitInventoryUpdates(
  ctx: CommandRuntimeContext,
  reservations: InventoryReservation[],
  balances: InventoryBalance[],
) {
  let dataEngine: DataEngine | null = null
  try {
    dataEngine = ctx.container.resolve('dataEngine') as DataEngine
  } catch {
    dataEngine = null
  }
  if (!dataEngine) return
  for (const reservation of reservations) {
    await emitCrudSideEffects({
      dataEngine,
      action: 'updated',
      entity: reservation,
      identifiers: {
        id: reservation.id,
        organizationId: reservation.organizationId,
        tenantId: reservation.tenantId,
      },
      indexer: inventoryReservationCrudIndexer,
      events: inventoryReservationCrudEvents,
    })
  }
  for (const balance of balances) {
    await emitCrudSideEffects({
      dataEngine,
      action: 'updated',
      entity: balance,
      identifiers: {
        id: balance.id,
        organizationId: balance.organizationId,
        tenantId: balance.tenantId,
      },
      indexer: inventoryBalanceCrudIndexer,
      events: inventoryBalanceCrudEvents,
    })
  }
}

const releasePickWaveCommand: CommandHandler<PickWaveReleaseInput, ReleaseResult> = {
  id: 'wms.pick-waves.release',
  isUndoable: false,
  async execute(rawInput, ctx) {
    const parsed = pickWaveReleaseSchema.parse(rawInput ?? {})
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope: Scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
    const orderIds = [...new Set(parsed.orderIds)]
    const em = resolveEm(ctx)
    const outcome = await runInTransaction(em, async (trx) => {
      const wave = await lockWave(trx, ctx, parsed.id, scope)
      const metadata = readMetadata(wave.metadata ?? null)
      const stored = storedRelease(metadata)
      if (parsed.idempotencyKey && stored && stored.key === parsed.idempotencyKey) {
        return { replay: true as const, wave, pickTaskIds: stored.ids, tasks: [] as PickTask[], reservations: [] as InventoryReservation[], balances: [] as InventoryBalance[] }
      }
      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: 'wms.pickWave',
        resourceId: wave.id,
        current: wave.updatedAt,
        request: ctx.request ?? null,
      })
      if (wave.status !== 'draft') throw new CrudHttpError(409, { error: 'wave_already_released' })
      const warehouseId = relationId(wave.warehouse)
      if (!warehouseId) throw new CrudHttpError(404, { error: 'Warehouse not found.' })
      const warehouse = await loadWarehouse(trx, ctx, warehouseId, scope)
      const packLocation = await requirePackLocation(trx, ctx, warehouse, scope)
      const reservationsByOrder = new Map<string, InventoryReservation[]>()
      for (const orderId of orderIds) {
        reservationsByOrder.set(orderId, await loadOrderReservations(trx, scope, warehouse.id, orderId))
      }
      const unlockedMisses = missingOrders(orderIds, reservationsByOrder, warehouse.id)
      if (unlockedMisses.length > 0) {
        throw new CrudHttpError(422, { error: 'order_not_reserved', orderIds: unlockedMisses })
      }
      const reservationIds = [...new Set(
        [...reservationsByOrder.values()].flat().filter((reservation) => qualifies(reservation, warehouse.id)).map((reservation) => reservation.id),
      )].sort()
      const lockedReservations: InventoryReservation[] = []
      for (const reservationId of reservationIds) {
        const reservation = await findOneWithDecryption(
          trx,
          InventoryReservation,
          { id: reservationId, deletedAt: null },
          { lockMode: LockMode.PESSIMISTIC_WRITE },
          scope,
        )
        if (!reservation) throw new CrudHttpError(409, { error: 'invalid_tracking_state' })
        lockedReservations.push(reservation)
      }
      const lockedByOrder = new Map<string, InventoryReservation[]>()
      for (const reservation of lockedReservations) {
        const orderId = reservation.sourceId
        const current = lockedByOrder.get(orderId) ?? []
        current.push(reservation)
        lockedByOrder.set(orderId, current)
      }
      const lockedMisses = missingOrders(orderIds, lockedByOrder, warehouse.id)
      if (lockedMisses.length > 0) {
        throw new CrudHttpError(422, { error: 'order_not_reserved', orderIds: lockedMisses })
      }
      const qualifying = lockedReservations.filter((reservation) => qualifies(reservation, warehouse.id))
      const allocated = await allocateAllReservedBuckets(trx, qualifying, scope)
      const tasks: PickTask[] = []
      for (const entry of allocated.allocations) {
        for (const bucket of entry.buckets) {
          const task = trx.create(PickTask, {
            id: randomUUID(),
            organizationId: wave.organizationId,
            tenantId: wave.tenantId,
            pickWave: wave,
            warehouse,
            reservationId: entry.reservation.id,
            sourceBalanceId: bucket.balanceId!,
            salesOrderId: entry.reservation.sourceId,
            catalogVariantId: entry.reservation.catalogVariantId,
            sourceLocationId: bucket.locationId,
            packLocationId: packLocation.id,
            lotId: bucket.lotId,
            serialNumber: bucket.serialNumber,
            quantityRequested: toNumericString(bucket.quantity),
            quantityPicked: '0',
            movementAttempt: 1,
            status: 'open',
          })
          trx.persist(task)
          tasks.push(task)
        }
      }
      const pickTaskIds = tasks.map((task) => task.id)
      wave.status = 'released'
      wave.metadata = {
        ...metadata,
        releaseIdempotencyKey: parsed.idempotencyKey ?? null,
        releasedPickTaskIds: pickTaskIds,
      }
      await trx.flush()
      return {
        replay: false as const,
        wave,
        pickTaskIds,
        tasks,
        reservations: allocated.allocations.map((entry) => entry.reservation),
        balances: allocated.touchedBalances,
      }
    })
    if (!outcome.replay) {
      await emitUpdated(ctx, outcome.wave, E.wms.pick_wave)
      await emitInventoryUpdates(ctx, outcome.reservations, outcome.balances)
      for (const task of outcome.tasks) {
        await emitCrudSideEffects({
          dataEngine: ctx.container.resolve('dataEngine') as DataEngine,
          action: 'created',
          entity: task,
          identifiers: {
            id: task.id,
            organizationId: task.organizationId,
            tenantId: task.tenantId,
          },
          indexer: { entityType: E.wms.pick_task },
        }).catch(() => undefined)
        await emitWmsEvent('wms.pick_task.created', {
          pickTaskId: task.id,
          pickWaveId: outcome.wave.id,
          reservationId: task.reservationId,
          salesOrderId: task.salesOrderId,
          quantity: task.quantityRequested,
          tenantId: task.tenantId,
          organizationId: task.organizationId,
        }).catch(() => undefined)
      }
      await emitWmsEvent('wms.pick_wave.released', {
        pickWaveId: outcome.wave.id,
        warehouseId: relationId(outcome.wave.warehouse),
        pickTaskIds: outcome.pickTaskIds,
        tenantId: outcome.wave.tenantId,
        organizationId: outcome.wave.organizationId,
      }).catch(() => undefined)
    }
    return { pickTaskIds: outcome.pickTaskIds }
  },
  buildLog: async ({ input, result, ctx }) => {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('wms.audit.pickWave.release', 'Release pick wave'),
      resourceKind: 'wms.pickWave',
      context: { cacheAliases: ['PickWave', 'PickTask'] },
      resourceId: input?.id ?? null,
      tenantId: input?.tenantId ?? ctx.auth?.tenantId ?? null,
      organizationId: input?.organizationId ?? ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
    }
  },
}

const cancelPickWaveCommand: CommandHandler<PickWaveCancelInput, { waveId: string }> = {
  id: 'wms.pick-waves.cancel',
  isUndoable: false,
  async execute(rawInput, ctx) {
    const parsed = pickWaveCancelSchema.parse(rawInput ?? {})
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope: Scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
    const em = resolveEm(ctx)
    const outcome = await runInTransaction(em, async (trx) => {
      const wave = await lockWave(trx, ctx, parsed.id, scope)
      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: 'wms.pickWave',
        resourceId: wave.id,
        current: wave.updatedAt,
        request: ctx.request ?? null,
      })
      if (wave.status === 'draft') {
        wave.status = 'cancelled'
        await trx.flush()
        return { wave, tasks: [] as PickTask[], reservations: [] as InventoryReservation[], balances: [] as InventoryBalance[] }
      }
      if (wave.status !== 'released' && wave.status !== 'in_progress') {
        throw new CrudHttpError(409, { error: 'wave_cancel_blocked' })
      }
      const existing = await findWithDecryption(
        trx,
        PickTask,
        { pickWave: wave.id, organizationId: scope.organizationId, deletedAt: null },
        undefined,
        scope,
      )
      const tasks: PickTask[] = []
      for (const taskId of [...existing.map((task) => task.id)].sort()) {
        const task = await findOneWithDecryption(
          trx,
          PickTask,
          { id: taskId, deletedAt: null },
          { lockMode: LockMode.PESSIMISTIC_WRITE },
          scope,
        )
        if (task) tasks.push(task)
      }
      if (tasks.some((task) => task.status !== 'open')) {
        throw new CrudHttpError(409, { error: 'wave_cancel_blocked' })
      }
      const packingTasks = await findWithDecryption(
        trx,
        PackingTask,
        { pickWave: wave.id, organizationId: scope.organizationId, deletedAt: null },
        undefined,
        scope,
      )
      if (packingTasks.length > 0) {
        throw new CrudHttpError(409, { error: 'wave_cancel_blocked' })
      }
      const reservationIds = [...new Set(tasks.map((task) => task.reservationId))].sort()
      const reservations: InventoryReservation[] = []
      for (const reservationId of reservationIds) {
        const reservation = await findOneWithDecryption(
          trx,
          InventoryReservation,
          { id: reservationId, deletedAt: null },
          { lockMode: LockMode.PESSIMISTIC_WRITE },
          scope,
        )
        if (!reservation) throw new CrudHttpError(409, { error: 'invalid_tracking_state' })
        reservations.push(reservation)
      }
      const requests = reservations.map((reservation) => ({
        reservation,
        requests: tasks
          .filter((task) => task.reservationId === reservation.id)
          .map((task) => ({ balanceId: task.sourceBalanceId, quantity: Number(task.quantityRequested) })),
      }))
      const balances = requests.length > 0 ? await returnAllocatedBucketsToReserved(trx, requests, scope) : []
      for (const task of tasks) task.status = 'cancelled'
      wave.status = 'cancelled'
      await trx.flush()
      return { wave, tasks, reservations, balances }
    })
    await emitUpdated(ctx, outcome.wave, E.wms.pick_wave)
    await emitInventoryUpdates(ctx, outcome.reservations, outcome.balances)
    for (const task of outcome.tasks) {
      await emitUpdated(ctx, task, E.wms.pick_task)
      await emitWmsEvent('wms.pick_task.cancelled', {
        pickTaskId: task.id,
        tenantId: task.tenantId,
        organizationId: task.organizationId,
      }).catch(() => undefined)
    }
    await emitWmsEvent('wms.pick_wave.cancelled', {
      pickWaveId: outcome.wave.id,
      warehouseId: relationId(outcome.wave.warehouse),
      tenantId: outcome.wave.tenantId,
      organizationId: outcome.wave.organizationId,
    }).catch(() => undefined)
    return { waveId: outcome.wave.id }
  },
  buildLog: async ({ input, result, ctx }) => {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('wms.audit.pickWave.cancel', 'Cancel pick wave'),
      resourceKind: 'wms.pickWave',
      context: { cacheAliases: ['PickWave', 'PickTask', 'PackingTask'] },
      resourceId: result?.waveId ?? input?.id ?? null,
      tenantId: input?.tenantId ?? ctx.auth?.tenantId ?? null,
      organizationId: input?.organizationId ?? ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
    }
  },
}

registerCommand(withRequiredFeatures(releasePickWaveCommand, [['wms.manage_pick_waves']]))
registerCommand(withRequiredFeatures(cancelPickWaveCommand, [['wms.manage_pick_waves']]))
