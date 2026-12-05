import { LockMode } from '@mikro-orm/core'
import { randomUUID } from 'crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { CrudEventsConfig } from '@open-mercato/shared/lib/crud/types'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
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
  pickOrderCancellationSchema,
  pickTaskAssignSchema,
  pickTaskCancelSchema,
  pickTaskConfirmSchema,
  pickTaskShortSchema,
  pickTaskStartSchema,
  type PickOrderCancellationInput,
  type PickTaskAssignInput,
  type PickTaskCancelInput,
  type PickTaskConfirmInput,
  type PickTaskShortInput,
  type PickTaskStartInput,
} from '../data/validators'
import { emitWmsEvent } from '../events'
import { findNonCancelledPickTasks } from '../lib/livePickTasks'
import { resolveLocationByCode, resolveLotByNumber } from '../lib/scanResolve'
import {
  bucketLedgerState,
  recomputeAllocationState,
  type ReservationAllocationBucket,
  type ReservationAllocationState,
} from '../lib/reservationBuckets'
import { assertCommandFeatures, withRequiredFeatures } from './featureGuard'
import { returnAllocatedBucketsToReserved } from './inventory-actions'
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

const QUANTITY_EPSILON = 0.000001
const BALANCE_BUCKET_CREATE_LOCK_SQL = 'select pg_advisory_xact_lock(hashtextextended(?, 0))'

type Scope = { tenantId: string; organizationId: string }

type ShortResponse = {
  ok: true
  status: 'short'
  shortQuantity: string
  movementId: string | null
}

type ConfirmResponse = { ok: true; movementId: string; status: 'done' }

