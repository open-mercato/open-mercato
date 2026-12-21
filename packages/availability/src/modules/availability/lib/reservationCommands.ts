/**
 * The reservation lifecycle of `availability` (§4.1, §4.1b): `availability.reserve`,
 * `availability.release` and `availability.commit`. The expiry sweep and the drift check
 * (`lib/reservationSweep.ts`) reuse the helpers marked `@internal`.
 *
 * `availability` never imports `wms`. The `wms` service is soft-resolved and typed by the
 * duck types below, which name only the methods and fields this file uses.
 */
import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getTransactionLifetime, onTransactionLifetimeComplete } from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { buildTrustedCommandContext } from '@open-mercato/shared/lib/commands/trusted-context'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { CrudHttpError, isUniqueViolation } from '@open-mercato/shared/lib/crud/errors'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  availabilityItemKey,
  resolveSelectedAvailabilityProvider,
  type AvailabilityModuleConfigReader,
} from '@open-mercato/shared/lib/availability'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  AvailabilityReservation,
  type AvailabilityReservationItemSnapshot,
  type AvailabilityReservationLineOutcome,
  type AvailabilityReservationStatus,
} from '../data/entities'
import {
  AVAILABILITY_QUANTITY_DECIMAL_PLACES,
  availabilityCommitInputSchema,
  availabilityReleaseInputSchema,
  availabilityReserveInputSchema,
  type AvailabilityShortfallLine,
} from '../data/validators'
import { emitAvailabilityEvent, type AvailabilityEventId } from '../events'
import type { PolicyResolutionService, ResolvedAvailabilityPolicy } from './policyResolution'
import { notifyStockLostAfterPayment } from './stockLostNotification'

export type { AvailabilityShortfallLine } from '../data/validators'

const logger = createLogger('availability').child({ component: 'reservation-commands' })

const WMS_PROVIDER_ID = 'wms'

export type ReservationScope = { tenantId: string; organizationId: string }

export type AvailabilityReservationLine = {
  key: string
  catalogProductId: string
  catalogVariantId: string | null
  requested: number
  outcome: AvailabilityReservationLineOutcome
  heldQuantity: number
  backorderQuantity: number
  available: number | null
}

export type ReserveAvailabilityResult = {
  reserved: boolean
  reservationId: string | null
  status: AvailabilityReservationStatus | null
  expiresAt: string | null
  lines: AvailabilityReservationLine[]
  shortfall: AvailabilityShortfallLine[]
}

export type ReleaseAvailabilityResult = {
  reservationId: string | null
  status: AvailabilityReservationStatus | 'not_found'
  released: boolean
}

export type CommitAvailabilityResult = {
  reservationId: string
  status: 'committed' | 'recovered' | 'stock_lost'
  shortfall: AvailabilityShortfallLine[]
}

/** @internal — shared with `lib/reservationSweep.ts`; not part of the module contract. */
export type WmsReservationRowLike = {
  id: string
  status: string
  sourceType: string
  sourceId: string
  catalogVariantId: string
  warehouse?: { id: string } | null
  metadata?: Record<string, unknown> | null
}

/** @internal — shared with `lib/reservationSweep.ts`; not part of the module contract. */
export type WmsScopedReservationRowLike = WmsReservationRowLike & { tenantId: string; organizationId: string }

/** @internal — shared with `lib/reservationSweep.ts`; not part of the module contract. */
export type WmsConvertResultLike = {
  reservationId: string
  reservationEntity: WmsReservationRowLike | null
  outcome: 'converted' | 'already_converted' | 'covered_released' | 'not_convertible'
  reason?: string
  touchedBalances: unknown[]
  releasedQuantity?: string
}

/** @internal — shared with `lib/reservationSweep.ts`; not part of the module contract. */
export type WmsSideEffectsLike = {
  reservations?: Array<{ entity: unknown; action: 'created' | 'updated' }>
  balances?: Array<{ entity: unknown; action: 'updated' }>
  released?: Array<{ reservationId: string; warehouseId: string; catalogVariantId: string; quantity: string }>
}

type GateLineInput = {
  key: string
  catalogProductId: string
  catalogVariantId: string
  quantity: number
  mode: 'exact' | 'up_to_sellable'
}

type GateLineResult = { key: string; sellable: number; heldQuantity: number; reservationIds: string[] }
type GateShortfallLine = { key: string; requested: number; sellable: number }
type GateResult = { ok: true; lines: GateLineResult[]; sideEffects: WmsSideEffectsLike } | { ok: false; lines: GateShortfallLine[] }

/** @internal — shared with `lib/reservationSweep.ts`; not part of the module contract. */
export type WmsReservationServiceLike = {
  reserveLinesForCheckout(
    trx: EntityManager,
    ctx: CommandRuntimeContext,
    input: {
      scope: ReservationScope
      lines: GateLineInput[]
      sourceType: 'checkout' | 'order'
      sourceId: string
      holdId: string
      expiresAt: Date | null
      warehouseIds?: string[] | null
    },
  ): Promise<GateResult>
  releaseInTransaction(
    trx: EntityManager,
    ctx: CommandRuntimeContext,
    input: ReservationScope & { reservationId: string; reason: string },
  ): Promise<{
    reservationId: string
    warehouseId: string
    catalogVariantId: string
    quantity: string
    reservationEntity: unknown
    touchedBalances: unknown[]
    alreadyReleased?: boolean
  }>
  convertInTransaction(
    trx: EntityManager,
    ctx: CommandRuntimeContext,
    input: ReservationScope & {
      reservationId: string
      sourceType: 'order'
      sourceId: string
      expectedSourceId?: string
      holdId?: string
    },
  ): Promise<WmsConvertResultLike>
  findReservationsByIds(
    trx: EntityManager,
    ctx: CommandRuntimeContext,
    input: ReservationScope & { ids: string[] },
  ): Promise<WmsReservationRowLike[]>
  lockOrderDemandInTransaction(
    trx: EntityManager,
    ctx: CommandRuntimeContext,
    input: {
      scope: ReservationScope
      orderId: string
      lines: Array<{ catalogProductId: string; catalogVariantId: string }>
      warehouseIds?: string[] | null
    },
  ): Promise<Map<string, number>>
  listActiveReservationsBySourceType(
    trx: EntityManager,
    input: { tenantId: string; sourceType: string; createdBefore: Date; cursor?: string | null; limit: number },
  ): Promise<WmsScopedReservationRowLike[]>
  emitSideEffects(ctx: CommandRuntimeContext, sideEffects: WmsSideEffectsLike): Promise<void>
}

