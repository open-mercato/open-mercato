/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import {
  beginTransactionLifetime,
  completeTransactionLifetime,
} from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { availabilityProviderRegistry } from '@open-mercato/shared/lib/availability'
import { AvailabilityReservation } from '../../data/entities'
import type { ResolvedAvailabilityPolicy } from '../policyResolution'
import { releaseAvailability, reserveAvailability } from '../reservationCommands'

const emitAvailabilityEvent = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('../../events', () => ({
  emitAvailabilityEvent: (...args: unknown[]) => emitAvailabilityEvent(...args),
}))

const reportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => reportError(...args) }),
}))

const findOneWithDecryption = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryption(...args),
  findWithDecryption: jest.fn(async () => []),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const OTHER_ORG = '33333333-3333-4333-8333-333333333333'
const PRODUCT_ID = '44444444-4444-4444-8444-444444444444'
const VARIANT_ID = '55555555-5555-4555-8555-555555555555'
const PRODUCT_TWO = '44444444-4444-4444-8444-444444444445'
const VARIANT_TWO = '55555555-5555-4555-8555-555555555556'
const STORE_ID = '66666666-6666-4666-8666-666666666666'
const SESSION_ID = '77777777-7777-4777-8777-777777777777'

type Row = Record<string, unknown>

function policy(overrides: Partial<Record<keyof ResolvedAvailabilityPolicy, unknown>> = {}): ResolvedAvailabilityPolicy {
  const field = <T,>(value: T) => ({ value, policySourceId: null })
  return {
    isStockManaged: field(overrides.isStockManaged ?? true),
    allowBackorder: field(overrides.allowBackorder ?? false),
    backorderLeadTimeDays: field(null),
    preorderReleaseAt: field(overrides.preorderReleaseAt ?? null),
    lowStockThreshold: field(null),
    minOrderQuantity: field(null),
    maxOrderQuantity: field(null),
    quantityIncrement: field(null),
    hideWhenOutOfStock: field(false),
    isActive: field(true),
  } as ResolvedAvailabilityPolicy
}

function createEm() {
  const holds = new Map<string, Row>()
  const calls: string[] = []
  const em: Row = {
    create: jest.fn((_entity: unknown, payload: Row) => ({ ...payload })),
    persist: jest.fn((entity: Row) => {
      calls.push('persist-hold')
      holds.set(entity.id as string, entity)
    }),
    flush: jest.fn(async () => undefined),
    nativeUpdate: jest.fn(async () => 1),
  }
  em.fork = jest.fn(() => em)
  em.transactional = jest.fn(async (cb: (trx: unknown) => Promise<unknown>) => cb(em))
  return { em, holds, calls }
}

function createWms(options: { gate?: unknown; release?: (input: Row) => unknown } = {}) {
  return {
    reserveLinesForCheckout: jest.fn(async (_trx: unknown, _ctx: unknown, input: { lines: Array<{ key: string; quantity: number; mode: string }> }) =>
      options.gate ?? {
        ok: true,
        lines: input.lines.map((line, index) => ({ key: line.key, sellable: 10, heldQuantity: line.quantity, reservationIds: [`wms-${index}`] })),
        sideEffects: { reservations: [{ entity: { id: 'wms-0' }, action: 'created' }] },
      },
    ),
    releaseInTransaction: jest.fn(async (_trx: unknown, _ctx: unknown, input: Row) =>
      options.release
        ? options.release(input)
        : {
            reservationId: input.reservationId,
            warehouseId: 'wh-1',
            catalogVariantId: VARIANT_ID,
            quantity: '2',
            reservationEntity: { id: input.reservationId },
            touchedBalances: [{ id: 'balance-1' }],
            alreadyReleased: false,
          },
    ),
    emitSideEffects: jest.fn(async () => undefined),
  }
}

