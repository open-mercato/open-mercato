const mockEmitCheckoutEvent = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('../../events', () => ({
  emitCheckoutEvent: (...args: unknown[]) => mockEmitCheckoutEvent(...args),
}))

const mockGetCustomerAuthFromRequest = jest.fn()
jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerAuth', () => ({
  getCustomerAuthFromRequest: (...args: unknown[]) => mockGetCustomerAuthFromRequest(...args),
}))

const mockEnforceOptimisticLock = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('@open-mercato/shared/lib/crud/optimistic-lock-command', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/crud/optimistic-lock-command'),
  enforceCommandOptimisticLockWithGuards: (...args: unknown[]) => mockEnforceOptimisticLock(...args),
}))

const mockReportError = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (em: { find: (...args: unknown[]) => unknown }, entity: unknown, where: unknown) => em.find(entity, where),
  findOneWithDecryption: (em: { findOne: (...args: unknown[]) => unknown }, entity: unknown, where: unknown) =>
    em.findOne(entity, where),
}))

import { randomUUID } from 'node:crypto'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { registerTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { CheckoutSessionEvent } from '../../data/entities'
import type { CartCheckoutView } from '../../lib/cartCheckoutView'
import { hashCheckoutSessionToken } from '../../lib/sessionToken'
import { cancelSessionCommand, createSessionCommand, updateSessionCommand } from '../session'

const stopReportingErrors = registerTelemetryRuntime({
  canUseGlobalTracePropagation: () => false,
  captureTraceContext: () => ({}),
  continueTrace: (_carrier, _name, work) => work(),
  recordHttpDuration: () => undefined,
  reportError: mockReportError,
  shutdown: async () => undefined,
})
afterAll(stopReportingErrors)

type Row = Record<string, any>

const TENANT_ID = 'tenant-1'
const ORG_ID = 'org-1'
const CART_ID = 'cart-1'
const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (value === undefined) return true
    if (key === '$or') return (value as Row[]).some((branch) => matches(row, branch))
    if (value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date) && '$in' in value) {
      return (value.$in as unknown[]).includes(row[key])
    }
    return row[key] === value
  })
}

let sessions: Row[]
let events: Row[]
let conflictsLeft: number
let onConflict: (() => void) | null
let committedElsewhere: Row[]

function makeEm() {
  const entities = new WeakMap<Row, unknown>()
  let pending: Row[] = []
  const backing = (entity: unknown) => (entity === CheckoutSessionEvent ? events : sessions)
  const em: Row = {
    fork: () => em,
    transactional: async (callback: (tx: unknown) => Promise<unknown>) => {
      const saved = { sessions: sessions.map((row) => ({ ...row })), events: events.map((row) => ({ ...row })) }
      try {
        return await callback(em)
      } catch (error) {
        sessions.splice(0, sessions.length, ...saved.sessions, ...committedElsewhere)
        events.splice(0, events.length, ...saved.events)
        committedElsewhere = []
        pending = []
        throw error
      }
    },
    find: jest.fn(async (entity: unknown, where: Row) => backing(entity).filter((row) => matches(row, where))),
    findOne: jest.fn(async (entity: unknown, where: Row) => backing(entity).find((row) => matches(row, where)) ?? null),
    create: jest.fn((entity: unknown, data: Row) => {
      const row = { id: randomUUID(), createdAt: new Date(), updatedAt: new Date(), ...data }
      entities.set(row, entity)
      return row
    }),
    persist: jest.fn((row: Row) => {
      pending.push(row)
    }),
    flush: jest.fn(async () => {
      const batch = pending
      pending = []
      if (conflictsLeft > 0 && batch.some((row) => entities.get(row) !== CheckoutSessionEvent)) {
        conflictsLeft -= 1
        onConflict?.()
        throw Object.assign(new Error('duplicate key value violates unique constraint "checkout_sessions_live_cart_unique"'), {
          code: '23505',
        })
      }
      for (const row of batch) backing(entities.get(row)).push(row)
    }),
    nativeUpdate: jest.fn(async (entity: unknown, where: Row, set: Row) => {
      const matched = backing(entity).filter((row) => matches(row, where))
      for (const row of matched) Object.assign(row, set)
      return matched.length
    }),
  }
  return em
}

function view(overrides: Partial<CartCheckoutView> = {}): CartCheckoutView {
  return {
    status: 'active',
    checkoutSessionId: null,
    checkoutAttempt: null,
    lockExpiresAt: null,
    channel: 'api',
    storeId: null,
    salesChannelId: 'channel-1',
    currencyCode: 'EUR',
    locale: 'en',
    customerId: 'customer-1',
    customerUserId: null,
    companyId: null,
    approvalId: null,
    updatedAt: '2026-12-14T10:00:00.000Z',
    totals: {},
    ...overrides,
  }
}

function makeCtx(
  em: Row,
  registrations: { cartService?: unknown; storeContextService?: unknown } = {},
  request?: Request,
): CommandRuntimeContext {
  const registry: Record<string, unknown> = { em, salesDocumentLookupService: { findDocumentByCreationKey: jest.fn(async () => null) }, ...registrations }
  return {
    container: { resolve: (name: string) => registry[name] } as never,
    auth: null,
    organizationScope: null,
    selectedOrganizationId: null,
    organizationIds: null,
    request,
  }
}