/** @internal — shared with `lib/reservationSweep.ts`; not part of the module contract. */
export type Resolver = CommandRuntimeContext['container']

type NormalizedItem = { catalogProductId: string; catalogVariantId: string | null; quantity: number }

type ClassifiedLine = {
  key: string
  catalogProductId: string
  catalogVariantId: string | null
  requested: number
  kind: 'not_tracked' | 'preorder' | 'missing_variant' | 'gate'
  allowBackorder: boolean
}

function roundQuantity(value: number): number {
  return Number(value.toFixed(AVAILABILITY_QUANTITY_DECIMAL_PLACES))
}

function reportFailure(err: unknown, code: string, attributes: Record<string, string>): void {
  logger.warn('reservation post-commit work failed', { code, ...attributes, err })
  getTelemetryRuntime()?.reportError(err, { module: 'availability', code, attributes })
}

/** The caller's transaction, when it passed one. Its lifetime is what tells this command when that transaction commits. */
function resolveCallerTransaction(callerCtx: CommandRuntimeContext | undefined, commandId: string): EntityManager | null {
  const transactionalEm = callerCtx?.transactionalEm ?? null
  if (transactionalEm && !getTransactionLifetime(transactionalEm)) {
    throw new Error(`[internal] ${commandId} received ctx.transactionalEm without an active transaction lifetime`)
  }
  return transactionalEm
}

/** Runs post-commit work now, or when the caller's transaction completes (§4.1b "Called inside a caller's transaction"). */
function runAfterCommit(
  callerTrx: EntityManager | null,
  work: () => Promise<void>,
  options: { evenOnRollback?: boolean } = {},
): Promise<void> {
  if (!callerTrx) return work()
  onTransactionLifetimeComplete(callerTrx, async (outcome) => {
    if (outcome === 'committed' || options.evenOnRollback) await work()
  })
  return Promise.resolve()
}

/** @internal — shared with `lib/reservationSweep.ts`; not part of the module contract. */
export async function emitSafely(eventId: AvailabilityEventId, payload: Record<string, unknown>, scope: ReservationScope): Promise<void> {
  try {
    await emitAvailabilityEvent(eventId, payload, {
      persistent: true,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    })
  } catch (err) {
    reportFailure(err, 'availability.reservation_event_failed', { eventId })
  }
}

/** @internal — shared with `lib/reservationSweep.ts`; not part of the module contract. */
export function buildServiceCtx(container: Resolver, scope: ReservationScope, reason: string): CommandRuntimeContext {
  const { ctx } = buildTrustedCommandContext({
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    actorType: 'system',
    reason,
  })
  return { ...ctx, container }
}

/** `not_tracked` unless `wms` is installed AND it is the tenant's selected provider (§4.1, D-R5-18). */
async function resolveTrackingWmsService(container: Resolver, tenantId: string): Promise<WmsReservationServiceLike | null> {
  const wmsService = tryResolve<WmsReservationServiceLike>(container, 'wmsReservationService')
  if (!wmsService) return null
  const provider = await resolveSelectedAvailabilityProvider({
    tenantId,
    moduleConfig: tryResolve<AvailabilityModuleConfigReader>(container, 'moduleConfigService'),
  })
  return provider?.id === WMS_PROVIDER_ID ? wmsService : null
}

function classifyLine(item: NormalizedItem, policy: ResolvedAvailabilityPolicy | undefined, tracked: boolean, now: Date): ClassifiedLine {
  const base = {
    key: availabilityItemKey(item),
    catalogProductId: item.catalogProductId,
    catalogVariantId: item.catalogVariantId,
    requested: item.quantity,
    allowBackorder: false,
  }
  if (!tracked || !policy || !policy.isStockManaged.value) return { ...base, kind: 'not_tracked' }
  const releaseAt = policy.preorderReleaseAt.value
  if (releaseAt && releaseAt.getTime() > now.getTime()) return { ...base, kind: 'preorder' }
  if (!item.catalogVariantId) return { ...base, kind: 'missing_variant' }
  return { ...base, kind: 'gate', allowBackorder: policy.allowBackorder.value }
}

function toGateLine(line: ClassifiedLine): GateLineInput {
  return {
    key: line.key,
    catalogProductId: line.catalogProductId,
    catalogVariantId: line.catalogVariantId as string,
    quantity: line.requested,
    mode: line.allowBackorder ? 'up_to_sellable' : 'exact',
  }
}

function lineWith(line: ClassifiedLine, outcome: AvailabilityReservationLineOutcome, heldQuantity: number, available: number | null): AvailabilityReservationLine {
  const held = roundQuantity(heldQuantity)
  return {
    key: line.key,
    catalogProductId: line.catalogProductId,
    catalogVariantId: line.catalogVariantId,
    requested: line.requested,
    outcome,
    heldQuantity: held,
    backorderQuantity: outcome === 'backorder' ? roundQuantity(line.requested - held) : 0,
    available,
  }
}

