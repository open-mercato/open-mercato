// findWithDecryption is mocked to a thin pass-through so these tests exercise the sweep's own
// query/transition logic against a fake EntityManager, not the real tenant-encryption pipeline
// (which the module's other command tests avoid the same way — see
// `commands/__tests__/cart.test.ts`'s `findOneWithDecryption` mock).
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: async (em: any, entity: any, where: any, options: any) => em.find(entity, where, options),
}))

jest.mock('../../events', () => ({
  emitCartEvent: jest.fn(async () => undefined),
}))

const mockLineMutationLock = {
  busyCartIds: new Set<string>(),
  calls: [] as Array<{ cartIds: unknown; label: string; waitDeadlineMs: unknown }>,
  beforePhases: null as null | ((cartId: string) => void),
}

jest.mock('../lineMutationLock', () => {
  const actual = jest.requireActual('../lineMutationLock')
  return {
    ...actual,
    withCartLineMutationLock: jest.fn(
      async (_em: unknown, cartIds: string, phases: Array<() => Promise<void>>, label: string, waitDeadlineMs: unknown) => {
        mockLineMutationLock.calls.push({ cartIds, label, waitDeadlineMs })
        if (mockLineMutationLock.busyCartIds.has(cartIds)) throw new actual.CartLineMutationLockTimeoutError()
        mockLineMutationLock.beforePhases?.(cartIds)
        for (const phase of phases) await phase()
      },
    ),
  }
})

import { registerTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { Cart, CartLine, CartMergeLog, CartPromotionApplication } from '../../data/entities'
import { emitCartEvent } from '../../events'
import {
  purgeExpiredCarts,
  releaseCartCodeReservations,
  resolveAwaitingApprovalStaleCutoff,
  releaseStaleCartLocks,
  sweepAbandonedCarts,
  sweepExpiredCarts,
  sweepExpiredProposals,
  type CartCodeServiceLike,
} from '../sweepers'

const emitMock = emitCartEvent as jest.MockedFunction<typeof emitCartEvent>

const TENANT = 'tenant-cart-sweep-1'
const ORG = 'org-cart-sweep-1'
const NOW = new Date('2026-10-15T12:00:00.000Z')

function makeCart(overrides: Partial<Cart> = {}): Cart {
  return {
    id: `cart-${Math.random().toString(36).slice(2)}`,
    tenantId: TENANT,
    organizationId: ORG,
    kind: 'basket',
    status: 'active',
    channel: 'storefront',
    storeId: null,
    customerId: null,
    customerUserId: null,
    email: null,
    currencyCode: 'EUR',
    grandTotalGrossAmount: null,
    lastActivityAt: NOW,
    expiresAt: new Date(NOW.getTime() + 7 * 24 * 60 * 60 * 1000),
    resolvedAt: null,
    lockedAt: null,
    lockExpiresAt: null,
    checkoutSessionId: null,
    checkoutAttempt: null,
    proposedToCartId: null,
    approvalId: null,
    awaitingApprovalSince: null,
    updatedAt: NOW,
    ...overrides,
  } as Cart
}

function makeMergeLog(overrides: Partial<CartMergeLog> = {}): CartMergeLog {
  return {
    id: `merge-log-${Math.random().toString(36).slice(2)}`,
    tenantId: TENANT,
    organizationId: ORG,
    sourceCartId: 'unused-source',
    targetCartId: 'unused-target',
    proposalCartId: null,
    strategy: 'sum',
    sourceSnapshot: [],
    outcome: [],
    mergedByActorType: 'buyer',
    mergedByActorId: null,
    createdAt: NOW,
    ...overrides,
  } as CartMergeLog
}

function makeCartLine(overrides: Partial<CartLine> = {}): CartLine {
  return {
    id: `line-${Math.random().toString(36).slice(2)}`,
    tenantId: TENANT,
    organizationId: ORG,
    cartId: 'unset',
    origin: 'customer',
    deletedAt: null,
    ...overrides,
  } as CartLine
}

function makeCartPromotionApplication(overrides: Partial<CartPromotionApplication> = {}): CartPromotionApplication {
  return {
    id: `application-${Math.random().toString(36).slice(2)}`,
    tenantId: TENANT,
    organizationId: ORG,
    cartId: 'unset',
    promotionId: 'promotion-1',
    codeId: null,
    ...overrides,
  } as CartPromotionApplication
}

function makeCodeService(): jest.Mocked<CartCodeServiceLike> {
  return { releaseCode: jest.fn(async () => undefined) }
}

function findCallsFor(em: { find: jest.Mock }, entity: unknown): number {
  return em.find.mock.calls.filter(([calledEntity]) => calledEntity === entity).length
}

function withTelemetryReporter(): { reportError: jest.Mock; unregister: () => void } {
  const reportError = jest.fn()
  const unregister = registerTelemetryRuntime({
    canUseGlobalTracePropagation: () => false,
    captureTraceContext: () => ({}),
    continueTrace: (_carrier, _name, operation) => operation(),
    recordHttpDuration: () => undefined,
    reportError,
    shutdown: async () => undefined,
  })
  return { reportError, unregister }
}

const ABANDONED_PAYLOAD_KEYS = [
  'cartId',
  'channel',
  'currencyCode',
  'customerId',
  'customerUserId',
  'grandTotalGrossAmount',
  'hasEmail',
  'lastActivityAt',
  'lineCount',
  'organizationId',
  'storeId',
  'tenantId',
]

// Evaluates one MikroORM-style filter value ($in/$lt/$gt/$ne, ANDed when combined on one key).
function matchesValue(actual: unknown, condition: unknown): boolean {
  if (condition && typeof condition === 'object' && !(condition instanceof Date) && !Array.isArray(condition)) {
    return Object.entries(condition as Record<string, unknown>).every(([op, opValue]) => {
      switch (op) {
        case '$in':
          return (opValue as unknown[]).includes(actual)
        case '$lt':
          return actual instanceof Date && opValue instanceof Date && actual < opValue
        case '$gt':
          if (typeof actual === 'string' && typeof opValue === 'string') return actual > opValue
          return actual instanceof Date && opValue instanceof Date && actual > opValue
        case '$ne':
          return actual !== opValue
        default:
          return true
      }
    })
  }
  return actual === condition
}

function matchesWhere(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (key === '$and') return (value as Record<string, unknown>[]).every((clause) => matchesWhere(row, clause))
    if (key === '$or') return (value as Record<string, unknown>[]).some((clause) => matchesWhere(row, clause))
    return matchesValue(row[key], value)
  })
}

// Minimal EM stub shared by all four sweeps: `find` filters the right in-memory table by the
// exact WHERE shape the sweep under test issues; `nativeUpdate`/`nativeDelete` apply the same
// guard to the matching rows. Mirrors
// push_notifications/lib/__tests__/push-reaper.test.ts's own `makeEm` helper.
function makeEm(
  initialCarts: Cart[],
  initialMergeLogs: CartMergeLog[] = [],
  lines: CartLine[] = [],
  applications: CartPromotionApplication[] = [],
) {
  let carts = initialCarts
  let mergeLogs = initialMergeLogs

  return {
    find: jest.fn(async (entity: unknown, where: Record<string, unknown>, options?: { limit?: number; orderBy?: Record<string, 'ASC' | 'DESC'>; fields?: string[] }) => {
      const table: unknown[] =
        entity === CartMergeLog ? mergeLogs : entity === CartLine ? lines : entity === CartPromotionApplication ? applications : carts
      let matched = table.filter((row) => matchesWhere(row as unknown as Record<string, unknown>, where))
      if (options?.orderBy) {
        const entries = Object.entries(options.orderBy)
        matched = [...matched].sort((a: any, b: any) => {
          for (const [field, dir] of entries) {
            const av = a[field]
            const bv = b[field]
            let cmp = 0
            if (av instanceof Date && bv instanceof Date) cmp = av.getTime() - bv.getTime()
            else if (av < bv) cmp = -1
            else if (av > bv) cmp = 1
            if (cmp !== 0) return dir === 'DESC' ? -cmp : cmp
          }
          return 0
        })
      }
      if (typeof options?.limit === 'number') matched = matched.slice(0, options.limit)
      return matched
    }),
    refresh: jest.fn(async (row: Cart) => (carts.includes(row) ? row : null)),
    nativeUpdate: jest.fn(async (entity: unknown, where: Record<string, unknown>, data: Record<string, unknown>) => {
      const table = entity === CartMergeLog ? mergeLogs : carts
      const matched = table.filter((row) => matchesWhere(row as unknown as Record<string, unknown>, where))
      for (const row of matched) Object.assign(row, data)
      return matched.length
    }),
    nativeDelete: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      const table = entity === CartMergeLog ? mergeLogs : carts
      const matched = table.filter((row) => matchesWhere(row as unknown as Record<string, unknown>, where))
      const matchedIds = new Set(matched.map((row) => (row as unknown as { id: string }).id))
      if (entity === CartMergeLog) mergeLogs = mergeLogs.filter((row) => !matchedIds.has(row.id))
      else carts = carts.filter((row) => !matchedIds.has(row.id))
      return matched.length
    }),
  }
}