type RbacServiceLike = {
  userHasAllFeatures?: (
    userId: string,
    required: string[],
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<boolean>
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

function readMetadata(value: JsonValue | null | undefined): Record<string, JsonValue> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return { ...(value as Record<string, JsonValue>) }
}

function setNumeric(target: { [key: string]: unknown }, key: string, value: number) {
  target[key] = toNumericString(value)
}

async function holdsFeature(ctx: CommandRuntimeContext, feature: string): Promise<boolean> {
  if (!ctx.auth) return true
  const userId = typeof ctx.auth.sub === 'string' ? ctx.auth.sub : ''
  if (!userId) return false
  try {
    const rbac = ctx.container.resolve('rbacService') as RbacServiceLike | undefined
    if (typeof rbac?.userHasAllFeatures !== 'function') return false
    return rbac.userHasAllFeatures(userId, [feature], {
      tenantId: ctx.organizationScope?.tenantId ?? ctx.auth.tenantId ?? null,
      organizationId: ctx.selectedOrganizationId ?? ctx.auth.orgId ?? null,
    })
  } catch {
    return false
  }
}

async function assertPickActor(ctx: CommandRuntimeContext, task: PickTask): Promise<void> {
  if (await holdsFeature(ctx, 'wms.manage_pick_waves')) return
  const actorId = typeof ctx.auth?.sub === 'string' ? ctx.auth.sub : null
  if (actorId && task.assignedTo === actorId) return
  throw new CrudHttpError(409, { error: 'pick_not_assigned' })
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

async function lockTask(em: EntityManager, ctx: CommandRuntimeContext, taskId: string, scope: Scope) {
  const task = await findOneWithDecryption(
    em,
    PickTask,
    { id: taskId, deletedAt: null },
    { lockMode: LockMode.PESSIMISTIC_WRITE },
    scope,
  )
  if (!task) throw new CrudHttpError(404, { error: 'Pick task not found.' })
  ensureTenantScope(ctx, task.tenantId)
  ensureOrganizationScope(ctx, task.organizationId)
  return task
}

function mismatch(error: unknown, code: 'location_mismatch' | 'lot_mismatch'): never {
  if (error instanceof CrudHttpError && error.status === 409 && (error.body as { error?: string }).error === code) {
    throw error
  }
  if (error instanceof CrudHttpError && error.status === 404) {
    throw new CrudHttpError(409, { error: code })
  }
  throw error
}

async function assertTaskScan(
  em: EntityManager,
  scope: Scope,
  task: PickTask,
  input: { locationCode?: string; lotNumber?: string },
) {
  const warehouseId = relationId(task.warehouse)
  if (input.locationCode) {
    if (!warehouseId) throw new CrudHttpError(409, { error: 'location_mismatch' })
    try {
      const location = await resolveLocationByCode(em, {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: input.locationCode,
      })
      if (location.locationId !== task.sourceLocationId) {
        throw new CrudHttpError(409, { error: 'location_mismatch' })
      }
    } catch (error) {
      mismatch(error, 'location_mismatch')
    }
  }
  if (input.lotNumber) {
    try {
      const lot = await resolveLotByNumber(em, {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        catalogVariantId: task.catalogVariantId,
        lotNumber: input.lotNumber,
      })
      if (!task.lotId || lot.lotId !== task.lotId) {
        throw new CrudHttpError(409, { error: 'lot_mismatch' })
      }
    } catch (error) {
      mismatch(error, 'lot_mismatch')
    }
  }
}

async function requirePackLocation(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  warehouseId: string,
  scope: Scope,
) {
  const warehouse = await findOneWithDecryption(
    em,
    Warehouse,
    { id: warehouseId, deletedAt: null },
    undefined,
    scope,
  )
  if (!warehouse?.packLocationId) throw new CrudHttpError(409, { error: 'pack_location_missing' })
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

async function findMovementByKey(em: EntityManager, scope: Scope, idempotencyKey: string) {
  return findOneWithDecryption(
    em,
    InventoryMovement,
    { organizationId: scope.organizationId, idempotencyKey, deletedAt: null },
    undefined,
    scope,
  )
}

function readZeroShort(task: PickTask): ShortResponse | null {
  const record = task.zeroShortResult
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null
  const stored = record as Record<string, JsonValue>
  if (stored.movementAttempt !== task.movementAttempt || stored.quantityPicked !== '0') return null
  const response = stored.response
  if (!response || typeof response !== 'object' || Array.isArray(response)) return null
  const body = response as Record<string, JsonValue>
  if (body.status !== 'short' || body.ok !== true) return null
  return {
    ok: true,
    status: 'short',
    shortQuantity: typeof body.shortQuantity === 'string' ? body.shortQuantity : '0',
    movementId: null,
  }
}

async function waveTasks(em: EntityManager, scope: Scope, waveId: string, current: PickTask) {
  const listed = await findWithDecryption(
    em,
    PickTask,
    { pickWave: waveId, organizationId: scope.organizationId, deletedAt: null },
    undefined,
    scope,
  )
  const tasks = listed.map((task) => (task.id === current.id ? current : task))
  if (!tasks.some((task) => task.id === current.id)) tasks.push(current)
  return tasks
}

const TERMINAL_PICK_STATUSES = new Set(['done', 'short', 'cancelled'])

function recomputeWaveStatus(wave: PickWave, tasks: PickTask[], packingTasks: PackingTask[] = []) {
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

async function loadWavePacking(em: EntityManager, scope: Scope, waveId: string) {
  return findWithDecryption(
    em,
    PackingTask,
    { pickWave: waveId, organizationId: scope.organizationId, deletedAt: null },
    undefined,
    scope,
  )
}

async function ensureOrderPackingTask(
  em: EntityManager,
  scope: Scope,
  wave: PickWave,
  tasks: PickTask[],
  orderId: string,
  existing: PackingTask[],
): Promise<PackingTask | null> {
  const orderTasks = tasks.filter((task) => !task.deletedAt && task.salesOrderId === orderId)
  if (orderTasks.length === 0 || orderTasks.some((task) => !TERMINAL_PICK_STATUSES.has(task.status))) return null
  if (existing.some((task) => !task.deletedAt && task.salesOrderId === orderId)) return null
  const picked = orderTasks.reduce((sum, task) => sum + toNumber(task.quantityPicked), 0)
  if (picked <= QUANTITY_EPSILON) return null
  const sample = orderTasks.find((task) => toNumber(task.quantityPicked) > QUANTITY_EPSILON) ?? orderTasks[0]
  const warehouseId = relationId(sample.warehouse) ?? relationId(wave.warehouse)
  if (!warehouseId) throw new CrudHttpError(404, { error: 'Warehouse not found.' })
  const packing = em.create(PackingTask, {
    id: randomUUID(),
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    pickWave: wave,
    warehouse: em.getReference(Warehouse, warehouseId),
    salesOrderId: orderId,
    salesShipmentId: null,
    packLocationId: sample.packLocationId,
    status: 'open',
    labelStatus: 'none',
    labelRequestId: null,
  })
  em.persist(packing)
  for (const task of orderTasks) {
    if (toNumber(task.quantityPicked) <= QUANTITY_EPSILON) continue
    em.persist(em.create(PackingTaskLine, {
      id: randomUUID(),
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      packingTask: packing,
      pickTaskId: task.id,
      catalogVariantId: task.catalogVariantId,
      lotId: task.lotId ?? null,
      serialNumber: task.serialNumber ?? null,
      quantityPicked: canonicalQuantity(toNumber(task.quantityPicked)),
      quantityPacked: '0',
    }))
  }
  return packing
}

async function finishOrderOnWave(
  em: EntityManager,
  scope: Scope,
  wave: PickWave,
  task: PickTask,
): Promise<PackingTask | null> {
  const tasks = await waveTasks(em, scope, wave.id, task)
  const packingTasks = await loadWavePacking(em, scope, wave.id)
  const created = await ensureOrderPackingTask(em, scope, wave, tasks, task.salesOrderId, packingTasks)
  if (created) packingTasks.push(created)
  recomputeWaveStatus(wave, tasks, packingTasks)
  return created
}

async function lockBalance(em: EntityManager, scope: Scope, balanceId: string) {
  const balance = await findOneWithDecryption(
    em,
    InventoryBalance,
    { id: balanceId, deletedAt: null },
    { lockMode: LockMode.PESSIMISTIC_WRITE },
    scope,
  )
  if (!balance) throw new CrudHttpError(409, { error: 'invalid_tracking_state' })
  return balance
}

function bucketCreateLockKey(input: {
  warehouseId: string
  locationId: string
  catalogVariantId: string
  lotId?: string | null
  serialNumber?: string | null
}) {
  return [
    'wms:inventory-balance-bucket',
    input.warehouseId.toLowerCase(),
    input.locationId.toLowerCase(),
    input.catalogVariantId.toLowerCase(),
    input.lotId?.toLowerCase() ?? '',
    input.serialNumber ?? '',
  ].join(':')
}

async function findPackBalance(
  em: EntityManager,
  scope: Scope,
  input: {
    warehouseId: string
    locationId: string
    catalogVariantId: string
    lotId?: string | null
    serialNumber?: string | null
  },
  lock: boolean,
) {
  return findOneWithDecryption(
    em,
    InventoryBalance,
    {
      organizationId: scope.organizationId,
      warehouse: input.warehouseId,
      location: input.locationId,
      catalogVariantId: input.catalogVariantId,
      lot: input.lotId ?? null,
      serialNumber: input.serialNumber ?? null,
      deletedAt: null,
    },
    lock ? { lockMode: LockMode.PESSIMISTIC_WRITE } : undefined,
    scope,
  )
}

async function ensurePackBalance(
  em: EntityManager,
  scope: Scope,
  input: {
    warehouseId: string
    locationId: string
    catalogVariantId: string
    lotId?: string | null
    serialNumber?: string | null
  },
) {
  const existing = await findPackBalance(em, scope, input, true)
  if (existing) return { balance: existing, created: false }
  await em.execute(BALANCE_BUCKET_CREATE_LOCK_SQL, [bucketCreateLockKey(input)])
  const raced = await findPackBalance(em, scope, input, true)
  if (raced) return { balance: raced, created: false }
  const balance = em.create(InventoryBalance, {
    id: randomUUID(),
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    warehouse: em.getReference(Warehouse, input.warehouseId),
    location: em.getReference(WarehouseLocation, input.locationId),
    catalogVariantId: input.catalogVariantId,
    lot: input.lotId ? em.getReference(InventoryLot, input.lotId) : null,
    serialNumber: input.serialNumber ?? null,
    quantityOnHand: '0',
    quantityReserved: '0',
    quantityAllocated: '0',
    metadata: null,
  })
  em.persist(balance)
  return { balance, created: true }
}

function bucketState(value: JsonValue | undefined): ReservationAllocationBucket['state'] {
  if (value === 'reserved') return 'reserved'
  if (value === 'allocated') return 'allocated'
  return undefined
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
    return [{
      balanceId: typeof bucket.balanceId === 'string' ? bucket.balanceId : undefined,
      locationId: typeof bucket.locationId === 'string' ? bucket.locationId : '',
      lotId: typeof bucket.lotId === 'string' ? bucket.lotId : null,
      serialNumber: typeof bucket.serialNumber === 'string' ? bucket.serialNumber : null,
      quantity,
      state: bucketState(bucket.state),
    }]
  })
  return { metadata, buckets, allocationState }
}

function sameBucketIdentity(left: ReservationAllocationBucket, right: ReservationAllocationBucket) {
  return left.balanceId === right.balanceId
    && left.lotId === right.lotId
    && (left.serialNumber ?? null) === (right.serialNumber ?? null)
    && left.state === right.state
}

function applyPickLedger(input: {
  reservation: InventoryReservation
  source: InventoryBalance
  pack: InventoryBalance | null
  packLocationId: string
  picked: number
  requested: number
}) {
  const { reservation, source, pack, picked, requested } = input
  if (picked > QUANTITY_EPSILON && !pack) throw new CrudHttpError(409, { error: 'invalid_tracking_state' })
  if (toNumber(source.quantityAllocated) + QUANTITY_EPSILON < requested) {
    throw new CrudHttpError(409, { error: 'insufficient_stock' })
  }
  if (toNumber(source.quantityOnHand) + QUANTITY_EPSILON < picked) {
    throw new CrudHttpError(409, { error: 'insufficient_stock' })
  }
  const { metadata, buckets, allocationState } = readBuckets(reservation)
  const index = buckets.findIndex((bucket) =>
    bucket.balanceId === source.id
    && bucketLedgerState(bucket, allocationState) === 'allocated'
    && bucket.quantity + QUANTITY_EPSILON >= requested,
  )
  if (index < 0) throw new CrudHttpError(409, { error: 'invalid_tracking_state' })
  const bucket = buckets[index]!
  const next = buckets.filter((_, bucketIndex) => bucketIndex !== index)
  const excess = bucket.quantity - requested
  if (excess > QUANTITY_EPSILON) {
    next.push({ ...bucket, quantity: excess, state: 'allocated' })
  }
  if (picked > QUANTITY_EPSILON && pack) {
    const moved: ReservationAllocationBucket = {
      balanceId: pack.id,
      locationId: input.packLocationId,
      lotId: bucket.lotId,
      serialNumber: bucket.serialNumber,
      quantity: picked,
      state: 'allocated',
    }
    const existing = next.find((candidate) => sameBucketIdentity(candidate, moved))
    if (existing) existing.quantity += picked
    else next.push(moved)
  }
  const remainder = requested - picked
  const cancelled = Boolean(reservation.orderCancelledAt)
  if (remainder > QUANTITY_EPSILON) {
    if (cancelled) {
      const nextQuantity = Math.max(0, toNumber(reservation.quantity) - remainder)
      setNumeric(reservation as unknown as Record<string, unknown>, 'quantity', nextQuantity)
      if (nextQuantity <= QUANTITY_EPSILON) reservation.status = 'released'
    } else {
      next.push({
        ...bucket,
        balanceId: source.id,
        quantity: remainder,
        state: 'reserved',
      })
      setNumeric(
        source as unknown as Record<string, unknown>,
        'quantityReserved',
        toNumber(source.quantityReserved) + remainder,
      )
    }
  }
  setNumeric(
    source as unknown as Record<string, unknown>,
    'quantityAllocated',
    toNumber(source.quantityAllocated) - requested,
  )
  setNumeric(
    source as unknown as Record<string, unknown>,
    'quantityOnHand',
    toNumber(source.quantityOnHand) - picked,
  )
  if (pack && picked > QUANTITY_EPSILON) {
    setNumeric(
      pack as unknown as Record<string, unknown>,
      'quantityOnHand',
      toNumber(pack.quantityOnHand) + picked,
    )
    setNumeric(
      pack as unknown as Record<string, unknown>,
      'quantityAllocated',
      toNumber(pack.quantityAllocated) + picked,
    )
  }
  const nextState = recomputeAllocationState(next)
  reservation.metadata = {
    ...metadata,
    allocatedBuckets: next as unknown as JsonValue,
    allocationState: nextState,
  }
}

async function resolveReceivedAt(em: EntityManager, scope: Scope, source: InventoryBalance, fallback: Date) {
  const warehouseId = relationId(source.warehouse)
  const locationId = relationId(source.location)
  if (!warehouseId || !locationId) return fallback
  const movement = await findOneWithDecryption(
    em,
    InventoryMovement,
    {
      organizationId: scope.organizationId,
      warehouse: warehouseId,
      catalogVariantId: source.catalogVariantId,
      deletedAt: null,
    },
    { orderBy: { receivedAt: 'asc' } },
    scope,
  )
  return movement?.receivedAt ?? fallback
}

function actorId(ctx: CommandRuntimeContext): string {
  return typeof ctx.auth?.sub === 'string' && ctx.auth.sub.length > 0
    ? ctx.auth.sub
    : '00000000-0000-4000-8000-000000000000'
}

async function writePickMovement(
  em: EntityManager,
  scope: Scope,
  input: {
    task: PickTask
    warehouseId: string
    packLocationId: string
    quantity: number
    idempotencyKey: string
    performedBy: string
    reason?: string | null
    reversed?: boolean
  },
) {
  const existing = await findMovementByKey(em, scope, input.idempotencyKey)
  if (existing) return existing
  const source = await lockBalance(em, scope, input.task.sourceBalanceId)
  const performedAt = new Date()
  const receivedAt = await resolveReceivedAt(em, scope, source, performedAt)
  const fromLocationId = input.reversed ? input.packLocationId : input.task.sourceLocationId
  const toLocationId = input.reversed ? input.task.sourceLocationId : input.packLocationId
  const movement = em.create(InventoryMovement, {
    id: randomUUID(),
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    warehouse: em.getReference(Warehouse, input.warehouseId),
    locationFrom: em.getReference(WarehouseLocation, fromLocationId),
    locationTo: em.getReference(WarehouseLocation, toLocationId),
    catalogVariantId: input.task.catalogVariantId,
    lot: input.task.lotId ? em.getReference(InventoryLot, input.task.lotId) : null,
    serialNumber: input.task.serialNumber ?? null,
    quantity: canonicalQuantity(input.quantity),
    type: 'pick',
    referenceType: 'so',
    referenceId: input.task.salesOrderId,
    performedBy: input.performedBy,
    performedAt,
    receivedAt,
    reason: input.reason ?? null,
    reasonCode: null,
    metadata: input.reversed
      ? { pickTaskId: input.task.id, compensating: true }
      : { pickTaskId: input.task.id },
    idempotencyKey: input.idempotencyKey,
  })
  em.persist(movement)
  return movement
}

async function dataEngineOf(ctx: CommandRuntimeContext): Promise<DataEngine | null> {
  try {
    return ctx.container.resolve('dataEngine') as DataEngine
  } catch {
    return null
  }
}

async function emitUpdated(
  ctx: CommandRuntimeContext,
  entity: { id: string; organizationId: string; tenantId: string },
  entityType: string,
  indexer?: { entityType: string },
  events?: CrudEventsConfig,
) {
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
    indexer,
    events,
  })
}