/** The line as written before the gate runs; a gate line is overwritten with its real outcome in the same transaction. */
function provisionalLine(line: ClassifiedLine): AvailabilityReservationLine {
  if (line.kind === 'not_tracked' || line.kind === 'preorder') return lineWith(line, line.kind, 0, null)
  return lineWith(line, line.allowBackorder ? 'backorder' : 'held', 0, null)
}

function finalLine(line: ClassifiedLine, gateByKey: Map<string, GateLineResult>): AvailabilityReservationLine {
  if (line.kind !== 'gate') return provisionalLine(line)
  const gate = gateByKey.get(line.key)
  const heldQuantity = gate?.heldQuantity ?? 0
  const outcome: AvailabilityReservationLineOutcome = heldQuantity >= line.requested ? 'held' : 'backorder'
  return lineWith(line, outcome, heldQuantity, gate?.sellable ?? null)
}

/** On a refused call every line holds nothing (§4.1, all or nothing). */
function refusedLine(line: ClassifiedLine, shortfallByKey: Map<string, AvailabilityShortfallLine>): AvailabilityReservationLine {
  const shortfall = shortfallByKey.get(line.key)
  if (shortfall) return lineWith(line, 'shortfall', 0, shortfall.available)
  return provisionalLine(line)
}

function toItemSnapshot(line: AvailabilityReservationLine): AvailabilityReservationItemSnapshot {
  return {
    catalogProductId: line.catalogProductId,
    catalogVariantId: line.catalogVariantId,
    requested: line.requested,
    outcome: line.outcome,
    heldQuantity: line.heldQuantity,
    backorderQuantity: line.backorderQuantity,
  }
}

function itemsMatch(stored: AvailabilityReservationItemSnapshot[], items: NormalizedItem[]): boolean {
  if (stored.length !== items.length) return false
  const storedByKey = new Map(stored.map((item) => [availabilityItemKey(item), item]))
  return items.every((item) => storedByKey.get(availabilityItemKey(item))?.requested === item.quantity)
}

/** A known key replays the stored hold when the call carries the same content, and answers 409 otherwise (A15). */
function replayOrThrowMismatch(existing: AvailabilityReservation, sourceId: string, items: NormalizedItem[]): ReserveAvailabilityResult {
  if (existing.sourceType !== 'checkout' || existing.sourceId !== sourceId || !itemsMatch(existing.items, items)) {
    throw new CrudHttpError(409, { error: 'idempotency_key_mismatch' })
  }
  return {
    reserved: true,
    reservationId: existing.id,
    status: existing.status,
    expiresAt: existing.expiresAt.toISOString(),
    lines: existing.items.map((item) => ({
      key: availabilityItemKey(item),
      catalogProductId: item.catalogProductId,
      catalogVariantId: item.catalogVariantId,
      requested: item.requested,
      outcome: item.outcome,
      heldQuantity: item.heldQuantity,
      backorderQuantity: item.backorderQuantity,
      available: null,
    })),
    shortfall: [],
  }
}

/**
 * The hold's `wms` rows in `(catalog_variant_id, warehouse_id)` order. `release` walks them in one
 * transaction, so every release locks balances in the gate's variant order and no two releases
 * lock the same variants in opposite orders.
 */
function orderedWmsReservationIds(
  gateLines: Array<{ key: string; catalogVariantId: string | null }>,
  results: GateLineResult[],
): string[] {
  const variantByKey = new Map(gateLines.map((line) => [line.key, line.catalogVariantId ?? '']))
  return [...results]
    .sort((left, right) => {
      const leftVariant = variantByKey.get(left.key) ?? ''
      const rightVariant = variantByKey.get(right.key) ?? ''
      if (leftVariant < rightVariant) return -1
      if (leftVariant > rightVariant) return 1
      return 0
    })
    .flatMap((line) => line.reservationIds)
}

function findHold(em: EntityManager, scope: ReservationScope, idempotencyKey: string): Promise<AvailabilityReservation | null> {
  return findOneWithDecryption(
    em,
    AvailabilityReservation,
    { tenantId: scope.tenantId, organizationId: scope.organizationId, idempotencyKey },
    undefined,
    scope,
  )
}

/** Thrown inside the transaction on a refused gate, so the hold row and every `wms` row roll back with it. */
class ReserveShortfallSignal extends Error {
  constructor(readonly shortfall: AvailabilityShortfallLine[]) {
    super('[internal] availability.reserve: shortfall, rolling back')
  }
}

/** @internal — shared with `lib/reservationSweep.ts`; not part of the module contract. */
export function heldLinesPayload(lines: Array<Pick<AvailabilityReservationLine, 'catalogProductId' | 'catalogVariantId' | 'heldQuantity'>>) {
  return lines.map((line) => ({
    catalogProductId: line.catalogProductId,
    catalogVariantId: line.catalogVariantId,
    heldQuantity: line.heldQuantity,
  }))
}

/**
 * `availability.reserve` (§4.1, §4.1b). One transaction: the hold row first (D-R5-AV1), then the
 * `wms` gate, then the hold's final items. A shortfall rolls everything back. Post-commit work
 * (wms side effects and events, `availability.reservation.created`) runs after the commit, or
 * after the caller's commit when the caller passed `ctx.transactionalEm`.
 *
 * `callerCtx` is the command-bus context; the input scope must match it (403 otherwise) before
 * the `wms` service gets a system context scoped to that input.
 */