beforeEach(() => {
  emitMock.mockClear()
  delete process.env.CART_INACTIVITY_WINDOW_HOURS
  delete process.env.CART_LOCK_TIMEOUT_MINUTES
})

describe('sweepAbandonedCarts', () => {
  it('transitions an active basket past the inactivity window to abandoned and emits cart.cart.abandoned', async () => {
    const stale = makeCart({ id: 'stale-1', lastActivityAt: new Date(NOW.getTime() - 25 * 60 * 60 * 1000) })
    const em = makeEm([stale])

    const result = await sweepAbandonedCarts(em as never, { tenantId: TENANT }, NOW)

    expect(result).toEqual({ transitioned: 1 })
    expect(stale.status).toBe('abandoned')
    expect(stale.resolvedAt).toEqual(NOW)
    expect(stale.updatedAt).toEqual(NOW)
    expect(emitMock).toHaveBeenCalledWith(
      'cart.cart.abandoned',
      {
        cartId: 'stale-1',
        tenantId: TENANT,
        organizationId: ORG,
        storeId: null,
        channel: 'storefront',
        customerId: null,
        customerUserId: null,
        hasEmail: false,
        currencyCode: 'EUR',
        grandTotalGrossAmount: null,
        lineCount: 0,
        lastActivityAt: stale.lastActivityAt.toISOString(),
      },
      { persistent: true, tenantId: TENANT, organizationId: ORG },
    )
  })

  it('emits the full K9 payload shape, with a line count and hasEmail instead of the stored e-mail', async () => {
    const richCart = makeCart({
      id: 'rich-1',
      lastActivityAt: new Date(NOW.getTime() - 25 * 60 * 60 * 1000),
      channel: 'pos',
      storeId: 'store-1',
      customerId: 'customer-1',
      customerUserId: 'customer-user-1',
      email: 'buyer@example.com',
      currencyCode: 'USD',
      grandTotalGrossAmount: '42.5000',
    })
    const lines = [makeCartLine({ cartId: 'rich-1' }), makeCartLine({ cartId: 'rich-1' }), makeCartLine({ cartId: 'other-cart' })]
    const em = makeEm([richCart], [], lines)

    const result = await sweepAbandonedCarts(em as never, { tenantId: TENANT }, NOW)

    expect(result).toEqual({ transitioned: 1 })
    expect(emitMock).toHaveBeenCalledTimes(1)
    const payload = emitMock.mock.calls[0][1] as Record<string, unknown>
    expect(Object.keys(payload).sort()).toEqual(ABANDONED_PAYLOAD_KEYS)
    expect(payload).toEqual({
      cartId: 'rich-1',
      tenantId: TENANT,
      organizationId: ORG,
      storeId: 'store-1',
      channel: 'pos',
      customerId: 'customer-1',
      customerUserId: 'customer-user-1',
      hasEmail: true,
      currencyCode: 'USD',
      grandTotalGrossAmount: '42.5000',
      lineCount: 2,
      lastActivityAt: '2026-10-14T11:00:00.000Z',
    })
    expect(JSON.stringify(payload)).not.toContain('buyer@example.com')
  })

  it('counts live lines only, gift lines included, in one query for a page of several carts', async () => {
    const stale = (id: string) => makeCart({ id, lastActivityAt: new Date(NOW.getTime() - 25 * 60 * 60 * 1000) })
    const carts = [stale('page-a'), stale('page-b'), stale('page-c')]
    const lines = [
      makeCartLine({ cartId: 'page-a' }),
      makeCartLine({ cartId: 'page-a', origin: 'promotion' }),
      makeCartLine({ cartId: 'page-a', deletedAt: new Date(NOW.getTime() - 1000) }),
      makeCartLine({ cartId: 'page-b' }),
    ]
    const applications = [
      makeCartPromotionApplication({ cartId: 'page-a', codeId: 'code-a' }),
      makeCartPromotionApplication({ cartId: 'page-c', codeId: 'code-c' }),
    ]
    const em = makeEm(carts, [], lines, applications)
    const codeService = makeCodeService()

    const result = await sweepAbandonedCarts(em as never, { tenantId: TENANT }, NOW, { codeService })

    expect(result).toEqual({ transitioned: 3 })
    const lineCounts = Object.fromEntries(
      emitMock.mock.calls.map(([, payload]) => [(payload as Record<string, unknown>).cartId, (payload as Record<string, unknown>).lineCount]),
    )
    expect(lineCounts).toEqual({ 'page-a': 2, 'page-b': 1, 'page-c': 0 })
    expect(findCallsFor(em, CartLine)).toBe(1)
    expect(findCallsFor(em, CartPromotionApplication)).toBe(1)
    expect(codeService.releaseCode).toHaveBeenCalledTimes(2)
  })

  it('leaves a basket with recent activity alone', async () => {
    const fresh = makeCart({ id: 'fresh-1', lastActivityAt: new Date(NOW.getTime() - 60 * 60 * 1000) })
    const em = makeEm([fresh])

    const result = await sweepAbandonedCarts(em as never, { tenantId: TENANT }, NOW)

    expect(result).toEqual({ transitioned: 0 })
    expect(fresh.status).toBe('active')
    expect(emitMock).not.toHaveBeenCalled()
  })

  it('never abandons a proposal cart by inactivity (kind filter, §7a.1)', async () => {
    const proposal = makeCart({
      id: 'proposal-1',
      kind: 'proposal',
      lastActivityAt: new Date(NOW.getTime() - 48 * 60 * 60 * 1000),
    })
    const em = makeEm([proposal])

    const result = await sweepAbandonedCarts(em as never, { tenantId: TENANT }, NOW)

    expect(result).toEqual({ transitioned: 0 })
    expect(proposal.status).toBe('active')
    expect(emitMock).not.toHaveBeenCalled()
  })

  it('ignores a basket that already left active (idempotent against retries)', async () => {
    const alreadyAbandoned = makeCart({
      id: 'already-1',
      status: 'abandoned',
      lastActivityAt: new Date(NOW.getTime() - 48 * 60 * 60 * 1000),
    })
    const em = makeEm([alreadyAbandoned])

    const result = await sweepAbandonedCarts(em as never, { tenantId: TENANT }, NOW)

    expect(result).toEqual({ transitioned: 0 })
    expect(emitMock).not.toHaveBeenCalled()
  })

  it('honors CART_INACTIVITY_WINDOW_HOURS when set', async () => {
    process.env.CART_INACTIVITY_WINDOW_HOURS = '1'
    const justOverOneHour = makeCart({ id: 'short-window-1', lastActivityAt: new Date(NOW.getTime() - 90 * 60 * 1000) })
    const em = makeEm([justOverOneHour])

    const result = await sweepAbandonedCarts(em as never, { tenantId: TENANT }, NOW)

    expect(result).toEqual({ transitioned: 1 })
    expect(justOverOneHour.status).toBe('abandoned')
  })

  it('does not emit a duplicate event for a cart a racing tick already transitioned before this call\'s nativeUpdate runs', async () => {
    const raceLost = makeCart({ id: 'race-lost', lastActivityAt: new Date(NOW.getTime() - 25 * 60 * 60 * 1000) })
    const raceWon = makeCart({ id: 'race-won', lastActivityAt: new Date(NOW.getTime() - 25 * 60 * 60 * 1000) })
    const em = makeEm([raceLost, raceWon])

    // Simulates a second tick's `nativeUpdate` landing between this call's candidate read
    // and its own `nativeUpdate`: by the time THIS call's `nativeUpdate` runs, `raceLost` no
    // longer matches `status: 'active'`, so this call never transitions it — but a
    // pre-fix implementation still looped over every pre-fetched candidate and would have
    // emitted `cart.cart.abandoned` for it anyway (the bug this test guards against).
    const originalFind = em.find.getMockImplementation()!
    em.find.mockImplementationOnce(async (...args: Parameters<typeof originalFind>) => {
      const result = await originalFind(...args)
      raceLost.status = 'abandoned'
      raceLost.resolvedAt = new Date(NOW.getTime() - 1000)
      return result
    })

    const result = await sweepAbandonedCarts(em as never, { tenantId: TENANT }, NOW)

    expect(result).toEqual({ transitioned: 1 })
    expect(raceWon.status).toBe('abandoned')
    expect(raceWon.resolvedAt).toEqual(NOW)
    expect(emitMock).toHaveBeenCalledTimes(1)
    expect(emitMock).toHaveBeenCalledWith(
      'cart.cart.abandoned',
      expect.objectContaining({ cartId: 'race-won' }),
      { persistent: true, tenantId: TENANT, organizationId: ORG },
    )
  })

  it('gives a racing tick\'s rows neither a code release nor an event', async () => {
    const raceLost = makeCart({ id: 'race-lost-codes', lastActivityAt: new Date(NOW.getTime() - 25 * 60 * 60 * 1000) })
    const raceWon = makeCart({ id: 'race-won-codes', lastActivityAt: new Date(NOW.getTime() - 25 * 60 * 60 * 1000) })
    const applications = [
      makeCartPromotionApplication({ cartId: 'race-lost-codes', codeId: 'code-lost' }),
      makeCartPromotionApplication({ cartId: 'race-won-codes', codeId: 'code-won' }),
    ]
    const em = makeEm([raceLost, raceWon], [], [], applications)
    const originalFind = em.find.getMockImplementation()!
    em.find.mockImplementationOnce(async (...args: Parameters<typeof originalFind>) => {
      const result = await originalFind(...args)
      raceLost.status = 'abandoned'
      raceLost.resolvedAt = new Date(NOW.getTime() - 1000)
      return result
    })
    const codeService = makeCodeService()

    const result = await sweepAbandonedCarts(em as never, { tenantId: TENANT }, NOW, { codeService })

    expect(result).toEqual({ transitioned: 1 })
    expect(codeService.releaseCode).toHaveBeenCalledTimes(1)
    expect(codeService.releaseCode).toHaveBeenCalledWith(em, 'code-won', 'race-won-codes', { tenantId: TENANT, organizationId: ORG })
    expect(emitMock).toHaveBeenCalledTimes(1)
    expect((emitMock.mock.calls[0][1] as Record<string, unknown>).cartId).toBe('race-won-codes')
  })

  it('releases every distinct code reservation on an abandoned basket, exactly once each', async () => {
    const stale = makeCart({ id: 'stale-codes-1', lastActivityAt: new Date(NOW.getTime() - 25 * 60 * 60 * 1000) })
    const applications = [
      makeCartPromotionApplication({ cartId: 'stale-codes-1', codeId: 'code-1' }),
      makeCartPromotionApplication({ cartId: 'stale-codes-1', codeId: 'code-1', promotionId: 'promotion-2' }),
      makeCartPromotionApplication({ cartId: 'stale-codes-1', codeId: 'code-2' }),
      makeCartPromotionApplication({ cartId: 'stale-codes-1', codeId: null, promotionId: 'promotion-automatic' }),
      makeCartPromotionApplication({ cartId: 'other-cart', codeId: 'code-should-not-release' }),
    ]
    const em = makeEm([stale], [], [], applications)
    const codeService = makeCodeService()

    const result = await sweepAbandonedCarts(em as never, { tenantId: TENANT }, NOW, { codeService })

    expect(result).toEqual({ transitioned: 1 })
    expect(codeService.releaseCode).toHaveBeenCalledTimes(2)
    expect(codeService.releaseCode).toHaveBeenCalledWith(em, 'code-1', 'stale-codes-1', { tenantId: TENANT, organizationId: ORG })
    expect(codeService.releaseCode).toHaveBeenCalledWith(em, 'code-2', 'stale-codes-1', { tenantId: TENANT, organizationId: ORG })
  })

  it('never calls releaseCode for a basket with no code reservations', async () => {
    const stale = makeCart({ id: 'stale-no-codes-1', lastActivityAt: new Date(NOW.getTime() - 25 * 60 * 60 * 1000) })
    const em = makeEm([stale])
    const codeService = makeCodeService()

    const result = await sweepAbandonedCarts(em as never, { tenantId: TENANT }, NOW, { codeService })

    expect(result).toEqual({ transitioned: 1 })
    expect(codeService.releaseCode).not.toHaveBeenCalled()
  })

  it('releases the codes before it emits cart.cart.abandoned', async () => {
    const stale = makeCart({ id: 'stale-order-1', lastActivityAt: new Date(NOW.getTime() - 25 * 60 * 60 * 1000) })
    const em = makeEm([stale], [], [], [makeCartPromotionApplication({ cartId: 'stale-order-1', codeId: 'code-1' })])
    const codeService = makeCodeService()

    await sweepAbandonedCarts(em as never, { tenantId: TENANT }, NOW, { codeService })

    expect(codeService.releaseCode.mock.invocationCallOrder[0]).toBeLessThan(emitMock.mock.invocationCallOrder[0])
  })

  it('does not let a failed code release block the event emission or the sweep tick', async () => {
    const failing = makeCart({ id: 'stale-release-fails-1', lastActivityAt: new Date(NOW.getTime() - 25 * 60 * 60 * 1000) })
    const next = makeCart({ id: 'stale-release-fails-2', lastActivityAt: new Date(NOW.getTime() - 25 * 60 * 60 * 1000) })
    const applications = [
      makeCartPromotionApplication({ cartId: 'stale-release-fails-1', codeId: 'code-1' }),
      makeCartPromotionApplication({ cartId: 'stale-release-fails-1', codeId: 'code-2' }),
      makeCartPromotionApplication({ cartId: 'stale-release-fails-2', codeId: 'code-3' }),
    ]
    const em = makeEm([failing, next], [], [], applications)
    const codeService = makeCodeService()
    const releaseError = new Error('promotions unavailable')
    codeService.releaseCode.mockRejectedValueOnce(releaseError)
    const telemetry = withTelemetryReporter()

    try {
      const result = await sweepAbandonedCarts(em as never, { tenantId: TENANT }, NOW, { codeService })

      expect(result).toEqual({ transitioned: 2 })
      expect(failing.status).toBe('abandoned')
      expect(next.status).toBe('abandoned')
      expect(codeService.releaseCode).toHaveBeenCalledTimes(3)
      expect(emitMock).toHaveBeenCalledTimes(2)
      expect(telemetry.reportError).toHaveBeenCalledTimes(1)
      expect(telemetry.reportError).toHaveBeenCalledWith(releaseError, { module: 'cart', code: 'cart.code_reservation_release_failed' })
    } finally {
      telemetry.unregister()
    }
  })

  it('reports a failed code read and still emits for the page', async () => {
    const stale = makeCart({ id: 'stale-read-fails-1', lastActivityAt: new Date(NOW.getTime() - 25 * 60 * 60 * 1000) })
    const em = makeEm([stale])
    const readError = new Error('application read failed')
    const originalFind = em.find.getMockImplementation()!
    em.find.mockImplementation(async (...args: Parameters<typeof originalFind>) => {
      if (args[0] === CartPromotionApplication) throw readError
      return originalFind(...args)
    })
    const codeService = makeCodeService()
    const telemetry = withTelemetryReporter()

    try {
      const result = await sweepAbandonedCarts(em as never, { tenantId: TENANT }, NOW, { codeService })

      expect(result).toEqual({ transitioned: 1 })
      expect(codeService.releaseCode).not.toHaveBeenCalled()
      expect(emitMock).toHaveBeenCalledTimes(1)
      expect(telemetry.reportError).toHaveBeenCalledWith(readError, { module: 'cart', code: 'cart.code_reservation_release_failed' })
    } finally {
      telemetry.unregister()
    }
  })

  it('reports a failed line count and still releases and emits with lineCount null', async () => {
    const stale = makeCart({ id: 'stale-count-fails-1', lastActivityAt: new Date(NOW.getTime() - 25 * 60 * 60 * 1000) })
    const em = makeEm([stale], [], [makeCartLine({ cartId: 'stale-count-fails-1' })], [
      makeCartPromotionApplication({ cartId: 'stale-count-fails-1', codeId: 'code-1' }),
    ])
    const countError = new Error('line read timed out')
    const originalFind = em.find.getMockImplementation()!
    em.find.mockImplementation(async (...args: Parameters<typeof originalFind>) => {
      if (args[0] === CartLine) throw countError
      return originalFind(...args)
    })
    const codeService = makeCodeService()
    const telemetry = withTelemetryReporter()

    try {
      const result = await sweepAbandonedCarts(em as never, { tenantId: TENANT }, NOW, { codeService })

      expect(result).toEqual({ transitioned: 1 })
      expect(codeService.releaseCode).toHaveBeenCalledTimes(1)
      expect(emitMock).toHaveBeenCalledTimes(1)
      expect((emitMock.mock.calls[0][1] as Record<string, unknown>).lineCount).toBeNull()
      expect(telemetry.reportError).toHaveBeenCalledWith(countError, { module: 'cart', code: 'cart.abandoned_line_count_failed' })
    } finally {
      telemetry.unregister()
    }
  })

  it('reads no code ids and releases nothing without options.codeService', async () => {
    const stale = makeCart({ id: 'stale-no-service-1', lastActivityAt: new Date(NOW.getTime() - 25 * 60 * 60 * 1000) })
    const em = makeEm([stale], [], [], [makeCartPromotionApplication({ cartId: 'stale-no-service-1', codeId: 'code-1' })])

    const result = await sweepAbandonedCarts(em as never, { tenantId: TENANT }, NOW)

    expect(result).toEqual({ transitioned: 1 })
    expect(findCallsFor(em, CartPromotionApplication)).toBe(0)
    expect(emitMock).toHaveBeenCalledTimes(1)
  })
})