function undoBlocked(): never {
  throw new CrudHttpError(409, { error: 'pick_undo_blocked' })
}

function reservedQuantityOn(reservation: InventoryReservation, balanceId: string): number {
  const { buckets, allocationState } = readBuckets(reservation)
  return buckets
    .filter((bucket) => bucket.balanceId === balanceId && bucketLedgerState(bucket, allocationState) === 'reserved')
    .reduce((sum, bucket) => sum + bucket.quantity, 0)
}

function allocatedQuantityOn(reservation: InventoryReservation, balanceId: string): number {
  const { buckets, allocationState } = readBuckets(reservation)
  return buckets
    .filter((bucket) => bucket.balanceId === balanceId && bucketLedgerState(bucket, allocationState) === 'allocated')
    .reduce((sum, bucket) => sum + bucket.quantity, 0)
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

function reallocateReserved(reservation: InventoryReservation, source: InventoryBalance, quantity: number) {
  if (quantity <= QUANTITY_EPSILON) return
  const { metadata, buckets, allocationState } = readBuckets(reservation)
  let remaining = quantity
  const next: ReservationAllocationBucket[] = []
  for (const bucket of buckets) {
    const reservedHere = bucket.balanceId === source.id && bucketLedgerState(bucket, allocationState) === 'reserved'
    if (!reservedHere || remaining <= QUANTITY_EPSILON) {
      next.push(bucket)
      continue
    }
    const taken = Math.min(bucket.quantity, remaining)
    remaining -= taken
    const leftover = bucket.quantity - taken
    if (leftover > QUANTITY_EPSILON) next.push({ ...bucket, quantity: leftover, state: 'reserved' })
    const allocated = next.find((candidate) =>
      candidate.balanceId === source.id
      && candidate.state === 'allocated'
      && candidate.lotId === bucket.lotId
      && (candidate.serialNumber ?? null) === (bucket.serialNumber ?? null),
    )
    if (allocated) allocated.quantity += taken
    else next.push({ ...bucket, quantity: taken, state: 'allocated' })
  }
  if (remaining > QUANTITY_EPSILON) undoBlocked()
  setNumeric(source as unknown as Record<string, unknown>, 'quantityReserved', toNumber(source.quantityReserved) - quantity)
  setNumeric(source as unknown as Record<string, unknown>, 'quantityAllocated', toNumber(source.quantityAllocated) + quantity)
  writeBuckets(reservation, metadata, next)
}

function returnPickedToSource(
  reservation: InventoryReservation,
  source: InventoryBalance,
  pack: InventoryBalance,
  sourceLocationId: string,
  picked: number,
) {
  const { metadata, buckets, allocationState } = readBuckets(reservation)
  let remaining = picked
  const next: ReservationAllocationBucket[] = []
  let template: ReservationAllocationBucket | null = null
  for (const bucket of buckets) {
    const onPack = bucket.balanceId === pack.id && bucketLedgerState(bucket, allocationState) === 'allocated'
    if (!onPack || remaining <= QUANTITY_EPSILON) {
      next.push(bucket)
      continue
    }
    const taken = Math.min(bucket.quantity, remaining)
    remaining -= taken
    template = bucket
    const leftover = bucket.quantity - taken
    if (leftover > QUANTITY_EPSILON) next.push({ ...bucket, quantity: leftover, state: 'allocated' })
  }
  if (remaining > QUANTITY_EPSILON || !template) undoBlocked()
  const movedFromPack = template
  const allocated = next.find((candidate) =>
    candidate.balanceId === source.id
    && candidate.state === 'allocated'
    && candidate.lotId === movedFromPack.lotId
    && (candidate.serialNumber ?? null) === (movedFromPack.serialNumber ?? null),
  )
  if (allocated) allocated.quantity += picked
  else next.push({
    ...movedFromPack,
    balanceId: source.id,
    locationId: sourceLocationId,
    quantity: picked,
    state: 'allocated',
  })
  setNumeric(pack as unknown as Record<string, unknown>, 'quantityOnHand', toNumber(pack.quantityOnHand) - picked)
  setNumeric(pack as unknown as Record<string, unknown>, 'quantityAllocated', toNumber(pack.quantityAllocated) - picked)
  setNumeric(source as unknown as Record<string, unknown>, 'quantityOnHand', toNumber(source.quantityOnHand) + picked)
  setNumeric(source as unknown as Record<string, unknown>, 'quantityAllocated', toNumber(source.quantityAllocated) + picked)
  writeBuckets(reservation, metadata, next)
}

async function lockOrderPacking(em: EntityManager, scope: Scope, waveId: string, orderId: string) {
  const listed = await loadWavePacking(em, scope, waveId)
  const match = listed.find((task) => task.salesOrderId === orderId && !task.deletedAt)
  if (!match) return null
  return findOneWithDecryption(
    em,
    PackingTask,
    { id: match.id, deletedAt: null },
    { lockMode: LockMode.PESSIMISTIC_WRITE },
    scope,
  )
}

async function softDeletePacking(em: EntityManager, scope: Scope, packing: PackingTask) {
  const now = new Date()
  packing.deletedAt = now
  const lines = await findWithDecryption(
    em,
    PackingTaskLine,
    { packingTask: packing.id, organizationId: scope.organizationId, deletedAt: null },
    undefined,
    scope,
  )
  for (const line of lines) line.deletedAt = now
}

type PickUndoKind = 'confirm' | 'short' | 'cancel'

function replayInput(rawInput: unknown): unknown {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) return rawInput
  const record = rawInput as Record<string, unknown>
  if ('__redoInput' in record) return record.__redoInput
  return rawInput
}