export async function reserveAvailability(
  container: Resolver,
  rawInput: unknown,
  callerCtx?: CommandRuntimeContext,
): Promise<ReserveAvailabilityResult> {
  const input = availabilityReserveInputSchema.parse(rawInput)
  if (callerCtx) {
    ensureTenantScope(callerCtx, input.tenantId)
    ensureOrganizationScope(callerCtx, input.organizationId)
  }
  const callerTrx = resolveCallerTransaction(callerCtx, 'availability.reserve')
  const scope: ReservationScope = { tenantId: input.tenantId, organizationId: input.organizationId }
  const em = callerTrx ?? (container.resolve('em') as EntityManager).fork()
  const items: NormalizedItem[] = input.items.map((item) => ({
    catalogProductId: item.catalogProductId,
    catalogVariantId: item.catalogVariantId ?? null,
    quantity: item.quantity,
  }))

  const existing = await findHold(em, scope, input.idempotencyKey)
  if (existing) return replayOrThrowMismatch(existing, input.sourceId, items)

  const policyService = tryResolve<PolicyResolutionService>(container, 'policyResolutionService')
  const wmsService = await resolveTrackingWmsService(container, scope.tenantId)
  const policies = policyService
    ? await policyService.resolveMany(
        em,
        items.map((item) => ({
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          storeId: input.storeId ?? null,
          productId: item.catalogProductId,
          variantId: item.catalogVariantId,
        })),
      )
    : []
  const now = new Date()
  const classified = items.map((item, index) => classifyLine(item, policies[index], !!wmsService, now))

  const refuse = async (shortfall: AvailabilityShortfallLine[]): Promise<ReserveAvailabilityResult> => {
    await runAfterCommit(
      callerTrx,
      () =>
        emitSafely(
          'availability.shortfall.detected',
          { tenantId: scope.tenantId, organizationId: scope.organizationId, sourceType: 'checkout', sourceId: input.sourceId, reason: 'reserve', lines: shortfall },
          scope,
        ),
      { evenOnRollback: true },
    )
    const shortfallByKey = new Map(shortfall.map((line) => [availabilityItemKey(line), line]))
    return {
      reserved: false,
      reservationId: null,
      status: null,
      expiresAt: null,
      lines: classified.map((line) => refusedLine(line, shortfallByKey)),
      shortfall,
    }
  }

  const missingVariantLines = classified.filter((line) => line.kind === 'missing_variant')
  if (missingVariantLines.length > 0) {
    return refuse(
      missingVariantLines.map((line) => ({
        catalogProductId: line.catalogProductId,
        catalogVariantId: null,
        requested: line.requested,
        available: 0,
      })),
    )
  }

  const gateLines = classified.filter((line) => line.kind === 'gate')
  const expiresAt = new Date(now.getTime() + input.ttlSeconds * 1000)
  const serviceCtx = buildServiceCtx(container, scope, 'availability.reserve')
  const holdId = randomUUID()

  type Written = { kind: 'written'; lines: AvailabilityReservationLine[]; sideEffects: WmsSideEffectsLike }
  type Replayed = { kind: 'replayed'; result: ReserveAvailabilityResult }
  let outcome: Written | Replayed
  try {
    outcome = await em.transactional(async (trx): Promise<Written | Replayed> => {
      try {
        await trx.transactional(
          async (holdTrx) => {
            holdTrx.persist(
              holdTrx.create(AvailabilityReservation, {
                id: holdId,
                tenantId: scope.tenantId,
                organizationId: scope.organizationId,
                idempotencyKey: input.idempotencyKey,
                sourceType: 'checkout',
                sourceId: input.sourceId,
                status: 'active',
                expiresAt,
                items: classified.map(provisionalLine).map(toItemSnapshot),
                warehouseIds: input.warehouseIds ?? null,
                wmsReservationIds: [],
              }),
            )
            await holdTrx.flush()
          },
          { clear: true },
        )
      } catch (err) {
        if (!isUniqueViolation(err)) throw err
        const winner = await findHold(trx, scope, input.idempotencyKey)
        if (!winner) throw err
        return { kind: 'replayed', result: replayOrThrowMismatch(winner, input.sourceId, items) }
      }

      if (gateLines.length === 0 || !wmsService) {
        return { kind: 'written', lines: classified.map(provisionalLine), sideEffects: {} }
      }

      const gate = await wmsService.reserveLinesForCheckout(trx, serviceCtx, {
        scope,
        lines: gateLines.map(toGateLine),
        sourceType: 'checkout',
        sourceId: input.sourceId,
        holdId,
        expiresAt,
        warehouseIds: input.warehouseIds ?? null,
      })
      if (!gate.ok) {
        const gateLineByKey = new Map(gateLines.map((line) => [line.key, line]))
        throw new ReserveShortfallSignal(
          gate.lines.map((line) => {
            const source = gateLineByKey.get(line.key)
            return {
              catalogProductId: source?.catalogProductId ?? '',
              catalogVariantId: source?.catalogVariantId ?? null,
              requested: line.requested,
              available: roundQuantity(line.sellable),
            }
          }),
        )
      }

      const gateByKey = new Map(gate.lines.map((line) => [line.key, line]))
      const lines = classified.map((line) => finalLine(line, gateByKey))
      const hold = await findOneWithDecryption(
        trx,
        AvailabilityReservation,
        { id: holdId, tenantId: scope.tenantId, organizationId: scope.organizationId },
        undefined,
        scope,
      )
      if (!hold) throw new Error('[internal] availability.reserve: hold row missing after insert')
      hold.items = lines.map(toItemSnapshot)
      hold.wmsReservationIds = orderedWmsReservationIds(gateLines, gate.lines)
      await trx.flush()
      return { kind: 'written', lines, sideEffects: gate.sideEffects }
    })
  } catch (err) {
    if (err instanceof ReserveShortfallSignal) return refuse(err.shortfall)
    throw err
  }

  if (outcome.kind === 'replayed') return outcome.result

  const { lines, sideEffects } = outcome
  await runAfterCommit(callerTrx, async () => {
    if (wmsService) await wmsService.emitSideEffects(serviceCtx, sideEffects)
    await emitSafely(
      'availability.reservation.created',
      {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        reservationId: holdId,
        sourceType: 'checkout',
        sourceId: input.sourceId,
        lines: heldLinesPayload(lines),
      },
      scope,
    )
  })

  return {
    reserved: true,
    reservationId: holdId,
    status: 'active',
    expiresAt: expiresAt.toISOString(),
    lines,
    shortfall: [],
  }
}