function cartServiceWith(cartView: CartCheckoutView | null) {
  return { getCheckoutView: jest.fn(async () => cartView) }
}

function seedSession(overrides: Row): Row {
  const row = {
    id: randomUUID(),
    ...scope,
    cartId: CART_ID,
    tokenHash: randomUUID(),
    channel: 'api',
    status: 'open',
    step: 'contact',
    currencyCode: 'EUR',
    locale: 'en',
    submitProgress: null,
    updatedAt: new Date('2026-12-14T09:00:00.000Z'),
    ...overrides,
  }
  sessions.push(row)
  return row
}

async function create(ctx: CommandRuntimeContext, request?: Request) {
  return createSessionCommand.execute({ source: 'cart', cartId: CART_ID, ...scope, request }, ctx)
}

function httpError(status: number, code?: string) {
  return expect.objectContaining({
    status,
    ...(code ? { body: expect.objectContaining({ code }) } : {}),
  })
}

function emittedIds(): string[] {
  return mockEmitCheckoutEvent.mock.calls.map((call) => call[0] as string)
}

beforeEach(() => {
  sessions = []
  events = []
  conflictsLeft = 0
  onConflict = null
  committedElsewhere = []
  mockEmitCheckoutEvent.mockReset()
  mockEmitCheckoutEvent.mockResolvedValue(undefined)
  mockGetCustomerAuthFromRequest.mockReset()
  mockEnforceOptimisticLock.mockReset()
  mockEnforceOptimisticLock.mockResolvedValue(undefined)
  mockReportError.mockReset()
})