async function undoPickTask(kind: PickUndoKind, rawInput: unknown, ctx: CommandRuntimeContext) {
  const schema = kind === 'short' ? pickTaskShortSchema : kind === 'confirm' ? pickTaskConfirmSchema : pickTaskCancelSchema
  const parsed = schema.parse(replayInput(rawInput) ?? {})
  ensureTenantScope(ctx, parsed.tenantId)
  ensureOrganizationScope(ctx, parsed.organizationId)
  await assertCommandFeatures(
    ctx,
    kind === 'cancel' ? [['wms.manage_pick_waves']] : [['wms.execute_picks'], ['wms.manage_pick_waves']],
  )
  const scope: Scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
  const em = resolveEm(ctx)
  const outcome = await runInTransaction(em, async (trx) => {
    const { wave, task } = await lockParentThenTask(trx, ctx, parsed.id, scope)
    await enforceCommandOptimisticLockWithGuards(ctx.container, {
      resourceKind: 'wms.pickTask',
      resourceId: task.id,
      current: task.updatedAt,
      request: ctx.request ?? null,
    })
    const expected = kind === 'confirm' ? 'done' : kind === 'short' ? 'short' : 'cancelled'
    if (task.status !== expected) undoBlocked()
    if (kind !== 'cancel') await assertPickActor(ctx, task)
    const packing = await lockOrderPacking(trx, scope, wave.id, task.salesOrderId)
    const reservation = await findOneWithDecryption(
      trx,
      InventoryReservation,
      { id: task.reservationId, deletedAt: null },
      { lockMode: LockMode.PESSIMISTIC_WRITE },
      scope,
    )
    if (!reservation) throw new CrudHttpError(409, { error: 'invalid_tracking_state' })
    if (reservation.orderCancelledAt) undoBlocked()
    const requested = toNumber(task.quantityRequested)
    const picked = toNumber(task.quantityPicked)
    const reservedQuantity = kind === 'cancel' ? requested : Math.max(0, requested - picked)
    const warehouseId = relationId(task.warehouse)
    if (!warehouseId) throw new CrudHttpError(404, { error: 'Warehouse not found.' })
    const packPreview = kind !== 'cancel' && picked > QUANTITY_EPSILON
      ? await findPackBalance(trx, scope, {
        warehouseId,
        locationId: task.packLocationId,
        catalogVariantId: task.catalogVariantId,
        lotId: task.lotId ?? null,
        serialNumber: task.serialNumber ?? null,
      }, false)
      : null
    const balanceIds = [task.sourceBalanceId]
    if (packPreview && packPreview.id !== task.sourceBalanceId) balanceIds.push(packPreview.id)
    balanceIds.sort()
    const lockedBalances = new Map<string, InventoryBalance>()
    for (const balanceId of balanceIds) lockedBalances.set(balanceId, await lockBalance(trx, scope, balanceId))
    const source = lockedBalances.get(task.sourceBalanceId)
    if (!source) throw new CrudHttpError(409, { error: 'invalid_tracking_state' })
    const pack = packPreview ? lockedBalances.get(packPreview.id) ?? null : null
    if (reservedQuantity > QUANTITY_EPSILON) {
      if (toNumber(source.quantityReserved) + QUANTITY_EPSILON < reservedQuantity) undoBlocked()
      if (reservedQuantityOn(reservation, source.id) + QUANTITY_EPSILON < reservedQuantity) undoBlocked()
    }
    if (picked > QUANTITY_EPSILON) {
      if (!pack) undoBlocked()
      if (toNumber(pack.quantityOnHand) + QUANTITY_EPSILON < picked) undoBlocked()
      if (toNumber(pack.quantityAllocated) + QUANTITY_EPSILON < picked) undoBlocked()
      if (allocatedQuantityOn(reservation, pack.id) + QUANTITY_EPSILON < picked) undoBlocked()
    }
    if (packing && packing.status !== 'open' && packing.status !== 'in_progress') undoBlocked()
    reallocateReserved(reservation, source, reservedQuantity)
    let movement: InventoryMovement | null = null
    if (picked > QUANTITY_EPSILON && pack) {
      returnPickedToSource(reservation, source, pack, task.sourceLocationId, picked)
      movement = await writePickMovement(trx, scope, {
        task,
        warehouseId,
        packLocationId: task.packLocationId,
        quantity: picked,
        idempotencyKey: `pick-undo:${task.id}:${task.movementAttempt}`,
        performedBy: actorId(ctx),
        reversed: true,
      })
    }
    task.quantityPicked = canonicalQuantity(0)
    task.status = 'open'
    task.zeroShortResult = null
    if (kind !== 'cancel') task.movementAttempt += 1
    if (packing) await softDeletePacking(trx, scope, packing)
    const tasks = await waveTasks(trx, scope, wave.id, task)
    recomputeWaveStatus(wave, tasks, await loadWavePacking(trx, scope, wave.id))
    await trx.flush()
    return { wave, task, reservation, source, pack, movement, packing }
  })
  await emitUpdated(ctx, outcome.task, E.wms.pick_task)
  await emitUpdated(ctx, outcome.wave, E.wms.pick_wave)
  await emitUpdated(ctx, outcome.reservation, E.wms.inventory_reservation, inventoryReservationCrudIndexer, inventoryReservationCrudEvents)
  await emitUpdated(ctx, outcome.source, E.wms.inventory_balance, inventoryBalanceCrudIndexer, inventoryBalanceCrudEvents)
  if (outcome.pack) {
    await emitUpdated(ctx, outcome.pack, E.wms.inventory_balance, inventoryBalanceCrudIndexer, inventoryBalanceCrudEvents)
  }
  const dataEngine = await dataEngineOf(ctx)
  if (dataEngine && outcome.movement) {
    await emitCrudSideEffects({
      dataEngine,
      action: 'created',
      entity: outcome.movement,
      identifiers: {
        id: outcome.movement.id,
        organizationId: outcome.movement.organizationId,
        tenantId: outcome.movement.tenantId,
      },
      indexer: inventoryMovementCrudIndexer,
      events: inventoryMovementCrudEvents,
    })
  }
  if (dataEngine && outcome.packing) {
    await emitCrudSideEffects({
      dataEngine,
      action: 'deleted',
      entity: outcome.packing,
      identifiers: {
        id: outcome.packing.id,
        organizationId: outcome.packing.organizationId,
        tenantId: outcome.packing.tenantId,
      },
    })
  }
}

async function lockParentThenTask(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  taskId: string,
  scope: Scope,
) {
  const preview = await findOneWithDecryption(em, PickTask, { id: taskId, deletedAt: null }, undefined, scope)
  if (!preview) throw new CrudHttpError(404, { error: 'Pick task not found.' })
  const waveId = relationId(preview.pickWave)
  if (!waveId) throw new CrudHttpError(404, { error: 'Pick wave not found.' })
  const wave = await lockWave(em, ctx, waveId, scope)
  const task = await lockTask(em, ctx, taskId, scope)
  return { wave, task }
}

const assignPickTaskCommand: CommandHandler<PickTaskAssignInput, { ok: true }> = {
  id: 'wms.pick-tasks.assign',
  isUndoable: false,
  async execute(rawInput, ctx) {
    const parsed = pickTaskAssignSchema.parse(rawInput ?? {})
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope: Scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
    const em = resolveEm(ctx)
    const outcome = await runInTransaction(em, async (trx) => {
      const { wave, task } = await lockParentThenTask(trx, ctx, parsed.id, scope)
      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: 'wms.pickTask',
        resourceId: task.id,
        current: task.updatedAt,
        request: ctx.request ?? null,
      })
      if (task.status !== 'open') throw new CrudHttpError(409, { error: 'pick_not_open' })
      task.assignedTo = parsed.assignedTo
      await trx.flush()
      return { wave, task }
    })
    await emitUpdated(ctx, outcome.task, E.wms.pick_task)
    return { ok: true as const }
  },
  buildLog: async ({ input, ctx }) => {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('wms.audit.pickTask.assign', 'Assign pick task'),
      resourceKind: 'wms.pickTask',
      context: { cacheAliases: ['PickTask', 'PickWave'] },
      resourceId: input?.id ?? null,
      tenantId: input?.tenantId ?? ctx.auth?.tenantId ?? null,
      organizationId: input?.organizationId ?? ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
    }
  },
}