describe('sweepExpiredCarts', () => {
  it.each(['active', 'abandoned', 'locked'] as const)(
    'transitions a %s basket past its TTL to expired and emits cart.cart.expired',
    async (status) => {
      const expired = makeCart({ id: `expired-${status}`, status, expiresAt: new Date(NOW.getTime() - 1000) })
      const em = makeEm([expired])

      const result = await sweepExpiredCarts(em as never, { tenantId: TENANT }, NOW)

      expect(result).toEqual({ transitioned: 1 })
      expect(expired.status).toBe('expired')
      expect(expired.resolvedAt).toEqual(NOW)
      expect(emitMock).toHaveBeenCalledWith(
        'cart.cart.expired',
        { cartId: `expired-${status}` },
        { persistent: true, tenantId: TENANT, organizationId: ORG },
      )
    },
  )

  it('leaves a basket that has not reached its TTL alone', async () => {
    const notYet = makeCart({ id: 'not-yet-1', expiresAt: new Date(NOW.getTime() + 1000) })
    const em = makeEm([notYet])

    const result = await sweepExpiredCarts(em as never, { tenantId: TENANT }, NOW)

    expect(result).toEqual({ transitioned: 0 })
    expect(notYet.status).toBe('active')
  })

  it('ignores carts already converted or merged even past their TTL (not in the status set)', async () => {
    const converted = makeCart({ id: 'converted-1', status: 'converted', expiresAt: new Date(NOW.getTime() - 1000) })
    const merged = makeCart({ id: 'merged-1', status: 'merged', expiresAt: new Date(NOW.getTime() - 1000) })
    const em = makeEm([converted, merged])

    const result = await sweepExpiredCarts(em as never, { tenantId: TENANT }, NOW)

    expect(result).toEqual({ transitioned: 0 })
    expect(converted.status).toBe('converted')
    expect(merged.status).toBe('merged')
  })

  it('never expires a proposal cart through this sweep (kind filter)', async () => {
    const proposal = makeCart({ id: 'proposal-exp-1', kind: 'proposal', expiresAt: new Date(NOW.getTime() - 1000) })
    const em = makeEm([proposal])

    const result = await sweepExpiredCarts(em as never, { tenantId: TENANT }, NOW)

    expect(result).toEqual({ transitioned: 0 })
    expect(proposal.status).toBe('active')
  })

  it('releases every distinct code reservation on an expired basket, before cart.cart.expired', async () => {
    const expired = makeCart({ id: 'expired-codes-1', status: 'abandoned', expiresAt: new Date(NOW.getTime() - 1000) })
    const applications = [
      makeCartPromotionApplication({ cartId: 'expired-codes-1', codeId: 'code-1' }),
      makeCartPromotionApplication({ cartId: 'expired-codes-1', codeId: 'code-1', promotionId: 'promotion-2' }),
      makeCartPromotionApplication({ cartId: 'other-cart', codeId: 'code-should-not-release' }),
    ]
    const em = makeEm([expired], [], [], applications)
    const codeService = makeCodeService()

    const result = await sweepExpiredCarts(em as never, { tenantId: TENANT }, NOW, { codeService })

    expect(result).toEqual({ transitioned: 1 })
    expect(codeService.releaseCode).toHaveBeenCalledTimes(1)
    expect(codeService.releaseCode).toHaveBeenCalledWith(em, 'code-1', 'expired-codes-1', { tenantId: TENANT, organizationId: ORG })
    expect(codeService.releaseCode.mock.invocationCallOrder[0]).toBeLessThan(emitMock.mock.invocationCallOrder[0])
    expect(emitMock).toHaveBeenCalledWith('cart.cart.expired', { cartId: 'expired-codes-1' }, { persistent: true, tenantId: TENANT, organizationId: ORG })
  })

  it('reads the code ids of a whole page in one query', async () => {
    const carts = ['exp-page-a', 'exp-page-b', 'exp-page-c'].map((id) => makeCart({ id, expiresAt: new Date(NOW.getTime() - 1000) }))
    const applications = carts.map((cart, index) => makeCartPromotionApplication({ cartId: cart.id, codeId: `code-${index}` }))
    const em = makeEm(carts, [], [], applications)
    const codeService = makeCodeService()

    const result = await sweepExpiredCarts(em as never, { tenantId: TENANT }, NOW, { codeService })

    expect(result).toEqual({ transitioned: 3 })
    expect(findCallsFor(em, CartPromotionApplication)).toBe(1)
    expect(codeService.releaseCode).toHaveBeenCalledTimes(3)
  })

  it('never calls releaseCode for an expiring basket with no code reservations', async () => {
    const expired = makeCart({ id: 'expired-no-codes-1', expiresAt: new Date(NOW.getTime() - 1000) })
    const em = makeEm([expired])
    const codeService = makeCodeService()

    const result = await sweepExpiredCarts(em as never, { tenantId: TENANT }, NOW, { codeService })

    expect(result).toEqual({ transitioned: 1 })
    expect(codeService.releaseCode).not.toHaveBeenCalled()
  })

  it('never transitions or releases codes for a basket under a different tenant', async () => {
    const otherTenantCart = makeCart({
      id: 'other-tenant-1',
      tenantId: 'tenant-other',
      organizationId: 'org-other',
      expiresAt: new Date(NOW.getTime() - 1000),
    })
    const em = makeEm([otherTenantCart], [], [], [
      makeCartPromotionApplication({ cartId: 'other-tenant-1', tenantId: 'tenant-other', organizationId: 'org-other', codeId: 'code-other' }),
    ])
    const codeService = makeCodeService()

    const result = await sweepExpiredCarts(em as never, { tenantId: TENANT }, NOW, { codeService })

    expect(result).toEqual({ transitioned: 0 })
    expect(otherTenantCart.status).toBe('active')
    expect(codeService.releaseCode).not.toHaveBeenCalled()
    expect(emitMock).not.toHaveBeenCalled()
  })
})