describe('checkout.session.create', () => {
  it.each([
    ['without cartService', {}],
    ['with a cartService that has no getCheckoutView', { cartService: { lock: jest.fn() } }],
  ])('answers 503 checkout_sessions_unavailable %s', async (_label, registrations) => {
    await expect(create(makeCtx(makeEm(), registrations))).rejects.toEqual(httpError(503, 'checkout_sessions_unavailable'))
    expect(sessions).toEqual([])
  })

  it('answers 404 for an unknown or out-of-scope cart', async () => {
    const cartService = cartServiceWith(null)
    await expect(create(makeCtx(makeEm(), { cartService }))).rejects.toEqual(httpError(404))
    expect(cartService.getCheckoutView).toHaveBeenCalledWith({ cartId: CART_ID, ...scope })
  })

  it.each([
    ['no customer session', null],
    ['another buyer', { sub: 'buyer-2', tenantId: TENANT_ID, orgId: ORG_ID }],
    ['another tenant', { sub: 'buyer-1', tenantId: 'tenant-2', orgId: ORG_ID }],
    ['another organization', { sub: 'buyer-1', tenantId: TENANT_ID, orgId: 'org-2' }],
  ])('answers the unknown-cart 404 for an identified cart with %s', async (_label, auth) => {
    mockGetCustomerAuthFromRequest.mockResolvedValue(auth)
    const request = new Request('https://shop.example.com/api/checkout/sessions')
    const ctx = makeCtx(makeEm(), { cartService: cartServiceWith(view({ customerUserId: 'buyer-1' })) })

    await expect(create(ctx, request)).rejects.toEqual(httpError(404))
    expect(sessions).toEqual([])
  })

  it('creates a session for the identified buyer and stores only the token hash', async () => {
    mockGetCustomerAuthFromRequest.mockResolvedValue({ sub: 'buyer-1', tenantId: TENANT_ID, orgId: ORG_ID })
    const request = new Request('https://shop.example.com/api/checkout/sessions')
    const ctx = makeCtx(makeEm(), { cartService: cartServiceWith(view({ customerUserId: 'buyer-1' })) })

    const result = await create(ctx, request)

    expect(sessions).toHaveLength(1)
    expect(sessions[0]).toEqual(expect.objectContaining({
      ...scope,
      cartId: CART_ID,
      status: 'open',
      step: 'contact',
      channel: 'api',
      currencyCode: 'EUR',
      customerId: 'customer-1',
      customerUserId: 'buyer-1',
      tokenHash: hashCheckoutSessionToken(result.token),
    }))
    expect(JSON.stringify(sessions[0])).not.toContain(result.token)
    expect(Object.values(sessions[0])).not.toContain(result.token)
    expect(events).toEqual([expect.objectContaining({ sessionId: result.session.id, kind: 'session_created', actor: 'buyer' })])
    expect(mockEmitCheckoutEvent).toHaveBeenCalledTimes(1)
    expect(mockEmitCheckoutEvent).toHaveBeenCalledWith('checkout.session.created', {
      sessionId: result.session.id,
      ...scope,
      cartId: CART_ID,
      channel: 'api',
      storeId: null,
      linkId: null,
      customerId: 'customer-1',
    })
  })

  it('accepts an abandoned basket', async () => {
    await expect(create(makeCtx(makeEm(), { cartService: cartServiceWith(view({ status: 'abandoned' })) })))
      .resolves.toEqual(expect.objectContaining({ token: expect.any(String) }))
    expect(sessions).toHaveLength(1)
  })

  it.each(['merged', 'expired', 'converted'] as const)('answers 409 cart_not_active for a %s cart', async (status) => {
    await expect(create(makeCtx(makeEm(), { cartService: cartServiceWith(view({ status })) })))
      .rejects.toEqual(httpError(409, 'cart_not_active'))
  })

  it('answers 423 cart_locked for a locked cart once the checkout-side checks pass', async () => {
    await expect(create(makeCtx(makeEm(), { cartService: cartServiceWith(view({ status: 'locked' })) })))
      .rejects.toEqual(httpError(423, 'cart_locked'))
    await expect(create(makeCtx(makeEm(), { cartService: cartServiceWith(view({ status: 'locked', salesChannelId: null })) })))
      .rejects.toEqual(httpError(422, 'sales_channel_unresolved'))
    seedSession({ status: 'submitting' })
    await expect(create(makeCtx(makeEm(), { cartService: cartServiceWith(view({ status: 'locked' })) })))
      .rejects.toEqual(httpError(409, 'submit_in_progress'))
  })

  it('refuses a storefront cart presented on another store and skips the store check for a store-less cart', async () => {
    const storeContextService = {
      resolve: jest.fn(async () => ({ store: { id: 'store-b' }, channel: { salesChannelId: 'channel-b' } })),
    }
    const request = new Request('https://shop-b.example.com/api/checkout/sessions')
    const storefront = view({ channel: 'storefront', storeId: 'store-a' })

    await expect(create(makeCtx(makeEm(), { cartService: cartServiceWith(storefront), storeContextService }), request))
      .rejects.toEqual(httpError(409, 'cart_store_mismatch'))
    expect(storeContextService.resolve).toHaveBeenCalledWith(request, { fresh: true })

    storeContextService.resolve.mockClear()
    await create(makeCtx(makeEm(), { cartService: cartServiceWith(view()), storeContextService }), request)
    expect(storeContextService.resolve).not.toHaveBeenCalled()
    expect(sessions).toHaveLength(1)
  })

  it('answers 503 for a storefront cart without storeContextService', async () => {
    const storefront = view({ channel: 'storefront', storeId: 'store-a' })
    await expect(create(makeCtx(makeEm(), { cartService: cartServiceWith(storefront) }), new Request('https://shop.example.com/')))
      .rejects.toEqual(httpError(503, 'checkout_sessions_unavailable'))
  })

  it('takes the storefront default channel and refuses a cart with no channel at all', async () => {
    const storeContextService = {
      resolve: jest.fn(async () => ({ store: { id: 'store-a' }, channel: { salesChannelId: 'channel-default' } })),
    }
    const request = new Request('https://shop-a.example.com/api/checkout/sessions')
    await create(
      makeCtx(makeEm(), {
        cartService: cartServiceWith(view({ channel: 'storefront', storeId: 'store-a', salesChannelId: null })),
        storeContextService,
      }),
      request,
    )
    expect(sessions).toHaveLength(1)

    await expect(create(makeCtx(makeEm(), { cartService: cartServiceWith(view({ salesChannelId: null })) })))
      .rejects.toEqual(httpError(422, 'sales_channel_unresolved'))
  })

  it.each(['open', 'awaiting_approval'])('supersedes an earlier %s session and emits each event once', async (status) => {
    const earlier = seedSession({ status })

    const result = await create(makeCtx(makeEm(), { cartService: cartServiceWith(view()) }))

    expect(earlier.status).toBe('canceled')
    expect(sessions.filter((row) => row.status === 'open').map((row) => row.id)).toEqual([result.session.id])
    expect(events.map((row) => [row.sessionId, row.kind, row.actor, row.payload])).toEqual([
      [earlier.id, 'session_canceled', 'system', { reason: 'superseded', fromStatus: status }],
      [result.session.id, 'session_created', 'buyer', { cartId: CART_ID, channel: 'api', status: 'open' }],
    ])
    expect(emittedIds()).toEqual(['checkout.session.cancelled', 'checkout.session.created'])
    expect(mockEmitCheckoutEvent.mock.calls[0][1]).toEqual({
      sessionId: earlier.id,
      ...scope,
      cartId: CART_ID,
      reason: 'superseded',
    })
  })

  it('does not report a supersede it lost to a concurrent writer', async () => {
    const earlier = seedSession({ status: 'open' })
    const em = makeEm()
    const realUpdate = em.nativeUpdate
    em.nativeUpdate = jest.fn(async (...args: [unknown, Row, Row]) => {
      earlier.status = 'expired'
      return realUpdate(...args)
    })

    await create(makeCtx(em, { cartService: cartServiceWith(view()) }))

    expect(earlier.status).toBe('expired')
    expect(events.map((row) => row.kind)).toEqual(['session_created'])
    expect(emittedIds()).toEqual(['checkout.session.created'])
  })

  it.each([
    ['submitting', null],
    ['awaiting_payment', null],
    ['failed', 'compensating'],
  ])('answers 409 submit_in_progress while a session is %s (%s)', async (status, submitProgress) => {
    const earlier = seedSession({ status, submitProgress })

    await expect(create(makeCtx(makeEm(), { cartService: cartServiceWith(view()) })))
      .rejects.toEqual(httpError(409, 'submit_in_progress'))
    expect(earlier.status).toBe(status)
    expect(sessions).toHaveLength(1)
    expect(mockEmitCheckoutEvent).not.toHaveBeenCalled()
  })

  it('answers 409 cart_already_ordered while a completed session waits for its cart conversion', async () => {
    seedSession({ status: 'completed', submitProgress: 'order_confirmed' })
    await expect(create(makeCtx(makeEm(), { cartService: cartServiceWith(view()) })))
      .rejects.toEqual(httpError(409, 'cart_already_ordered'))
  })

  it('ignores finished sessions of the cart', async () => {
    seedSession({ status: 'completed', submitProgress: 'cart_converted' })
    seedSession({ status: 'failed', submitProgress: 'compensated' })
    seedSession({ status: 'canceled' })

    await create(makeCtx(makeEm(), { cartService: cartServiceWith(view()) }))
    expect(sessions.filter((row) => row.status === 'open')).toHaveLength(1)
  })

  it('re-runs supersede and insert once after losing the live-session index to a concurrent create', async () => {
    let winner: Row | null = null
    conflictsLeft = 1
    onConflict = () => {
      winner = seedSession({ status: 'open' })
      committedElsewhere.push(winner)
    }

    const result = await create(makeCtx(makeEm(), { cartService: cartServiceWith(view()) }))

    expect(winner!.status).toBe('canceled')
    expect(sessions.filter((row) => row.status === 'open').map((row) => row.id)).toEqual([result.session.id])
    expect(emittedIds()).toEqual(['checkout.session.cancelled', 'checkout.session.created'])
  })

  it('answers 409 submit_in_progress when the retry loses the index again', async () => {
    conflictsLeft = 2

    await expect(create(makeCtx(makeEm(), { cartService: cartServiceWith(view()) })))
      .rejects.toEqual(httpError(409, 'submit_in_progress'))
    expect(events).toEqual([])
    expect(mockEmitCheckoutEvent).not.toHaveBeenCalled()
  })

  it('reports a failed emit instead of failing the committed create', async () => {
    const failure = new Error('queue unavailable')
    mockEmitCheckoutEvent.mockRejectedValueOnce(failure)

    const result = await create(makeCtx(makeEm(), { cartService: cartServiceWith(view()) }))

    expect(result.token).toEqual(expect.any(String))
    expect(mockReportError).toHaveBeenCalledWith(failure, expect.objectContaining({
      module: 'checkout',
      code: 'checkout.session_event_emit_failed',
    }))
  })

  it('returns the committed session token when both event emission and its telemetry sink fail', async () => {
    mockEmitCheckoutEvent.mockRejectedValueOnce(new Error('queue unavailable'))
    mockReportError.mockImplementationOnce(() => { throw new Error('telemetry unavailable') })

    const result = await create(makeCtx(makeEm(), { cartService: cartServiceWith(view()) }))

    expect(result.token).toEqual(expect.any(String))
    expect(hashCheckoutSessionToken(result.token)).toBe(result.session.tokenHash)
    expect(sessions).toContainEqual(expect.objectContaining({ id: result.session.id, status: 'open' }))
    expect(mockReportError).toHaveBeenCalledTimes(1)
  })
})