function createContainer(options: {
  em: Row
  wms?: ReturnType<typeof createWms> | null
  policies?: ResolvedAvailabilityPolicy[]
  selectedProvider?: string
}) {
  const resolveMany = jest.fn(async (_em: unknown, scopes: unknown[]) => scopes.map((_scope, index) => options.policies?.[index] ?? policy()))
  const services: Record<string, unknown> = {
    em: options.em,
    policyResolutionService: { resolveMany, resolve: jest.fn() },
    moduleConfigService: { getValue: jest.fn(async () => options.selectedProvider ?? 'auto') },
  }
  if (options.wms) services.wmsReservationService = options.wms
  return {
    container: { resolve: (name: string) => services[name] } as unknown as CommandRuntimeContext['container'],
    resolveMany,
  }
}

function callerCtx(container: CommandRuntimeContext['container'], extra: Partial<CommandRuntimeContext> = {}): CommandRuntimeContext {
  return {
    container,
    auth: { sub: 'user-1', tenantId: TENANT, orgId: ORG },
    organizationScope: null,
    selectedOrganizationId: ORG,
    organizationIds: [ORG],
    ...extra,
  } as unknown as CommandRuntimeContext
}

function reserveInput(overrides: Row = {}) {
  return {
    tenantId: TENANT,
    organizationId: ORG,
    items: [{ catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, quantity: 2 }],
    sourceType: 'checkout',
    sourceId: SESSION_ID,
    idempotencyKey: 'key-1',
    storeId: STORE_ID,
    ...overrides,
  }
}

function useHoldStore(holds: Map<string, Row>, preset: Row | null = null) {
  findOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: Row) => {
    if (entity !== AvailabilityReservation) return null
    if (where.id) return holds.get(where.id as string) ?? null
    if (preset && where.idempotencyKey === preset.idempotencyKey) return preset
    return Array.from(holds.values()).find((hold) => hold.idempotencyKey === where.idempotencyKey) ?? null
  })
}

function eventIds(): string[] {
  return emitAvailabilityEvent.mock.calls.map(([id]) => id as string)
}

beforeEach(() => {
  availabilityProviderRegistry.reset()
  availabilityProviderRegistry.register({ id: 'catalog-only', getAvailability: jest.fn() })
  availabilityProviderRegistry.register({ id: 'wms', getAvailability: jest.fn() })
  findOneWithDecryption.mockReset()
  emitAvailabilityEvent.mockClear()
  reportError.mockClear()
})