describe('releaseCartCodeReservations', () => {
  it('releases with each cart\'s own organization and only that cart\'s codes', async () => {
    const cartInOrgA = makeCart({ id: 'org-a-cart', organizationId: 'org-a' })
    const cartInOrgB = makeCart({ id: 'org-b-cart', organizationId: 'org-b' })
    const em = makeEm([cartInOrgA, cartInOrgB], [], [], [
      makeCartPromotionApplication({ cartId: 'org-a-cart', organizationId: 'org-a', codeId: 'code-a' }),
      makeCartPromotionApplication({ cartId: 'org-b-cart', organizationId: 'org-b', codeId: 'code-b' }),
    ])
    const codeService = makeCodeService()

    await releaseCartCodeReservations(em as never, codeService, cartInOrgA, 'test')
    await releaseCartCodeReservations(em as never, codeService, cartInOrgB, 'test')

    expect(codeService.releaseCode.mock.calls).toEqual([
      [em, 'code-a', 'org-a-cart', { tenantId: TENANT, organizationId: 'org-a' }],
      [em, 'code-b', 'org-b-cart', { tenantId: TENANT, organizationId: 'org-b' }],
    ])
    expect(em.find).toHaveBeenCalledWith(
      CartPromotionApplication,
      expect.objectContaining({ cartId: { $in: ['org-a-cart'] }, tenantId: TENANT, organizationId: 'org-a' }),
      expect.anything(),
    )
  })

  it('never throws: a failed release is reported and the next code still released', async () => {
    const cart = makeCart({ id: 'single-cart' })
    const em = makeEm([cart], [], [], [
      makeCartPromotionApplication({ cartId: 'single-cart', codeId: 'code-1' }),
      makeCartPromotionApplication({ cartId: 'single-cart', codeId: 'code-2' }),
    ])
    const codeService = makeCodeService()
    const releaseError = new Error('release failed')
    codeService.releaseCode.mockRejectedValueOnce(releaseError)
    const telemetry = withTelemetryReporter()

    try {
      await expect(releaseCartCodeReservations(em as never, codeService, cart, 'cart.merge')).resolves.toBeUndefined()
      expect(codeService.releaseCode).toHaveBeenCalledTimes(2)
      expect(telemetry.reportError).toHaveBeenCalledWith(releaseError, { module: 'cart', code: 'cart.code_reservation_release_failed' })
    } finally {
      telemetry.unregister()
    }
  })
})