describe('checkout.session.update', () => {
  const address = { addressLine1: 'Main St 1', city: 'Warsaw', postalCode: '00-001', country: 'PL' }

  it('applies the patch to an open session and records the changed keys only', async () => {
    const row = seedSession({ status: 'open' })
    const request = new Request('https://shop.example.com/api/checkout/sessions/current', { method: 'PATCH' })

    const { session } = await updateSessionCommand.execute(
      {
        sessionId: row.id,
        ...scope,
        patch: { email: 'buyer@example.com', shippingAddress: address, consentFlags: { marketing: true }, termsAccepted: true },
      },
      makeCtx(makeEm(), {}, request),
    )

    expect(session).toEqual(expect.objectContaining({
      email: 'buyer@example.com',
      shippingAddress: address,
      consentFlags: { marketing: true },
      termsAcceptedAt: expect.any(Date),
    }))
    expect(mockEnforceOptimisticLock).toHaveBeenCalledWith(expect.anything(), {
      resourceKind: 'checkout.session',
      resourceId: row.id,
      current: row.updatedAt,
      request,
    })
    expect(events).toEqual([expect.objectContaining({
      sessionId: row.id,
      kind: 'field_updated',
      payload: { changedKeys: ['email', 'shippingAddress', 'consentFlags', 'termsAcceptedAt'] },
    })])
    expect(mockEmitCheckoutEvent).not.toHaveBeenCalled()
  })

  it('answers 404 for an unknown session and 409 session_not_open for any other status', async () => {
    await expect(updateSessionCommand.execute({ sessionId: 'missing', ...scope, patch: {} }, makeCtx(makeEm())))
      .rejects.toEqual(httpError(404))
    const row = seedSession({ status: 'awaiting_approval' })
    await expect(updateSessionCommand.execute({ sessionId: row.id, ...scope, patch: { phone: '+48' } }, makeCtx(makeEm())))
      .rejects.toEqual(httpError(409, 'session_not_open'))
    const other = seedSession({ status: 'open', tenantId: 'tenant-2' })
    await expect(updateSessionCommand.execute({ sessionId: other.id, ...scope, patch: {} }, makeCtx(makeEm())))
      .rejects.toEqual(httpError(404))
  })

  it('writes nothing when the optimistic lock refuses', async () => {
    const row = seedSession({ status: 'open' })
    mockEnforceOptimisticLock.mockRejectedValueOnce(Object.assign(new Error('conflict'), { status: 409 }))

    await expect(updateSessionCommand.execute({ sessionId: row.id, ...scope, patch: { phone: '+48' } }, makeCtx(makeEm())))
      .rejects.toEqual(expect.objectContaining({ status: 409 }))
    expect(row.phone).toBeUndefined()
    expect(events).toEqual([])
  })
})