/**
 * @internal — shared with `lib/reservationSweep.ts`; not part of the module contract.
 * Releases the listed `wms` rows of a hold on the caller's transaction, in the given (stored)
 * order, so every path locks balances in the gate's variant order. A row that is no longer
 * `active` adds no side effect (RL-12); every released row adds its `released` entry.
 */
export async function releaseHoldRowsInTransaction(
  trx: EntityManager,
  wmsService: WmsReservationServiceLike,
  serviceCtx: CommandRuntimeContext,
  input: { scope: ReservationScope; reservationIds: string[]; reason: string; sideEffects: CollectedSideEffects },
): Promise<void> {
  for (const reservationId of input.reservationIds) {
    const result = await wmsService.releaseInTransaction(trx, serviceCtx, {
      tenantId: input.scope.tenantId,
      organizationId: input.scope.organizationId,
      reservationId,
      reason: input.reason,
    })
    if (result.alreadyReleased) continue
    input.sideEffects.reservations.push({ entity: result.reservationEntity, action: 'updated' })
    for (const balance of result.touchedBalances) input.sideEffects.balances.push({ entity: balance, action: 'updated' })
    input.sideEffects.released.push({
      reservationId: result.reservationId,
      warehouseId: result.warehouseId,
      catalogVariantId: result.catalogVariantId,
      quantity: result.quantity,
    })
  }
}

/**
 * `availability.release` (§4.1, A21). CAS `active → released` and the hold's `wms` rows released
 * in the same transaction. A hold that is not `active`, or an unknown key, changes nothing. A `wms`
 * row that is already released adds no side effect (RL-12). Only the CAS winner emits
 * `availability.reservation.released`.
 */
export async function releaseAvailability(
  container: Resolver,
  rawInput: unknown,
  callerCtx?: CommandRuntimeContext,
): Promise<ReleaseAvailabilityResult> {
  const input = availabilityReleaseInputSchema.parse(rawInput)
  if (callerCtx) {
    ensureTenantScope(callerCtx, input.tenantId)
    ensureOrganizationScope(callerCtx, input.organizationId)
  }
  const callerTrx = resolveCallerTransaction(callerCtx, 'availability.release')
  const scope: ReservationScope = { tenantId: input.tenantId, organizationId: input.organizationId }
  const em = callerTrx ?? (container.resolve('em') as EntityManager).fork()

  const hold = await findHold(em, scope, input.idempotencyKey)
  if (!hold) return { reservationId: null, status: 'not_found', released: false }
  if (hold.status !== 'active') return { reservationId: hold.id, status: hold.status, released: false }

  const wmsService = tryResolve<WmsReservationServiceLike>(container, 'wmsReservationService')
  const serviceCtx = buildServiceCtx(container, scope, 'availability.release')
  const sideEffects = emptySideEffects()

  const transition = await em.transactional(async (trx): Promise<{ released: boolean; status: AvailabilityReservationStatus }> => {
    const affected = await trx.nativeUpdate(
      AvailabilityReservation,
      { id: hold.id, tenantId: scope.tenantId, organizationId: scope.organizationId, status: 'active' },
      { status: 'released', statusReason: input.reason, updatedAt: new Date() },
    )
    if (affected === 0) {
      const current = await findOneWithDecryption(
        trx,
        AvailabilityReservation,
        { id: hold.id, tenantId: scope.tenantId, organizationId: scope.organizationId },
        undefined,
        scope,
      )
      return { released: false, status: current?.status ?? hold.status }
    }
    if (hold.wmsReservationIds.length === 0) return { released: true, status: 'released' }
    if (!wmsService) {
      throw new Error('[internal] availability.release: the hold owns wms rows but wmsReservationService is not registered')
    }
    await releaseHoldRowsInTransaction(trx, wmsService, serviceCtx, {
      scope,
      reservationIds: hold.wmsReservationIds,
      reason: input.reason,
      sideEffects,
    })
    return { released: true, status: 'released' }
  })

  if (transition.released) {
    await runAfterCommit(callerTrx, async () => {
      if (wmsService && sideEffects.released.length > 0) await wmsService.emitSideEffects(serviceCtx, sideEffects)
      await emitSafely(
        'availability.reservation.released',
        {
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          reservationId: hold.id,
          sourceType: 'checkout',
          sourceId: hold.sourceId,
          lines: heldLinesPayload(hold.items),
          reason: input.reason,
        },
        scope,
      )
    })
  }

  return { reservationId: hold.id, status: transition.status, released: transition.released }
}

const COMMIT_RECOVERY_RELEASE_REASON = 'commit_recovery'
const STOCK_LOST_STATUS_REASON = 'stock_lost_after_payment'
const MAX_COMMIT_ATTEMPTS = 3