describe('releaseStaleCartLocks (TC-CART-LOCK-09, TC-CART-LOCK-12, D-R5-CA11)', () => {
  beforeEach(() => {
    mockLineMutationLock.busyCartIds.clear()
    mockLineMutationLock.calls = []
    mockLineMutationLock.beforePhases = null
  })

  it('releases a lapsed lock under the cart lock, clears every lock column and emits one cart.lock.timed_out', async () => {
    const locked = makeCart({
      id: 'locked-1',
      status: 'locked',
      lockedAt: new Date(NOW.getTime() - 40 * 60 * 1000),
      lockExpiresAt: new Date(NOW.getTime() - 10 * 60 * 1000),
      checkoutSessionId: 'session-abc',
      lockPurpose: 'quote',
    })
    const em = makeEm([locked])

    const result = await releaseStaleCartLocks(em as never, { tenantId: TENANT }, NOW)

    expect(result).toEqual({ transitioned: 1 })
    expect(locked).toMatchObject({ status: 'active', lockedAt: null, lockExpiresAt: null, checkoutSessionId: null, lockPurpose: null })
    expect(mockLineMutationLock.calls).toEqual([{ cartIds: 'locked-1', label: 'cart.release-stale-locks', waitDeadlineMs: 0 }])
    expect(em.nativeUpdate).toHaveBeenCalledWith(
      Cart,
      expect.objectContaining({ id: 'locked-1', status: 'locked', checkoutSessionId: 'session-abc', lockExpiresAt: { $lt: NOW } }),
      expect.objectContaining({ status: 'active', lockPurpose: null }),
    )
    expect(emitMock).toHaveBeenCalledTimes(1)
    expect(emitMock).toHaveBeenCalledWith(
      'cart.lock.timed_out',
      { cartId: 'locked-1', tenantId: TENANT, organizationId: ORG, checkoutSessionId: 'session-abc' },
      { persistent: true, tenantId: TENANT, organizationId: ORG },
    )
  })

  it('matches the stored attempt and clears checkout_attempt with the other lock columns (D-R5-CA14)', async () => {
    const locked = makeCart({
      id: 'locked-attempt',
      status: 'locked',
      lockedAt: new Date(NOW.getTime() - 40 * 60 * 1000),
      lockExpiresAt: new Date(NOW.getTime() - 10 * 60 * 1000),
      checkoutSessionId: 'session-abc',
      checkoutAttempt: 3,
      lockPurpose: 'order',
    })
    const em = makeEm([locked])

    const result = await releaseStaleCartLocks(em as never, { tenantId: TENANT }, NOW)

    expect(result).toEqual({ transitioned: 1 })
    expect(locked).toMatchObject({ status: 'active', checkoutSessionId: null, checkoutAttempt: null })
    expect(em.nativeUpdate).toHaveBeenCalledWith(
      Cart,
      expect.objectContaining({ checkoutSessionId: 'session-abc', checkoutAttempt: 3 }),
      expect.objectContaining({ checkoutSessionId: null, checkoutAttempt: null }),
    )
  })

  it('leaves a lock alone before its timeout', async () => {
    const stillLocked = makeCart({
      id: 'still-locked-1',
      status: 'locked',
      lockExpiresAt: new Date(NOW.getTime() + 10 * 60 * 1000),
    })
    const em = makeEm([stillLocked])

    const result = await releaseStaleCartLocks(em as never, { tenantId: TENANT }, NOW)

    expect(result).toEqual({ transitioned: 0 })
    expect(stillLocked.status).toBe('locked')
    expect(emitMock).not.toHaveBeenCalled()
  })

  it('skips a cart whose expiry an extend moved forward before the sweep took the cart lock', async () => {
    const renewedExpiry = new Date(NOW.getTime() + 15 * 60 * 1000)
    const extended = makeCart({
      id: 'extended-1',
      status: 'locked',
      lockExpiresAt: new Date(NOW.getTime() - 1000),
      checkoutSessionId: 'session-abc',
    })
    mockLineMutationLock.beforePhases = () => {
      extended.lockExpiresAt = renewedExpiry
    }
    const em = makeEm([extended])

    const result = await releaseStaleCartLocks(em as never, { tenantId: TENANT }, NOW)

    expect(result).toEqual({ transitioned: 0 })
    expect(extended).toMatchObject({ status: 'locked', checkoutSessionId: 'session-abc', lockExpiresAt: renewedExpiry })
    expect(em.nativeUpdate).not.toHaveBeenCalled()
    expect(emitMock).not.toHaveBeenCalled()
  })

  it('skips a cart whose lock is busy without waiting and still releases the others', async () => {
    const busy = makeCart({ id: 'a-busy', status: 'locked', lockExpiresAt: new Date(NOW.getTime() - 1000), checkoutSessionId: 'session-a' })
    const free = makeCart({ id: 'b-free', status: 'locked', lockExpiresAt: new Date(NOW.getTime() - 1000), checkoutSessionId: 'session-b' })
    mockLineMutationLock.busyCartIds.add('a-busy')
    const em = makeEm([busy, free])

    const result = await releaseStaleCartLocks(em as never, { tenantId: TENANT }, NOW)

    expect(result).toEqual({ transitioned: 1 })
    expect(busy.status).toBe('locked')
    expect(free.status).toBe('active')
    expect(emitMock).toHaveBeenCalledTimes(1)
    expect(emitMock).toHaveBeenCalledWith('cart.lock.timed_out', expect.objectContaining({ cartId: 'b-free' }), expect.anything())
  })

  it('emits nothing when the compare-and-set finds the row already released', async () => {
    const lapsed = makeCart({ id: 'released-1', status: 'locked', lockExpiresAt: new Date(NOW.getTime() - 1000), checkoutSessionId: 'session-a' })
    const em = makeEm([lapsed])
    em.nativeUpdate.mockResolvedValueOnce(0)

    const result = await releaseStaleCartLocks(em as never, { tenantId: TENANT }, NOW)

    expect(result).toEqual({ transitioned: 0 })
    expect(emitMock).not.toHaveBeenCalled()
  })

  it('walks the backlog by id so a skipped busy cart never stops the next page', async () => {
    const carts = Array.from({ length: 501 }, (_unused, index) =>
      makeCart({
        id: `cart-${String(index).padStart(4, '0')}`,
        status: 'locked',
        lockExpiresAt: new Date(NOW.getTime() - 1000),
        checkoutSessionId: `session-${index}`,
      }),
    )
    mockLineMutationLock.busyCartIds.add('cart-0000')
    const em = makeEm(carts)

    const result = await releaseStaleCartLocks(em as never, { tenantId: TENANT }, NOW)

    expect(result).toEqual({ transitioned: 500 })
    expect(carts[0].status).toBe('locked')
    expect(carts[500].status).toBe('active')
    expect(em.find).toHaveBeenLastCalledWith(Cart, expect.objectContaining({ id: { $gt: 'cart-0499' } }), expect.anything())
  })

  it('logs a cart that fails and still releases the next one', async () => {
    const broken = makeCart({ id: 'a-broken', status: 'locked', lockExpiresAt: new Date(NOW.getTime() - 1000), checkoutSessionId: 'session-a' })
    const healthy = makeCart({ id: 'b-healthy', status: 'locked', lockExpiresAt: new Date(NOW.getTime() - 1000), checkoutSessionId: 'session-b' })
    const em = makeEm([broken, healthy])
    em.nativeUpdate.mockRejectedValueOnce(new Error('connection reset'))

    const result = await releaseStaleCartLocks(em as never, { tenantId: TENANT }, NOW)

    expect(result).toEqual({ transitioned: 1 })
    expect(broken.status).toBe('locked')
    expect(healthy.status).toBe('active')
    expect(emitMock).toHaveBeenCalledTimes(1)
  })

  it('still releases the next cart when error reporting throws', async () => {
    const broken = makeCart({ id: 'a-broken', status: 'locked', lockExpiresAt: new Date(NOW.getTime() - 1000), checkoutSessionId: 'session-a' })
    const healthy = makeCart({ id: 'b-healthy', status: 'locked', lockExpiresAt: new Date(NOW.getTime() - 1000), checkoutSessionId: 'session-b' })
    const em = makeEm([broken, healthy])
    const releaseError = new Error('[internal] Cart lock write failed')
    em.nativeUpdate.mockRejectedValueOnce(releaseError)
    const reportError = jest.fn(() => { throw new Error('[internal] Telemetry sink failed') })
    const unregister = registerTelemetryRuntime({
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_carrier, _name, operation) => operation(),
      recordHttpDuration: () => undefined,
      reportError,
      shutdown: async () => undefined,
    })

    try {
      await expect(releaseStaleCartLocks(em as never, { tenantId: TENANT }, NOW)).resolves.toEqual({ transitioned: 1 })
      expect(reportError).toHaveBeenCalledWith(releaseError, { module: 'cart', code: 'cart.release_stale_lock_failed' })
      expect(broken.status).toBe('locked')
      expect(healthy.status).toBe('active')
      expect(emitMock).toHaveBeenCalledTimes(1)
      expect(emitMock).toHaveBeenCalledWith('cart.lock.timed_out', expect.objectContaining({ cartId: 'b-healthy' }), expect.anything())
    } finally {
      unregister()
    }
  })

  it('fails the tick when every stale cart failed', async () => {
    const broken = makeCart({ id: 'only-broken', status: 'locked', lockExpiresAt: new Date(NOW.getTime() - 1000), checkoutSessionId: 'session-a' })
    const em = makeEm([broken])
    em.nativeUpdate.mockRejectedValueOnce(new Error('connection reset'))

    await expect(releaseStaleCartLocks(em as never, { tenantId: TENANT }, NOW)).rejects.toThrow('[internal] cart:release-stale-locks failed')
  })

  it('releases a stale lock on a proposal-kind row too — no kind filter, per spec (a proposal never actually gets locked, so this never matters in practice)', async () => {
    const lockedProposal = makeCart({
      id: 'locked-proposal-1',
      kind: 'proposal',
      status: 'locked',
      lockExpiresAt: new Date(NOW.getTime() - 1000),
    })
    const em = makeEm([lockedProposal])

    const result = await releaseStaleCartLocks(em as never, { tenantId: TENANT }, NOW)

    expect(result).toEqual({ transitioned: 1 })
    expect(lockedProposal.status).toBe('active')
  })
})