describe('checkout.session.update — step navigation (§5.2)', () => {
  const address = { addressLine1: 'Main St 1', city: 'Warsaw', postalCode: '00-001', country: 'PL' }

  it('moves forward over complete steps, records step_entered and emits stepChanged after commit', async () => {
    const row = seedSession({ status: 'open', step: 'contact', email: 'buyer@example.com', shippingAddress: address, billingSameAsShipping: true })

    const { session } = await updateSessionCommand.execute(
      { sessionId: row.id, ...scope, patch: {}, step: 'delivery' },
      makeCtx(makeEm()),
    )

    expect(session.step).toBe('delivery')
    expect(events).toEqual([expect.objectContaining({
      sessionId: row.id,
      kind: 'step_entered',
      actor: 'buyer',
      payload: { fromStep: 'contact', toStep: 'delivery' },
    })])
    expect(mockEmitCheckoutEvent).toHaveBeenCalledWith('checkout.session.stepChanged', {
      sessionId: row.id,
      ...scope,
      fromStep: 'contact',
      toStep: 'delivery',
    })
  })

  it('answers 422 steps_incomplete with the blocking steps and writes nothing', async () => {
    const row = seedSession({ status: 'open', step: 'contact' })

    await expect(updateSessionCommand.execute({ sessionId: row.id, ...scope, patch: {}, step: 'delivery' }, makeCtx(makeEm())))
      .rejects.toEqual(expect.objectContaining({
        status: 422,
        body: expect.objectContaining({ code: 'steps_incomplete', details: { steps: ['contact', 'addresses'] } }),
      }))
    expect(row.step).toBe('contact')
    expect(events).toEqual([])
    expect(mockEmitCheckoutEvent).not.toHaveBeenCalled()
  })

  it('always allows moving backward', async () => {
    const row = seedSession({ status: 'open', step: 'payment' })
    const { session } = await updateSessionCommand.execute({ sessionId: row.id, ...scope, patch: {}, step: 'contact' }, makeCtx(makeEm()))
    expect(session.step).toBe('contact')
    expect(mockEmitCheckoutEvent).toHaveBeenCalledWith('checkout.session.stepChanged', expect.objectContaining({ fromStep: 'payment', toStep: 'contact' }))
  })

  it('treats the same step as a no-op: no write, no event', async () => {
    const row = seedSession({ status: 'open', step: 'addresses' })
    const em = makeEm()
    await updateSessionCommand.execute({ sessionId: row.id, ...scope, patch: {}, step: 'addresses' }, makeCtx(em))
    expect(em.flush).not.toHaveBeenCalled()
    expect(events).toEqual([])
    expect(mockEmitCheckoutEvent).not.toHaveBeenCalled()
  })

  it('refuses to navigate a session that is not open, and moves nothing when the optimistic lock refuses', async () => {
    const parked = seedSession({ status: 'awaiting_approval', step: 'review' })
    await expect(updateSessionCommand.execute({ sessionId: parked.id, ...scope, patch: {}, step: 'contact' }, makeCtx(makeEm())))
      .rejects.toEqual(httpError(409, 'session_not_open'))

    const row = seedSession({ status: 'open', step: 'payment' })
    mockEnforceOptimisticLock.mockRejectedValueOnce(Object.assign(new Error('conflict'), { status: 409 }))
    await expect(updateSessionCommand.execute({ sessionId: row.id, ...scope, patch: {}, step: 'contact' }, makeCtx(makeEm())))
      .rejects.toEqual(expect.objectContaining({ status: 409 }))
    expect(row.step).toBe('payment')
    expect(mockEmitCheckoutEvent).not.toHaveBeenCalled()
  })
})