const startPickTaskCommand: CommandHandler<PickTaskStartInput, { ok: true }> = {
  id: 'wms.pick-tasks.start',
  isUndoable: false,
  async execute(rawInput, ctx) {
    const parsed = pickTaskStartSchema.parse(rawInput ?? {})
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope: Scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
    const em = resolveEm(ctx)
    const outcome = await runInTransaction(em, async (trx) => {
      const { wave, task } = await lockParentThenTask(trx, ctx, parsed.id, scope)
      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: 'wms.pickTask',
        resourceId: task.id,
        current: task.updatedAt,
        request: ctx.request ?? null,
      })
      await assertPickActor(ctx, task)
      if (task.status !== 'open') throw new CrudHttpError(409, { error: 'pick_not_open' })
      task.status = 'in_progress'
      const tasks = await waveTasks(trx, scope, wave.id, task)
      recomputeWaveStatus(wave, tasks)
      await trx.flush()
      return { wave, task }
    })
    await emitUpdated(ctx, outcome.task, E.wms.pick_task)
    await emitUpdated(ctx, outcome.wave, E.wms.pick_wave)
    await emitWmsEvent('wms.pick_task.started', {
      pickTaskId: outcome.task.id,
      assignedTo: outcome.task.assignedTo ?? null,
      tenantId: outcome.task.tenantId,
      organizationId: outcome.task.organizationId,
    }).catch(() => undefined)
    return { ok: true as const }
  },
  buildLog: async ({ input, ctx }) => {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('wms.audit.pickTask.start', 'Start pick task'),
      resourceKind: 'wms.pickTask',
      context: { cacheAliases: ['PickTask', 'PickWave'] },
      resourceId: input?.id ?? null,
      tenantId: input?.tenantId ?? ctx.auth?.tenantId ?? null,
      organizationId: input?.organizationId ?? ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
    }
  },
}

async function loadPickBalances(
  em: EntityManager,
  scope: Scope,
  task: PickTask,
  packLocationId: string,
) {
  const preview = await findPackBalance(em, scope, {
    warehouseId: relationId(task.warehouse) ?? '',
    locationId: packLocationId,
    catalogVariantId: task.catalogVariantId,
    lotId: task.lotId ?? null,
    serialNumber: task.serialNumber ?? null,
  }, false)
  const balanceIds = [task.sourceBalanceId]
  if (preview?.id && preview.id !== task.sourceBalanceId) balanceIds.push(preview.id)
  balanceIds.sort()
  const locked = new Map<string, InventoryBalance>()
  for (const balanceId of balanceIds) locked.set(balanceId, await lockBalance(em, scope, balanceId))
  const source = locked.get(task.sourceBalanceId)
  if (!source) throw new CrudHttpError(409, { error: 'invalid_tracking_state' })
  const warehouseId = relationId(task.warehouse)
  if (!warehouseId) throw new CrudHttpError(404, { error: 'Warehouse not found.' })
  const packResult = preview
    ? { balance: locked.get(preview.id) ?? preview, created: false }
    : await ensurePackBalance(em, scope, {
      warehouseId,
      locationId: packLocationId,
      catalogVariantId: task.catalogVariantId,
      lotId: task.lotId ?? null,
      serialNumber: task.serialNumber ?? null,
    })
  return { source, pack: packResult.balance, packCreated: packResult.created }
}

const confirmPickTaskCommand: CommandHandler<PickTaskConfirmInput, ConfirmResponse> = {
  id: 'wms.pick-tasks.confirm',
  isUndoable: true,
  undo: async ({ input, ctx }) => {
    await undoPickTask('confirm', input, ctx)
  },
  async execute(rawInput, ctx) {
    const parsed = pickTaskConfirmSchema.parse(rawInput ?? {})
    if (parsed.quantityPicked !== undefined) {
      throw new CrudHttpError(422, { error: 'confirm_requires_full_quantity' })
    }
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope: Scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
    const em = resolveEm(ctx)
    const outcome = await runInTransaction(em, async (trx) => {
      const { wave, task } = await lockParentThenTask(trx, ctx, parsed.id, scope)
      const key = `pick-confirm:${task.id}:${task.movementAttempt}`
      const stored = await findMovementByKey(trx, scope, key)
      if (stored) return { replay: true as const, wave, task, movement: stored, reservation: null, source: null, pack: null, packCreated: false, packing: null }
      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: 'wms.pickTask',
        resourceId: task.id,
        current: task.updatedAt,
        request: ctx.request ?? null,
      })
      await assertPickActor(ctx, task)
      if (task.status !== 'open' && task.status !== 'in_progress') {
        throw new CrudHttpError(409, { error: 'pick_not_actionable' })
      }
      await assertTaskScan(trx, scope, task, parsed)
      const warehouseId = relationId(task.warehouse)
      if (!warehouseId) throw new CrudHttpError(404, { error: 'Warehouse not found.' })
      const packLocation = await requirePackLocation(trx, ctx, warehouseId, scope)
      const reservation = await findOneWithDecryption(
        trx,
        InventoryReservation,
        { id: task.reservationId, deletedAt: null },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
        scope,
      )
      if (!reservation) throw new CrudHttpError(409, { error: 'invalid_tracking_state' })
      const picked = toNumber(task.quantityRequested)
      const { source, pack, packCreated } = await loadPickBalances(trx, scope, task, packLocation.id)
      applyPickLedger({
        reservation,
        source,
        pack,
        packLocationId: packLocation.id,
        picked,
        requested: picked,
      })
      const movement = await writePickMovement(trx, scope, {
        task,
        warehouseId,
        packLocationId: packLocation.id,
        quantity: picked,
        idempotencyKey: key,
        performedBy: actorId(ctx),
      })
      task.quantityPicked = canonicalQuantity(picked)
      task.status = 'done'
      const packing = await finishOrderOnWave(trx, scope, wave, task)
      await trx.flush()
      return { replay: false as const, wave, task, movement, reservation, source, pack, packCreated, packing }
    })
    if (!outcome.replay && outcome.reservation && outcome.source && outcome.pack) {
      await emitUpdated(ctx, outcome.task, E.wms.pick_task)
      await emitUpdated(ctx, outcome.wave, E.wms.pick_wave)
      await emitUpdated(ctx, outcome.reservation, E.wms.inventory_reservation, inventoryReservationCrudIndexer, inventoryReservationCrudEvents)
      await emitUpdated(ctx, outcome.source, E.wms.inventory_balance, inventoryBalanceCrudIndexer, inventoryBalanceCrudEvents)
      const dataEngine = await dataEngineOf(ctx)
      if (dataEngine) {
        await emitCrudSideEffects({
          dataEngine,
          action: outcome.packCreated ? 'created' : 'updated',
          entity: outcome.pack,
          identifiers: {
            id: outcome.pack.id,
            organizationId: outcome.pack.organizationId,
            tenantId: outcome.pack.tenantId,
          },
          indexer: inventoryBalanceCrudIndexer,
          events: inventoryBalanceCrudEvents,
        })
        await emitCrudSideEffects({
          dataEngine,
          action: 'created',
          entity: outcome.movement,
          identifiers: {
            id: outcome.movement.id,
            organizationId: outcome.movement.organizationId,
            tenantId: outcome.movement.tenantId,
          },
          indexer: inventoryMovementCrudIndexer,
          events: inventoryMovementCrudEvents,
        })
      }
      await emitWmsEvent('wms.pick_task.completed', {
        pickTaskId: outcome.task.id,
        movementId: outcome.movement.id,
        quantity: outcome.task.quantityPicked,
        tenantId: outcome.task.tenantId,
        organizationId: outcome.task.organizationId,
      }).catch(() => undefined)
      if (outcome.packing) {
        await emitWmsEvent('wms.packing.created', {
          packingTaskId: outcome.packing.id,
          pickWaveId: outcome.wave.id,
          salesOrderId: outcome.packing.salesOrderId,
          tenantId: outcome.packing.tenantId,
          organizationId: outcome.packing.organizationId,
        }).catch(() => undefined)
      }
    }
    return { ok: true as const, movementId: outcome.movement.id, status: 'done' as const }
  },
  buildLog: async ({ input, result, ctx }) => {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('wms.audit.pickTask.confirm', 'Confirm pick task'),
      resourceKind: 'wms.pickTask',
      context: { cacheAliases: ['PickTask', 'PickWave'] },
      resourceId: input?.id ?? null,
      tenantId: input?.tenantId ?? ctx.auth?.tenantId ?? null,
      organizationId: input?.organizationId ?? ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
      metadata: result?.movementId ? { movementId: result.movementId } : null,
    }
  },
}