describe('purgeExpiredCarts', () => {
  const RESOLVED_91_DAYS_AGO = new Date(NOW.getTime() - 91 * 24 * 60 * 60 * 1000)
  const RESOLVED_10_DAYS_AGO = new Date(NOW.getTime() - 10 * 24 * 60 * 60 * 1000)

  it('hard-deletes a basket resolved more than 90 days ago and emits cart.cart.purged', async () => {
    const old = makeCart({ id: 'old-1', status: 'expired', resolvedAt: RESOLVED_91_DAYS_AGO })
    const em = makeEm([old])

    const result = await purgeExpiredCarts(em as never, { tenantId: TENANT }, NOW)

    expect(result).toEqual({ transitioned: 1 })
    expect((em.find as jest.Mock).mock.calls.length).toBeGreaterThan(0)
    expect(emitMock).toHaveBeenCalledWith(
      'cart.cart.purged',
      { cartId: 'old-1', tenantId: TENANT, organizationId: ORG, kind: 'basket', proposedToCartId: null },
      { persistent: true, tenantId: TENANT, organizationId: ORG },
    )
  })

  it('leaves a basket resolved within the retention window alone', async () => {
    const recent = makeCart({ id: 'recent-1', status: 'expired', resolvedAt: RESOLVED_10_DAYS_AGO })
    const em = makeEm([recent])

    const result = await purgeExpiredCarts(em as never, { tenantId: TENANT }, NOW)

    expect(result).toEqual({ transitioned: 0 })
    expect(emitMock).not.toHaveBeenCalled()
  })

  it('leaves an unresolved basket alone (resolvedAt IS NULL never matches)', async () => {
    const unresolved = makeCart({ id: 'unresolved-1', status: 'active', resolvedAt: null })
    const em = makeEm([unresolved])

    const result = await purgeExpiredCarts(em as never, { tenantId: TENANT }, NOW)

    expect(result).toEqual({ transitioned: 0 })
  })

  it('excludes a cart CartMergeLog still references as source/target/proposal, even though otherwise eligible', async () => {
    const stillSource = makeCart({ id: 'referenced-source', status: 'merged', resolvedAt: RESOLVED_91_DAYS_AGO })
    const stillTarget = makeCart({ id: 'referenced-target', status: 'expired', resolvedAt: RESOLVED_91_DAYS_AGO })
    const stillProposal = makeCart({ id: 'referenced-proposal', status: 'merged', resolvedAt: RESOLVED_91_DAYS_AGO })
    const unreferenced = makeCart({ id: 'free-to-purge', status: 'expired', resolvedAt: RESOLVED_91_DAYS_AGO })
    const mergeLogs = [
      makeMergeLog({ sourceCartId: 'referenced-source', targetCartId: 'some-other-cart' }),
      makeMergeLog({ sourceCartId: 'some-other-cart', targetCartId: 'referenced-target' }),
      makeMergeLog({ sourceCartId: 'some-other-cart', targetCartId: 'another-cart', proposalCartId: 'referenced-proposal' }),
    ]
    const em = makeEm([stillSource, stillTarget, stillProposal, unreferenced], mergeLogs)

    const result = await purgeExpiredCarts(em as never, { tenantId: TENANT }, NOW)

    expect(result).toEqual({ transitioned: 1 })
    expect(emitMock).toHaveBeenCalledTimes(1)
    expect(emitMock).toHaveBeenCalledWith(
      'cart.cart.purged',
      { cartId: 'free-to-purge', tenantId: TENANT, organizationId: ORG, kind: 'basket', proposedToCartId: null },
      { persistent: true, tenantId: TENANT, organizationId: ORG },
    )
  })

  it('purges a rejected and an expired proposal 90 days after resolvedAt, with the scoped payload (SWP-04)', async () => {
    const rejected = makeCart({ id: 'proposal-rejected', kind: 'proposal', status: 'abandoned', proposedToCartId: 'live-basket', resolvedAt: RESOLVED_91_DAYS_AGO })
    const expired = makeCart({ id: 'proposal-expired', kind: 'proposal', status: 'expired', proposedToCartId: 'live-basket', resolvedAt: RESOLVED_91_DAYS_AGO })
    const basket = makeCart({ id: 'live-basket' })
    const em = makeEm([rejected, expired, basket])

    const result = await purgeExpiredCarts(em as never, { tenantId: TENANT }, NOW)

    expect(result).toEqual({ transitioned: 2 })
    for (const cartId of ['proposal-rejected', 'proposal-expired']) {
      expect(emitMock).toHaveBeenCalledWith(
        'cart.cart.purged',
        { cartId, tenantId: TENANT, organizationId: ORG, kind: 'proposal', proposedToCartId: 'live-basket' },
        { persistent: true, tenantId: TENANT, organizationId: ORG },
      )
    }
  })

  it('keeps an accepted proposal that CartMergeLog still references', async () => {
    const accepted = makeCart({ id: 'proposal-accepted', kind: 'proposal', status: 'merged', proposedToCartId: 'live-basket', resolvedAt: RESOLVED_91_DAYS_AGO })
    const em = makeEm([accepted, makeCart({ id: 'live-basket' })], [makeMergeLog({ sourceCartId: 'proposal-accepted', targetCartId: 'live-basket', proposalCartId: 'proposal-accepted' })])

    const result = await purgeExpiredCarts(em as never, { tenantId: TENANT }, NOW)

    expect(result).toEqual({ transitioned: 0 })
    expect(em.nativeDelete).not.toHaveBeenCalled()
  })

  it('skips a basket a remaining proposal still references (restrict FK), then purges it once the proposal is gone', async () => {
    const basket = makeCart({ id: 'old-basket', status: 'expired', resolvedAt: new Date(RESOLVED_91_DAYS_AGO.getTime() - 1000) })
    const liveProposal = makeCart({ id: 'proposal-still-live', kind: 'proposal', status: 'expired', proposedToCartId: 'old-basket', resolvedAt: RESOLVED_10_DAYS_AGO })
    const em = makeEm([basket, liveProposal])

    const first = await purgeExpiredCarts(em as never, { tenantId: TENANT }, NOW)

    expect(first).toEqual({ transitioned: 0 })
    expect(em.nativeDelete).not.toHaveBeenCalled()

    await em.nativeDelete(Cart, { id: 'proposal-still-live' })
    em.nativeDelete.mockClear()
    const second = await purgeExpiredCarts(em as never, { tenantId: TENANT }, NOW)

    expect(second).toEqual({ transitioned: 1 })
    expect(emitMock).toHaveBeenCalledWith(
      'cart.cart.purged',
      { cartId: 'old-basket', tenantId: TENANT, organizationId: ORG, kind: 'basket', proposedToCartId: null },
      { persistent: true, tenantId: TENANT, organizationId: ORG },
    )
  })

  it('reads the proposal references of a whole page in one query', async () => {
    const carts = ['purge-page-a', 'purge-page-b', 'purge-page-c'].map((id) => makeCart({ id, status: 'expired', resolvedAt: RESOLVED_91_DAYS_AGO }))
    const em = makeEm(carts)

    await purgeExpiredCarts(em as never, { tenantId: TENANT }, NOW)

    const proposalReferenceReads = (em.find as jest.Mock).mock.calls.filter(
      ([entity, where]) => entity === Cart && where && typeof where === 'object' && 'proposedToCartId' in where,
    )
    expect(proposalReferenceReads).toHaveLength(1)
  })
})