describe('checkout.session.update — delivery selection (§5.3, §5.4)', () => {
  const eur = (amount: string) => ({ amount, currencyCode: 'EUR', currencyDecimalPlaces: 2 })
  const shippingMethod = {
    deliveryMethodCode: 'flat_rate', providerKey: null, serviceCode: null, label: 'Standard delivery',
    cost: eur('10'), estimatedDays: null, quotedAt: '2026-12-22T10:00:00.000Z', source: 'flat_rate' as const, taxRate: '23',
  }
  const quotedTotals = {
    goodsGross: eur('123'), deliveryCost: eur('12.3'), deliveryDiscount: eur('12.3'), payableGross: eur('123'),
    currencyCode: 'EUR', appliedPromotionIds: ['promo-free'], cartUpdatedAt: '2026-12-22T09:00:00.000Z', evaluatedAt: '2026-12-22T10:00:00.000Z',
  }

  it('stores the method and the totals, clears the invalidation reason and records rate_quoted and promotions_evaluated', async () => {
    const row = seedSession({ status: 'open', step: 'delivery', invalidationReason: 'address_changed' })

    const { session } = await updateSessionCommand.execute(
      { sessionId: row.id, ...scope, patch: {}, delivery: { shippingMethod, quotedTotals, pricedAgainstUpdatedAt: '2026-12-14T09:00:00.000Z' } },
      makeCtx(makeEm()),
    )

    expect(session).toEqual(expect.objectContaining({ shippingMethod, quotedTotals, invalidationReason: null, step: 'delivery' }))
    expect(events).toEqual([
      expect.objectContaining({ kind: 'rate_quoted', actor: 'buyer', payload: { deliveryMethodCode: 'flat_rate', source: 'flat_rate' } }),
      expect.objectContaining({ kind: 'promotions_evaluated', actor: 'system', payload: { promotionIds: ['promo-free'] } }),
    ])
    expect(mockEmitCheckoutEvent).not.toHaveBeenCalled()
  })

  it('records no promotions_evaluated without an applied delivery promotion or without totals', async () => {
    const row = seedSession({ status: 'open', step: 'delivery' })

    await updateSessionCommand.execute(
      { sessionId: row.id, ...scope, patch: {}, delivery: { shippingMethod, quotedTotals: null, pricedAgainstUpdatedAt: '2026-12-14T09:00:00.000Z' } },
      makeCtx(makeEm()),
    )

    expect(row.quotedTotals).toBeNull()
    expect(events.map((event) => event.kind)).toEqual(['rate_quoted'])
  })

  it('answers the platform optimistic-lock 409 when the session changed after the route priced it', async () => {
    const row = seedSession({ status: 'open', step: 'delivery', updatedAt: new Date('2026-12-14T09:05:00.000Z') })

    await expect(updateSessionCommand.execute(
      { sessionId: row.id, ...scope, patch: {}, delivery: { shippingMethod, quotedTotals, pricedAgainstUpdatedAt: '2026-12-14T09:00:00.000Z' } },
      makeCtx(makeEm()),
    )).rejects.toEqual(expect.objectContaining({
      status: 409,
      body: expect.objectContaining({
        code: 'optimistic_lock_conflict',
        currentUpdatedAt: '2026-12-14T09:05:00.000Z',
        expectedUpdatedAt: '2026-12-14T09:00:00.000Z',
      }),
    }))
    expect(row.shippingMethod).toBeUndefined()
    expect(events).toEqual([])
  })

  it('refuses a selection on a session that is not open', async () => {
    const row = seedSession({ status: 'awaiting_approval', step: 'review' })

    await expect(updateSessionCommand.execute(
      { sessionId: row.id, ...scope, patch: {}, delivery: { shippingMethod, quotedTotals, pricedAgainstUpdatedAt: '2026-12-14T09:00:00.000Z' } },
      makeCtx(makeEm()),
    )).rejects.toEqual(httpError(409, 'session_not_open'))
  })
})