const shortPickTaskCommand: CommandHandler<PickTaskShortInput, ShortResponse> = {
  id: 'wms.pick-tasks.short',
  isUndoable: true,
  undo: async ({ input, ctx }) => {
    await undoPickTask('short', input, ctx)
  },
  async execute(rawInput, ctx) {
    const parsed = pickTaskShortSchema.parse(rawInput ?? {})
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope: Scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
    const em = resolveEm(ctx)
    const outcome = await runInTransaction(em, async (trx) => {
      const { wave, task } = await lockParentThenTask(trx, ctx, parsed.id, scope)
      const requested = toNumber(task.quantityRequested)
      const picked = parsed.quantityPicked
      if (picked < -QUANTITY_EPSILON || picked >= requested - QUANTITY_EPSILON) {
        throw new CrudHttpError(422, { error: 'short_quantity_out_of_range' })
      }
      const pickedKey = canonicalQuantity(picked)
      const key = `pick-short:${task.id}:${pickedKey}:${task.movementAttempt}`
      if (picked <= QUANTITY_EPSILON) {
        const stored = readZeroShort(task)
        if (stored) return { replay: true as const, wave, task, response: stored, reservation: null, source: null, pack: null, packCreated: false, movement: null, packing: null }
      } else {
        const stored = await findMovementByKey(trx, scope, key)
        if (stored) {
          return {
            replay: true as const,
            wave,
            task,
            response: {
              ok: true as const,
              status: 'short' as const,
              shortQuantity: canonicalQuantity(requested - picked),
              movementId: stored.id,
            },
            reservation: null,
            source: null,
            pack: null,
            packCreated: false,
            movement: stored,
            packing: null,
          }
        }
      }
      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: 'wms.pickTask',
        resourceId: task.id,
        current: task.updatedAt,
        request: ctx.request ?? null,
      })
      await assertPickActor(ctx, task)
      if (task.status !== 'open' && task.status !== 'in_progress') {
        throw new CrudHttpError(409, { error: 'pick_not_actionable' })
      }
      await assertTaskScan(trx, scope, task, parsed)
      const warehouseId = relationId(task.warehouse)
      if (!warehouseId) throw new CrudHttpError(404, { error: 'Warehouse not found.' })
      const packLocation = await requirePackLocation(trx, ctx, warehouseId, scope)
      const reservation = await findOneWithDecryption(
        trx,
        InventoryReservation,
        { id: task.reservationId, deletedAt: null },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
        scope,
      )
      if (!reservation) throw new CrudHttpError(409, { error: 'invalid_tracking_state' })
      const loaded = picked > QUANTITY_EPSILON
        ? await loadPickBalances(trx, scope, task, packLocation.id)
        : { source: await lockBalance(trx, scope, task.sourceBalanceId), pack: null, packCreated: false }
      const { source, pack, packCreated } = loaded
      applyPickLedger({
        reservation,
        source,
        pack,
        packLocationId: packLocation.id,
        picked,
        requested,
      })
      const movement = picked > QUANTITY_EPSILON
        ? await writePickMovement(trx, scope, {
          task,
          warehouseId,
          packLocationId: packLocation.id,
          quantity: picked,
          idempotencyKey: key,
          performedBy: actorId(ctx),
          reason: parsed.reason ?? null,
        })
        : null
      const response: ShortResponse = {
        ok: true,
        status: 'short',
        shortQuantity: canonicalQuantity(requested - picked),
        movementId: movement?.id ?? null,
      }
      task.quantityPicked = pickedKey
      task.status = 'short'
      if (!movement) {
        task.zeroShortResult = {
          movementAttempt: task.movementAttempt,
          quantityPicked: '0',
          response,
        }
      }
      const packing = await finishOrderOnWave(trx, scope, wave, task)
      await trx.flush()
      return { replay: false as const, wave, task, response, reservation, source, pack, packCreated, movement, packing }
    })
    if (!outcome.replay && outcome.reservation && outcome.source) {
      await emitUpdated(ctx, outcome.task, E.wms.pick_task)
      await emitUpdated(ctx, outcome.wave, E.wms.pick_wave)
      await emitUpdated(ctx, outcome.reservation, E.wms.inventory_reservation, inventoryReservationCrudIndexer, inventoryReservationCrudEvents)
      await emitUpdated(ctx, outcome.source, E.wms.inventory_balance, inventoryBalanceCrudIndexer, inventoryBalanceCrudEvents)
      const dataEngine = await dataEngineOf(ctx)
      if (dataEngine && outcome.pack) {
        await emitCrudSideEffects({
          dataEngine,
          action: outcome.packCreated ? 'created' : 'updated',
          entity: outcome.pack,
          identifiers: {
            id: outcome.pack.id,
            organizationId: outcome.pack.organizationId,
            tenantId: outcome.pack.tenantId,
          },
          indexer: inventoryBalanceCrudIndexer,
          events: inventoryBalanceCrudEvents,
        })
      }
      if (dataEngine && outcome.movement) {
        await emitCrudSideEffects({
          dataEngine,
          action: 'created',
          entity: outcome.movement,
          identifiers: {
            id: outcome.movement.id,
            organizationId: outcome.movement.organizationId,
            tenantId: outcome.movement.tenantId,
          },
          indexer: inventoryMovementCrudIndexer,
          events: inventoryMovementCrudEvents,
        })
      }
      await emitWmsEvent('wms.pick_task.shorted', {
        pickTaskId: outcome.task.id,
        quantityPicked: outcome.task.quantityPicked,
        quantityShort: outcome.response.shortQuantity,
        tenantId: outcome.task.tenantId,
        organizationId: outcome.task.organizationId,
      }).catch(() => undefined)
      if (outcome.packing) {
        await emitWmsEvent('wms.packing.created', {
          packingTaskId: outcome.packing.id,
          pickWaveId: outcome.wave.id,
          salesOrderId: outcome.packing.salesOrderId,
          tenantId: outcome.packing.tenantId,
          organizationId: outcome.packing.organizationId,
        }).catch(() => undefined)
      }
    }
    return outcome.response
  },
  buildLog: async ({ input, result, ctx }) => {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('wms.audit.pickTask.short', 'Short pick task'),
      resourceKind: 'wms.pickTask',
      context: { cacheAliases: ['PickTask', 'PickWave', 'PackingTask'] },
      resourceId: input?.id ?? null,
      tenantId: input?.tenantId ?? ctx.auth?.tenantId ?? null,
      organizationId: input?.organizationId ?? ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
      metadata: result ? { movementId: result.movementId, shortQuantity: result.shortQuantity } : null,
    }
  },
}