describe('reserveAvailability', () => {
  it('writes the hold first, then gates, then stores the final items, and emits after the commit', async () => {
    const { em, holds, calls } = createEm()
    const wms = createWms()
    wms.reserveLinesForCheckout.mockImplementationOnce(async (_trx, _ctx, input) => {
      calls.push('gate')
      return {
        ok: true,
        lines: input.lines.map((line) => ({ key: line.key, sellable: 10, heldQuantity: line.quantity, reservationIds: ['wms-1'] })),
        sideEffects: { reservations: [{ entity: { id: 'wms-1' }, action: 'created' }] },
      }
    })
    useHoldStore(holds)
    const { container, resolveMany } = createContainer({ em, wms })

    const result = await reserveAvailability(container, reserveInput(), callerCtx(container))

    expect(calls).toEqual(['persist-hold', 'gate'])
    expect(resolveMany.mock.calls[0][1]).toEqual([
      { tenantId: TENANT, organizationId: ORG, storeId: STORE_ID, productId: PRODUCT_ID, variantId: VARIANT_ID },
    ])
    expect(wms.reserveLinesForCheckout.mock.calls[0][2]).toMatchObject({
      scope: { tenantId: TENANT, organizationId: ORG },
      sourceType: 'checkout',
      sourceId: SESSION_ID,
      holdId: result.reservationId,
      warehouseIds: null,
      lines: [{ catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, quantity: 2, mode: 'exact' }],
    })
    expect(result).toMatchObject({ reserved: true, status: 'active', shortfall: [] })
    expect(result.lines).toEqual([
      expect.objectContaining({ outcome: 'held', heldQuantity: 2, backorderQuantity: 0, available: 10 }),
    ])
    const hold = holds.get(result.reservationId as string)
    expect(hold).toMatchObject({ status: 'active', sourceId: SESSION_ID, wmsReservationIds: ['wms-1'], warehouseIds: null })
    expect((hold?.items as Row[])[0]).toMatchObject({ outcome: 'held', heldQuantity: 2 })
    expect(wms.emitSideEffects).toHaveBeenCalledTimes(1)
    expect(eventIds()).toEqual(['availability.reservation.created'])
    expect(emitAvailabilityEvent.mock.calls[0][1]).toMatchObject({
      tenantId: TENANT,
      organizationId: ORG,
      reservationId: result.reservationId,
      lines: [{ catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, heldQuantity: 2 }],
    })
  })

  it('holds what is sellable for a backorder line and records the backordered rest rounded to 4 places', async () => {
    const { em, holds } = createEm()
    const wms = createWms({
      gate: { ok: true, lines: [{ key: `${PRODUCT_ID}:${VARIANT_ID}`, sellable: 1.1111, heldQuantity: 1.1111, reservationIds: ['wms-1'] }], sideEffects: {} },
    })
    useHoldStore(holds)
    const { container } = createContainer({ em, wms, policies: [policy({ allowBackorder: true })] })

    const result = await reserveAvailability(container, reserveInput({
      items: [{ catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, quantity: 2.3333 }],
    }))

    expect(wms.reserveLinesForCheckout.mock.calls[0][2].lines[0].mode).toBe('up_to_sellable')
    expect(result.lines[0]).toMatchObject({ outcome: 'backorder', heldQuantity: 1.1111, backorderQuantity: 1.2222 })
  })

  it('stores the wms rows in variant order, whatever the order of the cart lines', async () => {
    const { em, holds } = createEm()
    const wms = createWms()
    useHoldStore(holds)
    const { container } = createContainer({ em, wms })

    const result = await reserveAvailability(container, reserveInput({
      items: [
        { catalogProductId: PRODUCT_TWO, catalogVariantId: VARIANT_TWO, quantity: 1 },
        { catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, quantity: 1 },
      ],
    }))

    expect(wms.reserveLinesForCheckout.mock.calls[0][2].lines.map((line: Row) => line.catalogVariantId)).toEqual([VARIANT_TWO, VARIANT_ID])
    expect(holds.get(result.reservationId as string)?.wmsReservationIds).toEqual(['wms-1', 'wms-0'])
  })

  it('treats every line as not_tracked when the tenant selected catalog-only, without calling the gate', async () => {
    const { em, holds } = createEm()
    const wms = createWms()
    useHoldStore(holds)
    const { container } = createContainer({ em, wms, selectedProvider: 'catalog-only' })

    const result = await reserveAvailability(container, reserveInput())

    expect(wms.reserveLinesForCheckout).not.toHaveBeenCalled()
    expect(result).toMatchObject({ reserved: true, lines: [expect.objectContaining({ outcome: 'not_tracked', heldQuantity: 0 })] })
    expect(holds.size).toBe(1)
    expect(wms.emitSideEffects).not.toHaveBeenCalled()
    expect(eventIds()).toEqual(['availability.reservation.created'])
  })

  it('treats every line as not_tracked when wmsReservationService is not registered', async () => {
    const { em, holds } = createEm()
    useHoldStore(holds)
    const { container } = createContainer({ em, wms: null })

    const result = await reserveAvailability(container, reserveInput())

    expect(result.lines[0].outcome).toBe('not_tracked')
  })

  it('treats a line whose policy is not stock-managed as not_tracked', async () => {
    const { em, holds } = createEm()
    const wms = createWms()
    useHoldStore(holds)
    const { container } = createContainer({ em, wms, policies: [policy({ isStockManaged: false })] })

    const result = await reserveAvailability(container, reserveInput())

    expect(wms.reserveLinesForCheckout).not.toHaveBeenCalled()
    expect(result.lines[0]).toMatchObject({ outcome: 'not_tracked', heldQuantity: 0, available: null })
  })

  it('returns preorder for a line whose release date is in the future and does not gate it', async () => {
    const { em, holds } = createEm()
    const wms = createWms()
    useHoldStore(holds)
    const { container } = createContainer({ em, wms, policies: [policy({ preorderReleaseAt: new Date(Date.now() + 86_400_000) })] })

    const result = await reserveAvailability(container, reserveInput())

    expect(wms.reserveLinesForCheckout).not.toHaveBeenCalled()
    expect(result.lines[0]).toMatchObject({ outcome: 'preorder', available: null })
  })

  it('refuses the whole call on a gate shortfall: nothing is written and shortfall.detected is emitted', async () => {
    const { em, holds } = createEm()
    const key = `${PRODUCT_ID}:${VARIANT_ID}`
    const wms = createWms({ gate: { ok: false, lines: [{ key, requested: 2, sellable: 1 }] } })
    useHoldStore(holds)
    const { container } = createContainer({ em, wms })

    const result = await reserveAvailability(container, reserveInput({
      items: [
        { catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, quantity: 2 },
        { catalogProductId: PRODUCT_TWO, catalogVariantId: VARIANT_TWO, quantity: 1 },
      ],
    }))

    expect(result).toMatchObject({ reserved: false, reservationId: null, status: null, expiresAt: null })
    expect(result.shortfall).toEqual([{ catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, requested: 2, available: 1 }])
    expect(result.lines.map((line) => [line.outcome, line.heldQuantity])).toEqual([
      ['shortfall', 0],
      ['held', 0],
    ])
    expect(wms.emitSideEffects).not.toHaveBeenCalled()
    expect(eventIds()).toEqual(['availability.shortfall.detected'])
    expect(emitAvailabilityEvent.mock.calls[0][1]).toMatchObject({ reason: 'reserve', sourceId: SESSION_ID })
  })

  it('answers a stock-managed line without a variant with a shortfall of 0 and opens no transaction', async () => {
    const { em, holds } = createEm()
    const wms = createWms()
    useHoldStore(holds)
    const { container } = createContainer({ em, wms })

    const result = await reserveAvailability(container, reserveInput({ items: [{ catalogProductId: PRODUCT_ID, quantity: 1 }] }))

    expect(result.shortfall).toEqual([{ catalogProductId: PRODUCT_ID, catalogVariantId: null, requested: 1, available: 0 }])
    expect(em.transactional).not.toHaveBeenCalled()
    expect(eventIds()).toEqual(['availability.shortfall.detected'])
  })

  it('replays a known key with the same content and answers 409 for different content', async () => {
    const { em, holds } = createEm()
    const wms = createWms()
    const stored: Row = {
      id: 'hold-1',
      idempotencyKey: 'key-1',
      sourceType: 'checkout',
      sourceId: SESSION_ID,
      status: 'released',
      expiresAt: new Date('2030-01-01T00:00:00.000Z'),
      items: [{ catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, requested: 2, outcome: 'held', heldQuantity: 2, backorderQuantity: 0 }],
    }
    useHoldStore(holds, stored)
    const { container } = createContainer({ em, wms })

    const replay = await reserveAvailability(container, reserveInput())
    expect(replay).toMatchObject({ reserved: true, reservationId: 'hold-1', status: 'released', expiresAt: '2030-01-01T00:00:00.000Z' })
    expect(em.transactional).not.toHaveBeenCalled()

    await expect(reserveAvailability(container, reserveInput({ sourceId: 'another-session' }))).rejects.toMatchObject({
      status: 409,
      body: { error: 'idempotency_key_mismatch' },
    })
    await expect(
      reserveAvailability(container, reserveInput({ items: [{ catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, quantity: 3 }] })),
    ).rejects.toMatchObject({ status: 409 })
    expect(eventIds()).toEqual([])
  })

  it('replays the winner when the hold insert loses the unique-key race, without gating', async () => {
    const { em } = createEm()
    const wms = createWms()
    const winner: Row = {
      id: 'hold-winner',
      idempotencyKey: 'key-1',
      sourceType: 'checkout',
      sourceId: SESSION_ID,
      status: 'active',
      expiresAt: new Date('2030-01-01T00:00:00.000Z'),
      items: [{ catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, requested: 2, outcome: 'held', heldQuantity: 2, backorderQuantity: 0 }],
    }
    let lookups = 0
    findOneWithDecryption.mockImplementation(async () => (lookups++ === 0 ? null : winner))
    ;(em.flush as jest.Mock).mockImplementationOnce(async () => {
      throw Object.assign(new Error('duplicate key'), { code: '23505' })
    })
    const { container } = createContainer({ em, wms })

    const result = await reserveAvailability(container, reserveInput())

    expect(result).toMatchObject({ reserved: true, reservationId: 'hold-winner' })
    expect(wms.reserveLinesForCheckout).not.toHaveBeenCalled()
    expect(eventIds()).toEqual([])
  })

  it('answers 403 when the input organization differs from the caller context', async () => {
    const { em } = createEm()
    const { container } = createContainer({ em, wms: createWms() })

    await expect(reserveAvailability(container, reserveInput({ organizationId: OTHER_ORG }), callerCtx(container))).rejects.toMatchObject({
      status: 403,
    })
    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })

  it('fails with an internal error when ctx.transactionalEm carries no transaction lifetime', async () => {
    const { em } = createEm()
    const { container } = createContainer({ em, wms: createWms() })

    await expect(
      reserveAvailability(container, reserveInput(), callerCtx(container, { transactionalEm: em as unknown as EntityManager })),
    ).rejects.toThrow('[internal]')
  })

  it('defers the post-commit work to the caller lifetime and drops it on rollback', async () => {
    const { em, holds } = createEm()
    const wms = createWms()
    useHoldStore(holds)
    const { container } = createContainer({ em, wms })
    const callerEm = em as unknown as EntityManager

    const lifetime = beginTransactionLifetime(callerEm)
    const result = await reserveAvailability(container, reserveInput(), callerCtx(container, { transactionalEm: callerEm }))
    expect(result.reserved).toBe(true)
    expect(em.fork).not.toHaveBeenCalled()
    expect(eventIds()).toEqual([])
    expect(wms.emitSideEffects).not.toHaveBeenCalled()
    await completeTransactionLifetime(callerEm, lifetime, 'rolled_back')
    expect(eventIds()).toEqual([])
    expect(wms.emitSideEffects).not.toHaveBeenCalled()

    const second = beginTransactionLifetime(callerEm)
    await reserveAvailability(container, reserveInput({ idempotencyKey: 'key-2' }), callerCtx(container, { transactionalEm: callerEm }))
    await completeTransactionLifetime(callerEm, second, 'committed')
    expect(eventIds()).toEqual(['availability.reservation.created'])
    expect(wms.emitSideEffects).toHaveBeenCalledTimes(1)
  })

  it('emits shortfall.detected under a caller transaction when its lifetime completes, whatever the outcome', async () => {
    const { em, holds } = createEm()
    const wms = createWms({ gate: { ok: false, lines: [{ key: `${PRODUCT_ID}:${VARIANT_ID}`, requested: 2, sellable: 0 }] } })
    useHoldStore(holds)
    const { container } = createContainer({ em, wms })
    const callerEm = em as unknown as EntityManager

    const lifetime = beginTransactionLifetime(callerEm)
    await reserveAvailability(container, reserveInput(), callerCtx(container, { transactionalEm: callerEm }))
    expect(eventIds()).toEqual([])
    await completeTransactionLifetime(callerEm, lifetime, 'rolled_back')
    expect(eventIds()).toEqual(['availability.shortfall.detected'])
  })

  it('reports a failed event emission instead of throwing after the commit', async () => {
    const { em, holds } = createEm()
    useHoldStore(holds)
    emitAvailabilityEvent.mockImplementationOnce(async () => {
      throw new Error('bus down')
    })
    const { container } = createContainer({ em, wms: createWms() })

    const result = await reserveAvailability(container, reserveInput())

    expect(result.reserved).toBe(true)
    expect(reportError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ code: 'availability.reservation_event_failed' }))
  })
})