describe('checkout.session.update — §5.2 invalidation and review entry', () => {
  const address = { addressLine1: 'Main St 1', city: 'Warsaw', postalCode: '00-001', country: 'PL' }
  const moved = { ...address, postalCode: '00-002' }
  const eur = (amount: string) => ({ amount, currencyCode: 'EUR', currencyDecimalPlaces: 2 })
  const shippingMethod = {
    deliveryMethodCode: 'flat_rate', providerKey: null, serviceCode: null, label: 'Standard delivery',
    cost: eur('10'), estimatedDays: null, quotedAt: '2026-12-22T10:00:00.000Z', source: 'flat_rate', taxRate: null,
  }
  const quotedTotals = {
    goodsGross: eur('123'), deliveryCost: eur('10'), deliveryDiscount: eur('0'), payableGross: eur('133'),
    currencyCode: 'EUR', appliedPromotionIds: [] as string[], cartUpdatedAt: '2026-12-22T09:00:00.000Z', evaluatedAt: '2026-12-22T10:00:00.000Z',
  }
  const ready = { email: 'buyer@example.com', shippingAddress: address, billingSameAsShipping: true, shippingMethod, quotedTotals, paymentMethodCode: 'stripe' }

  it.each(['payment', 'review'])('a new shipping address at %s clears the method and totals and moves back to delivery', async (step) => {
    const row = seedSession({ status: 'open', step, ...ready })

    const { session } = await updateSessionCommand.execute(
      { sessionId: row.id, ...scope, patch: { shippingAddress: moved } },
      makeCtx(makeEm()),
    )

    expect(session).toEqual(expect.objectContaining({
      shippingAddress: moved, shippingMethod: null, quotedTotals: null, invalidationReason: 'address_changed', step: 'delivery',
    }))
    expect(events).toEqual([
      expect.objectContaining({ kind: 'field_updated', payload: { changedKeys: ['shippingAddress', 'shippingMethod', 'quotedTotals'] } }),
      expect.objectContaining({ kind: 'step_entered', payload: { fromStep: step, toStep: 'delivery' } }),
    ])
    expect(mockEmitCheckoutEvent).toHaveBeenCalledWith('checkout.session.stepChanged', expect.objectContaining({ fromStep: step, toStep: 'delivery' }))
  })

  it('keeps the step of a session at addresses or delivery', async () => {
    for (const step of ['addresses', 'delivery']) {
      const row = seedSession({ status: 'open', step, ...ready })
      const { session } = await updateSessionCommand.execute({ sessionId: row.id, ...scope, patch: { shippingAddress: moved } }, makeCtx(makeEm()))
      expect(session.step).toBe(step)
      expect(session.invalidationReason).toBe('address_changed')
    }
    expect(mockEmitCheckoutEvent).not.toHaveBeenCalled()
  })

  it('keeps the method for the same address in another key order, a billing-only change, or no method selected', async () => {
    const reordered = { country: 'PL', postalCode: '00-001', city: 'Warsaw', addressLine1: 'Main St 1' }
    const same = seedSession({ status: 'open', step: 'review', ...ready })
    await updateSessionCommand.execute({ sessionId: same.id, ...scope, patch: { shippingAddress: reordered } }, makeCtx(makeEm()))
    expect(same.shippingMethod).toEqual(shippingMethod)
    expect(same.step).toBe('review')

    const billing = seedSession({ status: 'open', step: 'review', ...ready })
    await updateSessionCommand.execute({ sessionId: billing.id, ...scope, patch: { billingAddress: moved, billingSameAsShipping: false } }, makeCtx(makeEm()))
    expect(billing.shippingMethod).toEqual(shippingMethod)
    expect(billing.quotedTotals).toEqual(quotedTotals)

    const none = seedSession({ status: 'open', step: 'delivery', email: 'buyer@example.com', shippingAddress: address })
    await updateSessionCommand.execute({ sessionId: none.id, ...scope, patch: { shippingAddress: moved } }, makeCtx(makeEm()))
    expect(none.invalidationReason).toBeUndefined()
  })

  it('review entry stores the re-priced totals, clears the reason and moves to review', async () => {
    const row = seedSession({ status: 'open', step: 'payment', ...ready, quotedTotals: null, invalidationReason: 'cart_changed' })
    const repriced = { ...quotedTotals, appliedPromotionIds: ['promo-free'] }

    const { session } = await updateSessionCommand.execute(
      { sessionId: row.id, ...scope, patch: {}, step: 'review', quotedTotals: { value: repriced, pricedAgainstUpdatedAt: '2026-12-14T09:00:00.000Z' } },
      makeCtx(makeEm()),
    )

    expect(session).toEqual(expect.objectContaining({ step: 'review', quotedTotals: repriced, invalidationReason: null }))
    expect(events.map((event) => event.kind)).toEqual(['promotions_evaluated', 'step_entered'])
  })

  it('review entry while already at review still stores the totals', async () => {
    const row = seedSession({ status: 'open', step: 'review', ...ready, quotedTotals: null, invalidationReason: 'cart_changed' })
    const em = makeEm()

    await updateSessionCommand.execute(
      { sessionId: row.id, ...scope, patch: {}, step: 'review', quotedTotals: { value: quotedTotals, pricedAgainstUpdatedAt: '2026-12-14T09:00:00.000Z' } },
      makeCtx(em),
    )

    expect(row.quotedTotals).toEqual(quotedTotals)
    expect(row.invalidationReason).toBeNull()
    expect(em.flush).toHaveBeenCalled()
  })

  it('review entry without a method still answers 422 steps_incomplete', async () => {
    const row = seedSession({ status: 'open', step: 'delivery', email: 'buyer@example.com', shippingAddress: address, billingSameAsShipping: true })

    await expect(updateSessionCommand.execute({ sessionId: row.id, ...scope, patch: {}, step: 'review' }, makeCtx(makeEm())))
      .rejects.toEqual(expect.objectContaining({ status: 422, body: expect.objectContaining({ details: { steps: ['delivery', 'payment'] } }) }))
  })

  it('refuses re-priced totals computed against an older session version', async () => {
    const row = seedSession({ status: 'open', step: 'payment', ...ready, quotedTotals: null, updatedAt: new Date('2026-12-14T09:01:00.000Z') })

    await expect(updateSessionCommand.execute(
      { sessionId: row.id, ...scope, patch: {}, step: 'review', quotedTotals: { value: quotedTotals, pricedAgainstUpdatedAt: '2026-12-14T09:00:00.000Z' } },
      makeCtx(makeEm()),
    )).rejects.toEqual(expect.objectContaining({ status: 409, body: expect.objectContaining({ code: 'optimistic_lock_conflict' }) }))
    expect(row.step).toBe('payment')
    expect(row.quotedTotals).toBeNull()
  })
})