const cancelPickTaskCommand: CommandHandler<PickTaskCancelInput, { ok: true }> = {
  id: 'wms.pick-tasks.cancel',
  isUndoable: true,
  undo: async ({ input, ctx }) => {
    await undoPickTask('cancel', input, ctx)
  },
  async execute(rawInput, ctx) {
    const parsed = pickTaskCancelSchema.parse(rawInput ?? {})
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope: Scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
    const em = resolveEm(ctx)
    const outcome = await runInTransaction(em, async (trx) => {
      const { wave, task } = await lockParentThenTask(trx, ctx, parsed.id, scope)
      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: 'wms.pickTask',
        resourceId: task.id,
        current: task.updatedAt,
        request: ctx.request ?? null,
      })
      if (task.status === 'in_progress') throw new CrudHttpError(409, { error: 'pick_cancel_requires_open' })
      if (task.status !== 'open') throw new CrudHttpError(409, { error: 'pick_not_open' })
      const reservation = await findOneWithDecryption(
        trx,
        InventoryReservation,
        { id: task.reservationId, deletedAt: null },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
        scope,
      )
      if (!reservation) throw new CrudHttpError(409, { error: 'invalid_tracking_state' })
      const balances = await returnAllocatedBucketsToReserved(trx, [{
        reservation,
        requests: [{ balanceId: task.sourceBalanceId, quantity: toNumber(task.quantityRequested) }],
      }], scope)
      task.status = 'cancelled'
      const packing = await finishOrderOnWave(trx, scope, wave, task)
      await trx.flush()
      return { wave, task, reservation, balances, packing }
    })
    await emitUpdated(ctx, outcome.task, E.wms.pick_task)
    await emitUpdated(ctx, outcome.wave, E.wms.pick_wave)
    await emitUpdated(ctx, outcome.reservation, E.wms.inventory_reservation, inventoryReservationCrudIndexer, inventoryReservationCrudEvents)
    for (const balance of outcome.balances) {
      await emitUpdated(ctx, balance, E.wms.inventory_balance, inventoryBalanceCrudIndexer, inventoryBalanceCrudEvents)
    }
    await emitWmsEvent('wms.pick_task.cancelled', {
      pickTaskId: outcome.task.id,
      tenantId: outcome.task.tenantId,
      organizationId: outcome.task.organizationId,
    }).catch(() => undefined)
    if (outcome.packing) {
      await emitWmsEvent('wms.packing.created', {
        packingTaskId: outcome.packing.id,
        pickWaveId: outcome.wave.id,
        salesOrderId: outcome.packing.salesOrderId,
        tenantId: outcome.packing.tenantId,
        organizationId: outcome.packing.organizationId,
      }).catch(() => undefined)
    }
    return { ok: true as const }
  },
  buildLog: async ({ input, ctx }) => {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('wms.audit.pickTask.cancel', 'Cancel pick task'),
      resourceKind: 'wms.pickTask',
      context: { cacheAliases: ['PickTask', 'PickWave'] },
      resourceId: input?.id ?? null,
      tenantId: input?.tenantId ?? ctx.auth?.tenantId ?? null,
      organizationId: input?.organizationId ?? ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
    }
  },
}

class StaleWaveSet extends Error {
  constructor() {
    super('[internal] pick wave set changed during order cancellation')
  }
}

const ORDER_CANCEL_ATTEMPTS = 5

type OrderCancellationOutcome = {
  changed: boolean
  cancelledTasks: PickTask[]
  packingTasks: PackingTask[]
  releasedReservations: InventoryReservation[]
  touchedReservations: InventoryReservation[]
  touchedBalances: InventoryBalance[]
  touchedWaves: PickWave[]
}

function emptyOrderCancellation(): OrderCancellationOutcome {
  return {
    changed: false,
    cancelledTasks: [],
    packingTasks: [],
    releasedReservations: [],
    touchedReservations: [],
    touchedBalances: [],
    touchedWaves: [],
  }
}

function deallocateOpenPick(
  reservation: InventoryReservation,
  balances: Map<string, InventoryBalance>,
  balanceId: string,
  quantity: number,
) {
  const { metadata, buckets, allocationState } = readBuckets(reservation)
  const index = buckets.findIndex((bucket) =>
    bucket.balanceId === balanceId
    && bucketLedgerState(bucket, allocationState) === 'allocated'
    && Math.abs(bucket.quantity - quantity) <= QUANTITY_EPSILON,
  )
  if (index < 0) throw new CrudHttpError(409, { error: 'invalid_tracking_state' })
  const bucket = buckets[index]!
  const balance = balances.get(balanceId)
  if (!balance || toNumber(balance.quantityAllocated) + QUANTITY_EPSILON < quantity) {
    throw new CrudHttpError(409, { error: 'invalid_tracking_state' })
  }
  setNumeric(
    balance as unknown as Record<string, unknown>,
    'quantityAllocated',
    toNumber(balance.quantityAllocated) - quantity,
  )
  setNumeric(
    balance as unknown as Record<string, unknown>,
    'quantityReserved',
    toNumber(balance.quantityReserved) + quantity,
  )
  bucket.state = 'reserved'
  writeBuckets(reservation, metadata, buckets)
}

function releaseUnpickedReserved(
  reservation: InventoryReservation,
  balances: Map<string, InventoryBalance>,
  liveBalanceIds: Set<string>,
): string[] {
  const { metadata, buckets, allocationState } = readBuckets(reservation)
  const next: ReservationAllocationBucket[] = []
  const releasedBalanceIds: string[] = []
  let released = 0
  for (const bucket of buckets) {
    const state = bucketLedgerState(bucket, allocationState)
    if (state !== 'reserved' || !bucket.balanceId || liveBalanceIds.has(bucket.balanceId)) {
      next.push(bucket)
      continue
    }
    const balance = balances.get(bucket.balanceId)
    if (!balance) throw new CrudHttpError(409, { error: 'invalid_tracking_state' })
    const nextReserved = toNumber(balance.quantityReserved) - bucket.quantity
    if (nextReserved < -QUANTITY_EPSILON) {
      throw new CrudHttpError(409, { error: 'invalid_tracking_state' })
    }
    setNumeric(balance as unknown as Record<string, unknown>, 'quantityReserved', nextReserved)
    released += bucket.quantity
    releasedBalanceIds.push(bucket.balanceId)
  }
  if (released <= QUANTITY_EPSILON) return []
  const nextQuantity = Math.max(0, toNumber(reservation.quantity) - released)
  setNumeric(reservation as unknown as Record<string, unknown>, 'quantity', nextQuantity)
  const stillAllocated = next.some((bucket) =>
    bucketLedgerState(bucket, allocationState) === 'allocated' && bucket.quantity > QUANTITY_EPSILON,
  )
  if (!stillAllocated && nextQuantity <= QUANTITY_EPSILON) reservation.status = 'released'
  reservation.metadata = {
    ...metadata,
    allocatedBuckets: next as unknown as JsonValue,
    allocationState: recomputeAllocationState(next),
    ...(reservation.status === 'released'
      ? { releasedReason: 'sales.order.cancelled', releasedAt: new Date().toISOString() }
      : {}),
  }
  return releasedBalanceIds
}