describe('sweepExpiredProposals', () => {
  const PAST = new Date(NOW.getTime() - 1000)

  function makeProposal(overrides: Partial<Cart> = {}): Cart {
    return makeCart({ kind: 'proposal', proposedToCartId: 'target-basket', expiresAt: PAST, ...overrides })
  }

  it('expires an active proposal past its TTL and emits the full §11 payload, persistent and scoped (SWP-03)', async () => {
    const proposal = makeProposal({ id: 'proposal-1' })
    const lines = [
      makeCartLine({ cartId: 'proposal-1', lineNumber: 2, addedByActorType: 'rep', addedByActorId: 'second-author' }),
      makeCartLine({ cartId: 'proposal-1', lineNumber: 1, addedByActorType: 'rep', addedByActorId: 'first-author' }),
      makeCartLine({ cartId: 'proposal-1', lineNumber: 3, origin: 'promotion', addedByActorType: 'system', addedByActorId: null }),
      makeCartLine({ cartId: 'proposal-1', lineNumber: 0, deletedAt: NOW, addedByActorId: 'deleted-author' }),
    ]
    const em = makeEm([proposal], [], lines)

    const result = await sweepExpiredProposals(em as never, { tenantId: TENANT }, NOW)

    expect(result).toEqual({ transitioned: 1 })
    expect(proposal).toMatchObject({ status: 'expired', resolvedAt: NOW, updatedAt: NOW })
    expect(emitMock).toHaveBeenCalledWith(
      'cart.proposal.expired',
      {
        proposalCartId: 'proposal-1',
        targetCartId: 'target-basket',
        tenantId: TENANT,
        organizationId: ORG,
        authoredByActorType: 'rep',
        authoredByActorId: 'first-author',
        lineCount: 2,
      },
      { persistent: true, tenantId: TENANT, organizationId: ORG },
    )
  })

  it('leaves proposals before their TTL, already resolved proposals and baskets alone', async () => {
    const notYet = makeProposal({ id: 'not-yet', expiresAt: new Date(NOW.getTime() + 1000) })
    const rejected = makeProposal({ id: 'rejected', status: 'abandoned' })
    const merged = makeProposal({ id: 'merged', status: 'merged' })
    const basket = makeCart({ id: 'basket', expiresAt: PAST })
    const em = makeEm([notYet, rejected, merged, basket])

    const result = await sweepExpiredProposals(em as never, { tenantId: TENANT }, NOW)

    expect(result).toEqual({ transitioned: 0 })
    expect([notYet.status, rejected.status, merged.status, basket.status]).toEqual(['active', 'abandoned', 'merged', 'active'])
    expect(emitMock).not.toHaveBeenCalled()
  })

  it('emits only for the proposals this call transitioned (race guard)', async () => {
    const won = makeProposal({ id: 'won' })
    const lost = makeProposal({ id: 'lost' })
    const em = makeEm([won, lost])
    const nativeUpdate = em.nativeUpdate.getMockImplementation()!
    em.nativeUpdate.mockImplementationOnce(async (entity: unknown, where: Record<string, unknown>, data: Record<string, unknown>) => {
      Object.assign(lost, { status: 'merged', resolvedAt: new Date(NOW.getTime() - 5) })
      return nativeUpdate(entity, where, data)
    })

    const result = await sweepExpiredProposals(em as never, { tenantId: TENANT }, NOW)

    expect(result).toEqual({ transitioned: 1 })
    expect(emitMock).toHaveBeenCalledTimes(1)
    expect(emitMock.mock.calls[0][1]).toMatchObject({ proposalCartId: 'won' })
  })

  it('releases the code reservations of each expired proposal before its event, and reads lines and codes once per page', async () => {
    const proposals = ['page-a', 'page-b'].map((id) => makeProposal({ id }))
    const applications = [
      makeCartPromotionApplication({ cartId: 'page-a', codeId: 'code-a' }),
      makeCartPromotionApplication({ cartId: 'page-b', codeId: 'code-b' }),
    ]
    const em = makeEm(proposals, [], [], applications)
    const codeService = makeCodeService()

    await sweepExpiredProposals(em as never, { tenantId: TENANT }, NOW, { codeService })

    expect(codeService.releaseCode).toHaveBeenCalledWith(em, 'code-a', 'page-a', { tenantId: TENANT, organizationId: ORG })
    expect(codeService.releaseCode).toHaveBeenCalledWith(em, 'code-b', 'page-b', { tenantId: TENANT, organizationId: ORG })
    expect(codeService.releaseCode.mock.invocationCallOrder[0]).toBeLessThan(emitMock.mock.invocationCallOrder[0])
    expect(findCallsFor(em, CartLine)).toBe(1)
    expect(findCallsFor(em, CartPromotionApplication)).toBe(1)
  })

  it('releases nothing without a code service', async () => {
    const proposal = makeProposal({ id: 'no-service' })
    const em = makeEm([proposal], [], [], [makeCartPromotionApplication({ cartId: 'no-service', codeId: 'code-1' })])

    const result = await sweepExpiredProposals(em as never, { tenantId: TENANT }, NOW)

    expect(result).toEqual({ transitioned: 1 })
    expect(findCallsFor(em, CartPromotionApplication)).toBe(0)
  })

  it('reports a failed line read and still emits with null author fields and lineCount', async () => {
    const telemetry = withTelemetryReporter()
    try {
      const proposal = makeProposal({ id: 'line-read-fails' })
      const em = makeEm([proposal])
      const find = em.find.getMockImplementation()!
      em.find.mockImplementation(async (entity: unknown, where: Record<string, unknown>, options?: Record<string, unknown>) => {
        if (entity === CartLine) throw new Error('line read failed')
        return find(entity, where, options as never)
      })

      const result = await sweepExpiredProposals(em as never, { tenantId: TENANT }, NOW)

      expect(result).toEqual({ transitioned: 1 })
      expect(telemetry.reportError).toHaveBeenCalledWith(expect.any(Error), { module: 'cart', code: 'cart.proposal_author_read_failed' })
      expect(emitMock).toHaveBeenCalledWith(
        'cart.proposal.expired',
        expect.objectContaining({ proposalCartId: 'line-read-fails', authoredByActorType: null, authoredByActorId: null, lineCount: null }),
        expect.any(Object),
      )
    } finally {
      telemetry.unregister()
    }
  })

  it('reports lineCount 0 and null author fields for a proposal with no live customer line', async () => {
    const proposal = makeProposal({ id: 'empty' })
    const em = makeEm([proposal])

    await sweepExpiredProposals(em as never, { tenantId: TENANT }, NOW)

    expect(emitMock.mock.calls[0][1]).toMatchObject({ authoredByActorType: null, authoredByActorId: null, lineCount: 0 })
  })
})