describe('checkout.session.update — payment method (§5.5)', () => {
  const eur = (amount: string) => ({ amount, currencyCode: 'EUR', currencyDecimalPlaces: 2 })
  const quotedTotals = {
    goodsGross: eur('1'), deliveryCost: eur('1'), deliveryDiscount: eur('0'), payableGross: eur('2'),
    currencyCode: 'EUR', appliedPromotionIds: [], cartUpdatedAt: '2026-12-22T09:00:00.000Z', evaluatedAt: '2026-12-22T10:00:00.000Z',
  }

  it('stores a new code and clears the quoted totals', async () => {
    const row = seedSession({ status: 'open', step: 'payment', paymentMethodCode: 'tpay', quotedTotals })

    const { session } = await updateSessionCommand.execute({ sessionId: row.id, ...scope, patch: {}, paymentMethodCode: 'stripe' }, makeCtx(makeEm()))

    expect(session).toEqual(expect.objectContaining({ paymentMethodCode: 'stripe', quotedTotals: null }))
    expect(events).toEqual([expect.objectContaining({ kind: 'field_updated', payload: { changedKeys: ['paymentMethodCode', 'quotedTotals'] } })])
  })

  it('treats the same code as a no-op', async () => {
    const row = seedSession({ status: 'open', step: 'payment', paymentMethodCode: 'stripe', quotedTotals })
    const em = makeEm()

    await updateSessionCommand.execute({ sessionId: row.id, ...scope, patch: {}, paymentMethodCode: 'stripe' }, makeCtx(em))

    expect(row.quotedTotals).toEqual(quotedTotals)
    expect(em.flush).not.toHaveBeenCalled()
    expect(events).toEqual([])
  })
})

describe('checkout.session.cancel', () => {
  it.each(['open', 'awaiting_approval'])('cancels a %s session and emits checkout.session.cancelled once', async (status) => {
    const row = seedSession({ status })

    const { session } = await cancelSessionCommand.execute(
      { sessionId: row.id, ...scope, reason: 'buyer' },
      makeCtx(makeEm()),
    )

    expect(session.status).toBe('canceled')
    expect(events).toEqual([expect.objectContaining({
      sessionId: row.id,
      kind: 'session_canceled',
      actor: 'buyer',
      payload: { reason: 'buyer', fromStatus: status },
    })])
    expect(mockEmitCheckoutEvent).toHaveBeenCalledTimes(1)
    expect(mockEmitCheckoutEvent).toHaveBeenCalledWith('checkout.session.cancelled', {
      sessionId: row.id,
      ...scope,
      cartId: CART_ID,
      reason: 'buyer',
    })
  })

  it.each(['submitting', 'awaiting_payment', 'completed', 'failed', 'canceled', 'expired'])(
    'answers 409 session_not_open for a %s session',
    async (status) => {
      const row = seedSession({ status })
      await expect(cancelSessionCommand.execute({ sessionId: row.id, ...scope, reason: 'merchant' }, makeCtx(makeEm())))
        .rejects.toEqual(httpError(409, 'session_not_open'))
      expect(row.status).toBe(status)
      expect(mockEmitCheckoutEvent).not.toHaveBeenCalled()
    },
  )

  it('answers 409 session_not_open and emits nothing when it loses the status CAS', async () => {
    const row = seedSession({ status: 'open' })
    const em = makeEm()
    const realUpdate = em.nativeUpdate
    em.nativeUpdate = jest.fn(async (...args: [unknown, Row, Row]) => {
      row.status = 'submitting'
      return realUpdate(...args)
    })

    await expect(cancelSessionCommand.execute({ sessionId: row.id, ...scope, reason: 'buyer' }, makeCtx(em)))
      .rejects.toEqual(httpError(409, 'session_not_open'))
    expect(row.status).toBe('submitting')
    expect(events).toEqual([])
    expect(mockEmitCheckoutEvent).not.toHaveBeenCalled()
  })

  it('answers 404 for a session of another tenant or organization', async () => {
    const otherTenant = seedSession({ status: 'open', tenantId: 'tenant-2' })
    const otherOrganization = seedSession({ status: 'open', organizationId: 'org-2' })

    for (const row of [otherTenant, otherOrganization]) {
      await expect(cancelSessionCommand.execute({ sessionId: row.id, ...scope, reason: 'buyer' }, makeCtx(makeEm())))
        .rejects.toEqual(httpError(404))
      expect(row.status).toBe('open')
    }
    expect(mockEmitCheckoutEvent).not.toHaveBeenCalled()
  })

  it('cancels nothing when the optimistic lock refuses a stale token', async () => {
    const row = seedSession({ status: 'open' })
    mockEnforceOptimisticLock.mockRejectedValueOnce(Object.assign(new Error('conflict'), { status: 409 }))

    await expect(cancelSessionCommand.execute({ sessionId: row.id, ...scope, reason: 'buyer' }, makeCtx(makeEm())))
      .rejects.toEqual(expect.objectContaining({ status: 409 }))
    expect(row.status).toBe('open')
    expect(events).toEqual([])
    expect(mockEmitCheckoutEvent).not.toHaveBeenCalled()
  })

  it('records the merchant as the actor of a merchant cancel', async () => {
    const row = seedSession({ status: 'open' })
    await cancelSessionCommand.execute({ sessionId: row.id, ...scope, reason: 'merchant' }, makeCtx(makeEm()))
    expect(events[0]).toEqual(expect.objectContaining({ actor: 'merchant', payload: { reason: 'merchant', fromStatus: 'open' } }))
  })
})

describe('session commands registration', () => {
  it('registers create, update and cancel as non-undoable commands', () => {
    expect([createSessionCommand, updateSessionCommand, cancelSessionCommand].map((command) => [command.id, command.isUndoable]))
      .toEqual([
        ['checkout.session.create', false],
        ['checkout.session.update', false],
        ['checkout.session.cancel', false],
      ])
  })
})
