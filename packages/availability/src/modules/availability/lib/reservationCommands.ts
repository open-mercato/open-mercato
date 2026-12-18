/**
 * The reservation lifecycle of `availability` (§4.1, §4.1b): `availability.reserve` and
 * `availability.release`. `availability.commit` and the expiry sweep are later steps.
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
  availabilityReleaseInputSchema,
  availabilityReserveInputSchema,
  type AvailabilityShortfallLine,
} from '../data/validators'
import { emitAvailabilityEvent, type AvailabilityEventId } from '../events'
import type { PolicyResolutionService, ResolvedAvailabilityPolicy } from './policyResolution'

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

type WmsSideEffectsLike = {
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

type WmsReservationServiceLike = {
  reserveLinesForCheckout(
    trx: EntityManager,
    ctx: CommandRuntimeContext,
    input: {
      scope: ReservationScope
      lines: GateLineInput[]
      sourceType: 'checkout'
      sourceId: string
      holdId: string
      expiresAt: Date | null
      warehouseIds?: string[] | null
    },
  ): Promise<{ ok: true; lines: GateLineResult[]; sideEffects: WmsSideEffectsLike } | { ok: false; lines: GateShortfallLine[] }>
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
  emitSideEffects(ctx: CommandRuntimeContext, sideEffects: WmsSideEffectsLike): Promise<void>
}

type Resolver = CommandRuntimeContext['container']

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

async function emitSafely(eventId: AvailabilityEventId, payload: Record<string, unknown>, scope: ReservationScope): Promise<void> {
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

function buildServiceCtx(container: Resolver, scope: ReservationScope, reason: string): CommandRuntimeContext {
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
function orderedWmsReservationIds(gateLines: ClassifiedLine[], results: GateLineResult[]): string[] {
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

function heldLinesPayload(lines: Array<Pick<AvailabilityReservationLine, 'catalogProductId' | 'catalogVariantId' | 'heldQuantity'>>) {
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
  const sideEffects: Required<WmsSideEffectsLike> = { reservations: [], balances: [], released: [] }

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
    for (const reservationId of hold.wmsReservationIds) {
      const result = await wmsService.releaseInTransaction(trx, serviceCtx, {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        reservationId,
        reason: input.reason,
      })
      if (result.alreadyReleased) continue
      sideEffects.reservations.push({ entity: result.reservationEntity, action: 'updated' })
      for (const balance of result.touchedBalances) sideEffects.balances.push({ entity: balance, action: 'updated' })
      sideEffects.released.push({
        reservationId: result.reservationId,
        warehouseId: result.warehouseId,
        catalogVariantId: result.catalogVariantId,
        quantity: result.quantity,
      })
    }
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