async function applyOrderCancellationOnce(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  scope: Scope,
  orderId: string,
): Promise<OrderCancellationOutcome> {
  const preview = await findNonCancelledPickTasks(em, scope, { salesOrderId: orderId })
  if (preview.length === 0) return emptyOrderCancellation()
  return runInTransaction(em, async (trx) => {
    const discovered = await findNonCancelledPickTasks(trx, scope, { salesOrderId: orderId })
    if (discovered.length === 0) return emptyOrderCancellation()
    const waveIds = [...new Set(discovered.map((pick) => {
      const waveId = relationId(pick.pickWave)
      if (!waveId) throw new CrudHttpError(409, { error: 'invalid_tracking_state' })
      return waveId
    }))].sort()
    const waves: PickWave[] = []
    for (const waveId of waveIds) waves.push(await lockWave(trx, ctx, waveId, scope))
    const listedTasks: PickTask[] = []
    for (const waveId of waveIds) {
      const tasks = await findWithDecryption(
        trx,
        PickTask,
        { pickWave: waveId, organizationId: scope.organizationId, deletedAt: null },
        { orderBy: { id: 'asc' } },
        scope,
      )
      listedTasks.push(...tasks)
    }
    const lockedTasks: PickTask[] = []
    for (const taskId of [...new Set(listedTasks.map((task) => task.id))].sort()) {
      lockedTasks.push(await lockTask(trx, ctx, taskId, scope))
    }
    const listedReservations = await findWithDecryption(
      trx,
      InventoryReservation,
      {
        sourceType: 'order',
        sourceId: orderId,
        status: 'active',
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        deletedAt: null,
      },
      { orderBy: { id: 'asc' } },
      scope,
    )
    const reservationIds = new Set(listedReservations.map((reservation) => reservation.id))
    for (const task of lockedTasks) {
      if (task.salesOrderId === orderId) reservationIds.add(task.reservationId)
    }
    const reservations: InventoryReservation[] = []
    for (const reservationId of [...reservationIds].sort()) {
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
    const lockedWaveIds = new Set(waveIds)
    const lockedTaskIds = new Set(lockedTasks.map((task) => task.id))
    const fresh = await findNonCancelledPickTasks(trx, scope, { salesOrderId: orderId })
    for (const pick of fresh) {
      const waveId = relationId(pick.pickWave)
      if (!waveId || !lockedWaveIds.has(waveId) || !lockedTaskIds.has(pick.id)) throw new StaleWaveSet()
    }
    const balanceIds = new Set<string>()
    for (const reservation of reservations) {
      if (reservation.status !== 'active') continue
      for (const bucket of readBuckets(reservation).buckets) {
        if (bucket.balanceId) balanceIds.add(bucket.balanceId)
      }
    }
    for (const task of lockedTasks) {
      if (task.salesOrderId === orderId && task.status === 'open' && !task.deletedAt) {
        balanceIds.add(task.sourceBalanceId)
      }
    }
    const balances = new Map<string, InventoryBalance>()
    for (const balanceId of [...balanceIds].sort()) {
      balances.set(balanceId, await lockBalance(trx, scope, balanceId))
    }
    const touchedReservations: InventoryReservation[] = []
    const seenReservations = new Set<string>()
    const rememberReservation = (reservation: InventoryReservation) => {
      if (seenReservations.has(reservation.id)) return
      seenReservations.add(reservation.id)
      touchedReservations.push(reservation)
    }
    for (const reservation of reservations) {
      if (reservation.orderCancelledAt) continue
      reservation.orderCancelledAt = new Date()
      rememberReservation(reservation)
    }
    const pickedReservationIds = new Set(
      lockedTasks
        .filter((task) => task.salesOrderId === orderId && !task.deletedAt && task.status !== 'cancelled')
        .map((task) => task.reservationId),
    )
    const cancelledTasks: PickTask[] = []
    const touchedBalances: InventoryBalance[] = []
    const seenBalances = new Set<string>()
    const rememberBalance = (balanceId: string) => {
      const balance = balances.get(balanceId)
      if (!balance || seenBalances.has(balance.id)) return
      seenBalances.add(balance.id)
      touchedBalances.push(balance)
    }
    const releasedReservations: InventoryReservation[] = []
    for (const reservation of reservations) {
      if (reservation.status !== 'active' || !pickedReservationIds.has(reservation.id)) continue
      const openTasks = lockedTasks.filter((task) =>
        task.reservationId === reservation.id
        && task.salesOrderId === orderId
        && task.status === 'open'
        && !task.deletedAt,
      )
      for (const task of openTasks) {
        deallocateOpenPick(reservation, balances, task.sourceBalanceId, toNumber(task.quantityRequested))
        rememberBalance(task.sourceBalanceId)
        task.status = 'cancelled'
        cancelledTasks.push(task)
      }
      const liveBalanceIds = new Set(
        lockedTasks
          .filter((task) =>
            task.reservationId === reservation.id
            && !task.deletedAt
            && (task.status === 'open' || task.status === 'in_progress'),
          )
          .map((task) => task.sourceBalanceId),
      )
      const releasedBalanceIds = releaseUnpickedReserved(reservation, balances, liveBalanceIds)
      if (releasedBalanceIds.length > 0) {
        rememberReservation(reservation)
        for (const balanceId of releasedBalanceIds) rememberBalance(balanceId)
        if ((reservation.status as InventoryReservation['status']) === 'released') releasedReservations.push(reservation)
      }
    }
    const packingTasks: PackingTask[] = []
    const touchedWaves: PickWave[] = []
    for (const wave of waves) {
      const before = wave.status
      const tasks = lockedTasks.filter((task) => relationId(task.pickWave) === wave.id && !task.deletedAt)
      const existingPacking = await loadWavePacking(trx, scope, wave.id)
      const created = await ensureOrderPackingTask(trx, scope, wave, tasks, orderId, existingPacking)
      if (created) {
        existingPacking.push(created)
        packingTasks.push(created)
      }
      recomputeWaveStatus(wave, tasks, existingPacking)
      if (wave.status !== before || created) touchedWaves.push(wave)
    }
    const changed = touchedReservations.length > 0
      || cancelledTasks.length > 0
      || releasedReservations.length > 0
      || packingTasks.length > 0
      || touchedWaves.length > 0
    if (changed) await trx.flush()
    return {
      changed,
      cancelledTasks,
      packingTasks,
      releasedReservations,
      touchedReservations,
      touchedBalances,
      touchedWaves,
    }
  })
}

const applyOrderCancellationCommand: CommandHandler<PickOrderCancellationInput, { ok: true }> = {
  id: 'wms.pick-tasks.apply-order-cancellation',
  isUndoable: false,
  async execute(rawInput, ctx) {
    const parsed = pickOrderCancellationSchema.parse(rawInput ?? {})
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope: Scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
    const em = resolveEm(ctx)
    let outcome: OrderCancellationOutcome | null = null
    for (let attempt = 0; attempt < ORDER_CANCEL_ATTEMPTS; attempt++) {
      try {
        outcome = await applyOrderCancellationOnce(em, ctx, scope, parsed.orderId)
        break
      } catch (error) {
        if (error instanceof StaleWaveSet) continue
        throw error
      }
    }
    if (!outcome) throw new Error('[internal] order cancellation could not lock a stable wave set')
    if (!outcome.changed) return { ok: true as const }
    for (const task of outcome.cancelledTasks) await emitUpdated(ctx, task, E.wms.pick_task)
    for (const wave of outcome.touchedWaves) await emitUpdated(ctx, wave, E.wms.pick_wave)
    for (const reservation of outcome.touchedReservations) {
      await emitUpdated(ctx, reservation, E.wms.inventory_reservation, inventoryReservationCrudIndexer, inventoryReservationCrudEvents)
    }
    for (const balance of outcome.touchedBalances) {
      await emitUpdated(ctx, balance, E.wms.inventory_balance, inventoryBalanceCrudIndexer, inventoryBalanceCrudEvents)
    }
    for (const task of outcome.cancelledTasks) {
      await emitWmsEvent('wms.pick_task.cancelled', {
        pickTaskId: task.id,
        tenantId: task.tenantId,
        organizationId: task.organizationId,
      }).catch(() => undefined)
    }
    for (const packing of outcome.packingTasks) {
      await emitWmsEvent('wms.packing.created', {
        packingTaskId: packing.id,
        pickWaveId: relationId(packing.pickWave),
        salesOrderId: packing.salesOrderId,
        tenantId: packing.tenantId,
        organizationId: packing.organizationId,
      }).catch(() => undefined)
    }
    for (const reservation of outcome.releasedReservations) {
      await emitWmsEvent('wms.inventory.released', {
        id: reservation.id,
        reservationId: reservation.id,
        warehouseId: relationId(reservation.warehouse),
        catalogVariantId: reservation.catalogVariantId,
        quantity: reservation.quantity,
        tenantId: reservation.tenantId,
        organizationId: reservation.organizationId,
      }).catch(() => undefined)
    }
    return { ok: true as const }
  },
  buildLog: async ({ input, ctx }) => {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('wms.audit.pickTask.applyOrderCancellation', 'Apply sales order cancellation to picks'),
      resourceKind: 'wms.pickTask',
      context: { cacheAliases: ['PickTask', 'PickWave'] },
      resourceId: input?.orderId ?? null,
      tenantId: input?.tenantId ?? ctx.auth?.tenantId ?? null,
      organizationId: input?.organizationId ?? ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
    }
  },
}

registerCommand(withRequiredFeatures(assignPickTaskCommand, [['wms.manage_pick_waves']]))
registerCommand(withRequiredFeatures(startPickTaskCommand, [['wms.execute_picks'], ['wms.manage_pick_waves']]))
registerCommand(withRequiredFeatures(confirmPickTaskCommand, [['wms.execute_picks'], ['wms.manage_pick_waves']]))
registerCommand(withRequiredFeatures(shortPickTaskCommand, [['wms.execute_picks'], ['wms.manage_pick_waves']]))
registerCommand(withRequiredFeatures(cancelPickTaskCommand, [['wms.manage_pick_waves']]))
registerCommand(withRequiredFeatures(applyOrderCancellationCommand, [['wms.manage_pick_waves']]))