/** Thrown inside the conversion transaction when a `wms` row cannot be converted, so every conversion rolls back before recovery. */
class HoldNotConvertibleSignal extends Error {
  constructor(readonly wmsReservationId: string, readonly reason: string | undefined) {
    super('[internal] availability.commit: a wms row is not convertible, rolling back to recovery')
  }
}

/** Thrown inside the recovery transaction on a re-gate shortfall, so the releases it made roll back with it. */
class CommitRecoveryRollback extends Error {
  constructor(readonly shortfall: AvailabilityShortfallLine[]) {
    super('[internal] availability.commit: recovery shortfall, rolling back')
  }
}

/** @internal — shared with `lib/reservationSweep.ts`; not part of the module contract. */
export type CollectedSideEffects = Required<WmsSideEffectsLike>

/** @internal — shared with `lib/reservationSweep.ts`; not part of the module contract. */
export type StockManagedLine = { key: string; catalogProductId: string; catalogVariantId: string; heldQuantity: number }

type CommitContext = {
  container: Resolver
  em: EntityManager
  callerTrx: EntityManager | null
  scope: ReservationScope
  wmsService: WmsReservationServiceLike | null
  serviceCtx: CommandRuntimeContext
  orderId: string
}

/** @internal — shared with `lib/reservationSweep.ts`; not part of the module contract. */
export function emptySideEffects(): CollectedSideEffects {
  return { reservations: [], balances: [], released: [] }
}

/** @internal — shared with `lib/reservationSweep.ts`; not part of the module contract. */
export function hasSideEffects(sideEffects: CollectedSideEffects): boolean {
  return sideEffects.reservations.length > 0 || sideEffects.balances.length > 0 || sideEffects.released.length > 0
}

/** @internal — shared with `lib/reservationSweep.ts`; not part of the module contract. */
export function mergeSideEffects(target: CollectedSideEffects, source: WmsSideEffectsLike): void {
  target.reservations.push(...(source.reservations ?? []))
  target.balances.push(...(source.balances ?? []))
  target.released.push(...(source.released ?? []))
}

/** @internal — shared with `lib/reservationSweep.ts`; not part of the module contract. */
export function addConvertSideEffects(target: CollectedSideEffects, result: WmsConvertResultLike): void {
  if (result.outcome !== 'converted' && result.outcome !== 'covered_released') return
  const row = result.reservationEntity
  if (row) target.reservations.push({ entity: row, action: 'updated' })
  for (const balance of result.touchedBalances) target.balances.push({ entity: balance, action: 'updated' })
  if (row && result.releasedQuantity !== undefined) {
    target.released.push({
      reservationId: result.reservationId,
      warehouseId: row.warehouse?.id ?? '',
      catalogVariantId: row.catalogVariantId,
      quantity: result.releasedQuantity,
    })
  }
}

/** @internal — shared with `lib/reservationSweep.ts`; not part of the module contract. */
export function stockManagedLines(hold: AvailabilityReservation): StockManagedLine[] {
  return hold.items.flatMap((item) => {
    if (item.outcome !== 'held' && item.outcome !== 'backorder') return []
    if (!item.catalogVariantId || item.heldQuantity <= 0) return []
    return [{
      key: availabilityItemKey(item),
      catalogProductId: item.catalogProductId,
      catalogVariantId: item.catalogVariantId,
      heldQuantity: item.heldQuantity,
    }]
  })
}

/** @internal — shared with `lib/reservationSweep.ts`; not part of the module contract. */
export function lockLines(lines: StockManagedLine[]): Array<{ catalogProductId: string; catalogVariantId: string }> {
  return lines.map((line) => ({ catalogProductId: line.catalogProductId, catalogVariantId: line.catalogVariantId }))
}

/** What the order still needs per line: the hold's `heldQuantity` minus what the order already holds (D-R5-AV4). */
function nettedGateLines(lines: StockManagedLine[], heldByVariant: Map<string, number>): GateLineInput[] {
  return lines.flatMap((line) => {
    const need = roundQuantity(line.heldQuantity - (heldByVariant.get(line.catalogVariantId) ?? 0))
    if (need <= 0) return []
    return [{
      key: line.key,
      catalogProductId: line.catalogProductId,
      catalogVariantId: line.catalogVariantId,
      quantity: need,
      mode: 'exact' as const,
    }]
  })
}

function toShortfall(gateLines: GateLineInput[], shortfall: GateShortfallLine[]): AvailabilityShortfallLine[] {
  const gateLineByKey = new Map(gateLines.map((line) => [line.key, line]))
  return shortfall.map((line) => {
    const source = gateLineByKey.get(line.key)
    return {
      catalogProductId: source?.catalogProductId ?? '',
      catalogVariantId: source?.catalogVariantId ?? null,
      requested: line.requested,
      available: roundQuantity(line.sellable),
    }
  })
}

function rereadHold(em: EntityManager, scope: ReservationScope, holdId: string): Promise<AvailabilityReservation | null> {
  return findOneWithDecryption(
    em,
    AvailabilityReservation,
    { id: holdId, tenantId: scope.tenantId, organizationId: scope.organizationId },
    { refresh: true },
    scope,
  )
}

/** A `committed` or `stock_lost` hold answers from its stored state (D-R5-AV3); another order's key is a mismatch. */
function terminalResult(hold: AvailabilityReservation, orderId: string): CommitAvailabilityResult | null {
  if (hold.status !== 'committed' && hold.status !== 'stock_lost') return null
  if (hold.orderId !== orderId) throw new CrudHttpError(409, { error: 'idempotency_key_mismatch' })
  if (hold.status === 'committed') return { reservationId: hold.id, status: 'committed', shortfall: [] }
  return { reservationId: hold.id, status: 'stock_lost', shortfall: hold.shortfall ?? [] }
}