describe('releaseAvailability', () => {
  function activeHold(overrides: Row = {}): Row {
    return {
      id: 'hold-1',
      tenantId: TENANT,
      organizationId: ORG,
      idempotencyKey: 'key-1',
      sourceType: 'checkout',
      sourceId: SESSION_ID,
      status: 'active',
      expiresAt: new Date('2030-01-01T00:00:00.000Z'),
      items: [{ catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, requested: 2, outcome: 'held', heldQuantity: 2, backorderQuantity: 0 }],
      wmsReservationIds: ['wms-1', 'wms-2'],
      ...overrides,
    }
  }

  const releaseInput = { tenantId: TENANT, organizationId: ORG, idempotencyKey: 'key-1', reason: 'checkout_compensation' }

  it('returns not_found for an unknown key and the current status for a hold that is not active', async () => {
    const { em } = createEm()
    const { container } = createContainer({ em, wms: createWms() })

    findOneWithDecryption.mockResolvedValueOnce(null)
    await expect(releaseAvailability(container, releaseInput)).resolves.toEqual({ reservationId: null, status: 'not_found', released: false })

    findOneWithDecryption.mockResolvedValueOnce(activeHold({ status: 'committed' }))
    await expect(releaseAvailability(container, releaseInput)).resolves.toEqual({ reservationId: 'hold-1', status: 'committed', released: false })
    expect(em.nativeUpdate).not.toHaveBeenCalled()
    expect(eventIds()).toEqual([])
  })

  it('moves an active hold to released by CAS, releases its wms rows without options and skips already released rows', async () => {
    const { em } = createEm()
    const wms = createWms({
      release: (input) =>
        input.reservationId === 'wms-2'
          ? { reservationId: 'wms-2', warehouseId: 'wh-1', catalogVariantId: VARIANT_ID, quantity: '0', reservationEntity: { id: 'wms-2' }, touchedBalances: [], alreadyReleased: true }
          : { reservationId: 'wms-1', warehouseId: 'wh-1', catalogVariantId: VARIANT_ID, quantity: '2', reservationEntity: { id: 'wms-1' }, touchedBalances: [{ id: 'b-1' }], alreadyReleased: false },
    })
    findOneWithDecryption.mockResolvedValueOnce(activeHold())
    const { container } = createContainer({ em, wms })

    const result = await releaseAvailability(container, releaseInput, callerCtx(container))

    expect(result).toEqual({ reservationId: 'hold-1', status: 'released', released: true })
    expect(em.nativeUpdate).toHaveBeenCalledWith(
      AvailabilityReservation,
      { id: 'hold-1', tenantId: TENANT, organizationId: ORG, status: 'active' },
      expect.objectContaining({ status: 'released', statusReason: 'checkout_compensation' }),
    )
    expect(wms.releaseInTransaction).toHaveBeenCalledTimes(2)
    for (const call of wms.releaseInTransaction.mock.calls) expect(call).toHaveLength(3)
    expect(wms.emitSideEffects).toHaveBeenCalledWith(expect.anything(), {
      reservations: [{ entity: { id: 'wms-1' }, action: 'updated' }],
      balances: [{ entity: { id: 'b-1' }, action: 'updated' }],
      released: [{ reservationId: 'wms-1', warehouseId: 'wh-1', catalogVariantId: VARIANT_ID, quantity: '2' }],
    })
    expect(eventIds()).toEqual(['availability.reservation.released'])
    expect(emitAvailabilityEvent.mock.calls[0][1]).toMatchObject({ reservationId: 'hold-1', reason: 'checkout_compensation', sourceId: SESSION_ID })
  })

  it('changes nothing and emits nothing when the CAS loses to a concurrent transition', async () => {
    const { em } = createEm()
    const wms = createWms()
    ;(em.nativeUpdate as jest.Mock).mockResolvedValueOnce(0)
    findOneWithDecryption.mockResolvedValueOnce(activeHold()).mockResolvedValueOnce(activeHold({ status: 'expired' }))
    const { container } = createContainer({ em, wms })

    const result = await releaseAvailability(container, releaseInput)

    expect(result).toEqual({ reservationId: 'hold-1', status: 'expired', released: false })
    expect(wms.releaseInTransaction).not.toHaveBeenCalled()
    expect(eventIds()).toEqual([])
  })

  it('releases a hold that owns no wms rows even when wms is absent', async () => {
    const { em } = createEm()
    findOneWithDecryption.mockResolvedValueOnce(activeHold({ wmsReservationIds: [] }))
    const { container } = createContainer({ em, wms: null })

    const result = await releaseAvailability(container, releaseInput)

    expect(result.released).toBe(true)
    expect(eventIds()).toEqual(['availability.reservation.released'])
  })
})