describe('approval in the sweeps (§9a.4, §9a.5, K5, I10)', () => {
  const HOUR_MS = 60 * 60 * 1000
  const DAY = 24 * HOUR_MS
  const INACTIVE = new Date(NOW.getTime() - 25 * HOUR_MS)

  function approvalServiceStub() {
    return { withdrawApproval: jest.fn(async () => ({})) }
  }

  it('computes the stale cutoff as expiry days plus 24 h, default 14', () => {
    expect(resolveAwaitingApprovalStaleCutoff(NOW)).toEqual(new Date(NOW.getTime() - 15 * DAY))
    expect(resolveAwaitingApprovalStaleCutoff(NOW, 3)).toEqual(new Date(NOW.getTime() - 4 * DAY))
    expect(resolveAwaitingApprovalStaleCutoff(NOW, 0)).toEqual(new Date(NOW.getTime() - 15 * DAY))
  })

  it('mark-abandoned skips a basket whose approval flag is fresh', async () => {
    const waiting = makeCart({ id: 'waiting', lastActivityAt: INACTIVE, approvalId: 'approval-1', awaitingApprovalSince: new Date(NOW.getTime() - 2 * DAY) })
    const em = makeEm([waiting])

    const result = await sweepAbandonedCarts(em as never, { tenantId: TENANT }, NOW)

    expect(result).toEqual({ transitioned: 0 })
    expect(waiting.status).toBe('active')
    expect(emitMock).not.toHaveBeenCalled()
  })

  it.each([
    ['the default 14 days', undefined, 15 * DAY + HOUR_MS, 15 * DAY - HOUR_MS],
    ['a tenant expiry of 3 days', 3, 4 * DAY + HOUR_MS, 4 * DAY - HOUR_MS],
  ])('mark-abandoned abandons and clears a stale flag with %s', async (_label, approvalExpiryDays, staleAge, freshAge) => {
    const stale = makeCart({ id: 'stale', lastActivityAt: INACTIVE, approvalId: 'approval-1', awaitingApprovalSince: new Date(NOW.getTime() - staleAge) })
    const fresh = makeCart({ id: 'fresh', lastActivityAt: INACTIVE, approvalId: 'approval-2', awaitingApprovalSince: new Date(NOW.getTime() - freshAge) })
    const em = makeEm([stale, fresh])

    const result = await sweepAbandonedCarts(em as never, { tenantId: TENANT }, NOW, { approvalExpiryDays })

    expect(result).toEqual({ transitioned: 1 })
    expect(stale).toMatchObject({ status: 'abandoned', awaitingApprovalSince: null, approvalId: 'approval-1' })
    expect(fresh.status).toBe('active')
  })

  it('mark-abandoned never abandons a basket whose flag is set between its read and its update', async () => {
    const racing = makeCart({ id: 'racing', lastActivityAt: INACTIVE })
    const em = makeEm([racing])
    const originalFind = em.find.getMockImplementation()!
    em.find.mockImplementationOnce(async (...args: Parameters<typeof originalFind>) => {
      const result = await originalFind(...args)
      racing.approvalId = 'approval-new'
      racing.awaitingApprovalSince = new Date(NOW.getTime() - 1000)
      return result
    })

    const result = await sweepAbandonedCarts(em as never, { tenantId: TENANT }, NOW)

    expect(result).toEqual({ transitioned: 0 })
    expect(racing.status).toBe('active')
    expect(racing.awaitingApprovalSince).toEqual(new Date(NOW.getTime() - 1000))
    expect(emitMock).not.toHaveBeenCalled()
  })

  it('expire withdraws a pending approval with cart_expired and clears the flag', async () => {
    const cart = makeCart({ id: 'expiring', expiresAt: new Date(NOW.getTime() - 1000), approvalId: 'approval-1', awaitingApprovalSince: new Date(NOW.getTime() - DAY) })
    const plain = makeCart({ id: 'plain', expiresAt: new Date(NOW.getTime() - 1000) })
    const em = makeEm([cart, plain])
    const approvalService = approvalServiceStub()

    const result = await sweepExpiredCarts(em as never, { tenantId: TENANT }, NOW, { approvalService })

    expect(result).toEqual({ transitioned: 2 })
    expect(approvalService.withdrawApproval).toHaveBeenCalledTimes(1)
    expect(approvalService.withdrawApproval).toHaveBeenCalledWith({
      scope: { tenantId: TENANT, organizationId: ORG },
      approvalId: 'approval-1',
      actor: { actorType: 'system', reason: 'cart_expired' },
    })
    expect(cart).toMatchObject({ status: 'expired', awaitingApprovalSince: null })
  })

  it('expire reports a failed withdrawal and still sweeps and emits the rest', async () => {
    const reportError = jest.fn()
    const unregister = registerTelemetryRuntime({
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_carrier, _name, operation) => operation(),
      recordHttpDuration: () => undefined,
      reportError,
      shutdown: async () => undefined,
    })
    try {
      const failing = makeCart({ id: 'a-failing', expiresAt: new Date(NOW.getTime() - 1000), approvalId: 'approval-f', awaitingApprovalSince: NOW })
      const next = makeCart({ id: 'b-next', expiresAt: new Date(NOW.getTime() - 1000), approvalId: 'approval-n', awaitingApprovalSince: NOW })
      const em = makeEm([failing, next])
      const failure = new Error('approval store down')
      const approvalService = {
        withdrawApproval: jest.fn(async ({ approvalId }: { approvalId: string }) => {
          if (approvalId === 'approval-f') throw failure
          return {}
        }),
      }

      const result = await sweepExpiredCarts(em as never, { tenantId: TENANT }, NOW, { approvalService })

      expect(result).toEqual({ transitioned: 2 })
      expect(reportError).toHaveBeenCalledWith(failure, { module: 'cart', code: 'cart.approval_withdraw_failed' })
      expect(failing.awaitingApprovalSince).toEqual(NOW)
      expect(next.awaitingApprovalSince).toBeNull()
      expect(emitMock.mock.calls.filter(([eventId]) => eventId === 'cart.cart.expired')).toHaveLength(2)
    } finally {
      unregister()
    }
  })

  it('expire withdraws nothing without options.approvalService', async () => {
    const cart = makeCart({ id: 'expiring', expiresAt: new Date(NOW.getTime() - 1000), approvalId: 'approval-1', awaitingApprovalSince: NOW })
    const em = makeEm([cart])

    await sweepExpiredCarts(em as never, { tenantId: TENANT }, NOW)

    expect(cart).toMatchObject({ status: 'expired', awaitingApprovalSince: NOW })
  })

  it('purge withdraws with cart_purged before it deletes a basket with an approval', async () => {
    const old = makeCart({ id: 'old', status: 'expired', resolvedAt: new Date(NOW.getTime() - 91 * DAY), approvalId: 'approval-old' })
    const em = makeEm([old])
    const approvalService = approvalServiceStub()

    const result = await purgeExpiredCarts(em as never, { tenantId: TENANT }, NOW, { approvalService })

    expect(result).toEqual({ transitioned: 1 })
    expect(approvalService.withdrawApproval).toHaveBeenCalledWith({
      scope: { tenantId: TENANT, organizationId: ORG },
      approvalId: 'approval-old',
      actor: { actorType: 'system', reason: 'cart_purged' },
    })
    expect(approvalService.withdrawApproval.mock.invocationCallOrder[0]).toBeLessThan(em.nativeDelete.mock.invocationCallOrder[0])
  })

  it('purge counts an already-settled approval as settled and deletes without a withdrawal option', async () => {
    const settled = makeCart({ id: 'settled', status: 'expired', resolvedAt: new Date(NOW.getTime() - 91 * DAY), approvalId: 'approval-s' })
    const em = makeEm([settled])
    const approvalService = {
      withdrawApproval: jest.fn(async () => Promise.reject({ name: 'CustomerPurchaseApprovalServiceError', code: 'approval_not_pending' })),
    }
    await expect(purgeExpiredCarts(em as never, { tenantId: TENANT }, NOW, { approvalService })).resolves.toEqual({ transitioned: 1 })

    const plain = makeCart({ id: 'plain-old', status: 'expired', resolvedAt: new Date(NOW.getTime() - 91 * DAY), approvalId: 'approval-p' })
    await expect(purgeExpiredCarts(makeEm([plain]) as never, { tenantId: TENANT }, NOW)).resolves.toEqual({ transitioned: 1 })
  })

  it('the proposal sweep ignores the approval service', async () => {
    const proposal = makeCart({ id: 'proposal-apr', kind: 'proposal', proposedToCartId: 'target', expiresAt: new Date(NOW.getTime() - 1000), approvalId: 'approval-x' })
    const em = makeEm([proposal])
    const approvalService = approvalServiceStub()

    await sweepExpiredProposals(em as never, { tenantId: TENANT }, NOW, { approvalService })

    expect(proposal.status).toBe('expired')
    expect(approvalService.withdrawApproval).not.toHaveBeenCalled()
  })
})