function committedPayload(commit: CommitContext, hold: AvailabilityReservation, recovered: boolean): Record<string, unknown> {
  return {
    tenantId: commit.scope.tenantId,
    organizationId: commit.scope.organizationId,
    reservationId: hold.id,
    sourceType: 'checkout',
    sourceId: hold.sourceId,
    orderId: commit.orderId,
    lines: heldLinesPayload(hold.items),
    ...(recovered ? { recovered: true } : {}),
  }
}

type ConversionOutcome = { kind: 'committed' } | { kind: 'cas_missed' } | { kind: 'not_convertible' }

/**
 * The `active` path of `commit` (§4.1 "Commit"): one transaction takes the order's warehouse rows
 * and demand locks, moves the hold to `committed` by CAS and converts every `wms` row in its stored
 * order. A row that is not convertible rolls the whole transaction back.
 */
async function convertActiveHold(commit: CommitContext, hold: AvailabilityReservation): Promise<ConversionOutcome> {
  const { scope, wmsService, serviceCtx, orderId } = commit
  const lines = stockManagedLines(hold)
  const sideEffects = emptySideEffects()
  let won: boolean
  try {
    won = await commit.em.transactional(async (trx) => {
      if (wmsService && lines.length > 0) {
        await wmsService.lockOrderDemandInTransaction(trx, serviceCtx, {
          scope,
          orderId,
          lines: lockLines(lines),
          warehouseIds: hold.warehouseIds ?? null,
        })
      }
      const affected = await trx.nativeUpdate(
        AvailabilityReservation,
        { id: hold.id, tenantId: scope.tenantId, organizationId: scope.organizationId, status: 'active' },
        { status: 'committed', orderId, updatedAt: new Date() },
      )
      if (affected === 0) return false
      if (!wmsService) return true
      for (const reservationId of hold.wmsReservationIds) {
        const result = await wmsService.convertInTransaction(trx, serviceCtx, {
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          reservationId,
          sourceType: 'order',
          sourceId: orderId,
          expectedSourceId: hold.sourceId,
          holdId: hold.id,
        })
        if (result.outcome === 'not_convertible') throw new HoldNotConvertibleSignal(reservationId, result.reason)
        addConvertSideEffects(sideEffects, result)
      }
      return true
    })
  } catch (err) {
    if (err instanceof HoldNotConvertibleSignal) {
      logger.info('commit falls back to recovery', { holdId: hold.id, wmsReservationId: err.wmsReservationId, reason: err.reason })
      return { kind: 'not_convertible' }
    }
    throw err
  }
  if (!won) return { kind: 'cas_missed' }

  await runAfterCommit(commit.callerTrx, async () => {
    if (wmsService && hasSideEffects(sideEffects)) await wmsService.emitSideEffects(serviceCtx, sideEffects)
    await emitSafely('availability.reservation.committed', committedPayload(commit, hold, false), scope)
  })
  return { kind: 'committed' }
}

/**
 * The `stock_lost` transition (§4.1 "Commit recovery", D-R5-AV3): a short transaction (a savepoint
 * under a caller's transaction) moves the hold by CAS on the status recovery read. Only the call
 * whose CAS matched emits the shortfall and notifies ops; a loser returns the stored result.
 */
async function markStockLost(
  commit: CommitContext,
  hold: AvailabilityReservation,
  readStatus: AvailabilityReservationStatus,
  shortfall: AvailabilityShortfallLine[],
): Promise<CommitAvailabilityResult> {
  const { scope, orderId } = commit
  const won = await commit.em.transactional(async (trx) => {
    const affected = await trx.nativeUpdate(
      AvailabilityReservation,
      { id: hold.id, tenantId: scope.tenantId, organizationId: scope.organizationId, status: readStatus },
      { status: 'stock_lost', orderId, statusReason: STOCK_LOST_STATUS_REASON, shortfall, updatedAt: new Date() },
    )
    return affected > 0
  })
  if (!won) {
    const current = await rereadHold(commit.em, scope, hold.id)
    const terminal = current ? terminalResult(current, orderId) : null
    if (terminal) return terminal
    throw new CrudHttpError(409, { error: 'commit_conflict' })
  }

  await runAfterCommit(commit.callerTrx, async () => {
    await emitSafely(
      'availability.shortfall.detected',
      {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        sourceType: 'checkout',
        sourceId: hold.sourceId,
        reason: STOCK_LOST_STATUS_REASON,
        orderId,
        lines: shortfall,
      },
      scope,
    )
    await notifyStockLostAfterPayment(commit.container, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      holdId: hold.id,
      orderId,
      lostLineCount: shortfall.length,
    })
  })
  return { reservationId: hold.id, status: 'stock_lost', shortfall }
}

/**
 * Commit recovery (§4.1): one transaction, for a hold the sweep or a compensation moved on, or one
 * with a row that was not convertible. It takes the order's warehouse rows and demand locks first,
 * moves the hold to `committed` by CAS on the status it read before it touches any `wms` row (the
 * lock order of `release` and the sweep: hold, then rows), releases the hold's leftover `'checkout'`
 * rows, re-gates what the order still needs in `exact` mode as `order` rows within the hold's
 * warehouses, and rewrites `wms_reservation_ids` to the new rows. A shortfall rolls all of it back
 * and the hold becomes `stock_lost`.
 */
async function recoverHold(commit: CommitContext, hold: AvailabilityReservation): Promise<CommitAvailabilityResult> {
  const { scope, wmsService, serviceCtx, orderId } = commit
  const readStatus = hold.status
  const lines = wmsService ? stockManagedLines(hold) : []
  const sideEffects = emptySideEffects()
  try {
    await commit.em.transactional(async (trx) => {
      const heldByVariant = wmsService && lines.length > 0
        ? await wmsService.lockOrderDemandInTransaction(trx, serviceCtx, {
            scope,
            orderId,
            lines: lockLines(lines),
            warehouseIds: hold.warehouseIds ?? null,
          })
        : new Map<string, number>()

      const claimed = await trx.nativeUpdate(
        AvailabilityReservation,
        { id: hold.id, tenantId: scope.tenantId, organizationId: scope.organizationId, status: readStatus },
        { status: 'committed', orderId, updatedAt: new Date() },
      )
      if (claimed === 0) throw new CrudHttpError(409, { error: 'commit_conflict' })

      if (wmsService && hold.wmsReservationIds.length > 0) {
        const owned = await wmsService.findReservationsByIds(trx, serviceCtx, {
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          ids: hold.wmsReservationIds,
        })
        for (const row of owned) {
          if (row.status !== 'active' || row.sourceType !== 'checkout' || row.sourceId !== hold.sourceId) continue
          const released = await wmsService.releaseInTransaction(trx, serviceCtx, {
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
            reservationId: row.id,
            reason: COMMIT_RECOVERY_RELEASE_REASON,
          })
          if (released.alreadyReleased) continue
          sideEffects.reservations.push({ entity: released.reservationEntity, action: 'updated' })
          for (const balance of released.touchedBalances) sideEffects.balances.push({ entity: balance, action: 'updated' })
          sideEffects.released.push({
            reservationId: released.reservationId,
            warehouseId: released.warehouseId,
            catalogVariantId: released.catalogVariantId,
            quantity: released.quantity,
          })
        }
      }

      const gateLines = nettedGateLines(lines, heldByVariant)
      if (!wmsService) return
      let wmsReservationIds: string[] = []
      if (gateLines.length > 0) {
        const gate = await wmsService.reserveLinesForCheckout(trx, serviceCtx, {
          scope,
          lines: gateLines,
          sourceType: 'order',
          sourceId: orderId,
          holdId: hold.id,
          expiresAt: null,
          warehouseIds: hold.warehouseIds ?? null,
        })
        if (!gate.ok) throw new CommitRecoveryRollback(toShortfall(gateLines, gate.lines))
        mergeSideEffects(sideEffects, gate.sideEffects)
        wmsReservationIds = orderedWmsReservationIds(gateLines, gate.lines)
      }

      await trx.nativeUpdate(
        AvailabilityReservation,
        { id: hold.id, tenantId: scope.tenantId, organizationId: scope.organizationId },
        { wmsReservationIds },
      )
    })
  } catch (err) {
    if (err instanceof CommitRecoveryRollback) return markStockLost(commit, hold, readStatus, err.shortfall)
    throw err
  }

  await runAfterCommit(commit.callerTrx, async () => {
    if (wmsService && hasSideEffects(sideEffects)) await wmsService.emitSideEffects(serviceCtx, sideEffects)
    await emitSafely('availability.reservation.committed', committedPayload(commit, hold, true), scope)
  })
  return { reservationId: hold.id, status: 'recovered', shortfall: [] }
}

/**
 * `availability.commit` (§4.1, D-R5-8). Converts a checkout hold into order reservations in place:
 * the stock is never unheld. A hold the sweep or a compensation moved on, or one whose rows are not
 * convertible, is recovered once through the gate; a recovery shortfall makes it `stock_lost`,
 * surfaced by an event and an ops notification. Idempotent per `(idempotencyKey, orderId)`.
 *
 * A tenant without a resolvable `wmsReservationService` still moves the hold by CAS; AV3's drift
 * check (c) repairs a committed hold whose rows stayed `'checkout'`.
 */
export async function commitAvailability(
  container: Resolver,
  rawInput: unknown,
  callerCtx?: CommandRuntimeContext,
): Promise<CommitAvailabilityResult> {
  const input = availabilityCommitInputSchema.parse(rawInput)
  if (callerCtx) {
    ensureTenantScope(callerCtx, input.tenantId)
    ensureOrganizationScope(callerCtx, input.organizationId)
  }
  const callerTrx = resolveCallerTransaction(callerCtx, 'availability.commit')
  const scope: ReservationScope = { tenantId: input.tenantId, organizationId: input.organizationId }
  const em = callerTrx ?? (container.resolve('em') as EntityManager).fork()
  const commit: CommitContext = {
    container,
    em,
    callerTrx,
    scope,
    wmsService: tryResolve<WmsReservationServiceLike>(container, 'wmsReservationService') ?? null,
    serviceCtx: buildServiceCtx(container, scope, 'availability.commit'),
    orderId: input.orderId,
  }

  let hold = await findHold(em, scope, input.idempotencyKey)
  let recover = false
  for (let attempt = 0; attempt < MAX_COMMIT_ATTEMPTS; attempt += 1) {
    if (!hold) throw new CrudHttpError(404, { error: 'reservation_not_found' })
    const terminal = terminalResult(hold, input.orderId)
    if (terminal) return terminal
    if (hold.status !== 'active' || recover) return recoverHold(commit, hold)
    const outcome = await convertActiveHold(commit, hold)
    if (outcome.kind === 'committed') return { reservationId: hold.id, status: 'committed', shortfall: [] }
    recover = outcome.kind === 'not_convertible'
    hold = await rereadHold(em, scope, hold.id)
  }
  throw new CrudHttpError(409, { error: 'commit_conflict' })
}
