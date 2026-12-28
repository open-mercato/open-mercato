type FakeRow = Record<string, any>

const trace: string[] = []
const lockState = { held: false }

jest.mock('../../events', () => ({
  emitCartEvent: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  emitCrudSideEffects: jest.fn(async () => undefined),
}))

const lockTimeouts = { remaining: 0 }

class TestLockTimeoutError extends Error {}

jest.mock('../../lib/lineMutationLock', () => ({
  isCartLineMutationLockTimeoutError: (error: unknown) => error instanceof TestLockTimeoutError,
  withCartLineMutationLock: jest.fn(async (_em: unknown, _ids: unknown, phases: Array<() => Promise<void>>) => {
    if (lockTimeouts.remaining > 0) {
      lockTimeouts.remaining -= 1
      trace.push('lock:timeout')
      throw new TestLockTimeoutError('[test] cart lock wait deadline exceeded')
    }
    lockState.held = true
    trace.push('lock:enter')
    try {
      for (const phase of phases) await phase()
      trace.push('lock:commit')
    } finally {
      lockState.held = false
      trace.push('lock:exit')
    }
  }),
}))

jest.mock('../../lib/cartActivity', () => ({
  recordBasketMutationActivity: jest.fn(async (_em: unknown, cart: FakeRow) => {
    if (cart.status === 'abandoned') {
      cart.status = 'active'
      cart.resolvedAt = null
    }
  }),
}))

let seededCart: FakeRow | null = null

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async (_em: unknown, _entity: unknown, where: Record<string, unknown>) => {
    if (!seededCart) return null
    const matches = Object.entries(where).every(([key, value]) => seededCart![key] === value)
    return matches ? seededCart : null
  }),
}))

import { asValue, createContainer, InjectionMode } from 'awilix'
import type { AwilixContainer } from 'awilix'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createMoney, restoreMoney } from '@open-mercato/shared/lib/money'
import { serializeMoney } from '@open-mercato/shared/lib/money/serialization'
import { registerTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { emitCartEvent } from '../../events'
import { requestApprovalCommand } from '../approval'
import type { CartRequestApprovalInput, CartRequestApprovalResult } from '../approval'

const TENANT_ID = 'tenant-apr-1'
const ORG_ID = 'org-apr-1'
const CART_ID = 'cart-apr-1'
const USER_ID = 'user-apr-1'
const COMPANY_ID = 'company-apr-1'
const PERSON_ID = 'person-apr-1'
const SCOPE = { tenantId: TENANT_ID, organizationId: ORG_ID }
const USD = restoreMoney({ amount: '0', currencyCode: 'USD', currencyDecimalPlaces: 2 }).currency
const REQUESTER = { actorType: 'customer_user', actorId: USER_ID, customerEntityId: PERSON_ID }

const emitCartEventMock = emitCartEvent as jest.Mock
const emitCrudSideEffectsMock = emitCrudSideEffects as jest.Mock

type ApprovalRow = { id: string; status: string; amountGross: ReturnType<typeof createMoney>; subjectType: string; subjectId: string; customerId: string }

function approvalRow(overrides: Partial<ApprovalRow> = {}): ApprovalRow {
  return {
    id: 'approval-1',
    status: 'pending',
    amountGross: createMoney('150.00', USD),
    subjectType: 'cart',
    subjectId: CART_ID,
    customerId: COMPANY_ID,
    ...overrides,
  }
}

function serviceError(code: string) {
  return { name: 'CustomerPurchaseApprovalServiceError', code, message: code }
}

function cartFixture(overrides: FakeRow = {}): FakeRow {
  return {
    id: CART_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    kind: 'basket',
    status: 'active',
    currencyCode: 'USD',
    customerId: PERSON_ID,
    customerIds: [PERSON_ID, COMPANY_ID],
    customerUserId: USER_ID,
    checkoutSessionId: null,
    totals: { grandTotalGrossAmount: 150, grandTotalGrossAmountExact: '150.00' },
    requiresApproval: true,
    approvalId: null,
    awaitingApprovalSince: null,
    updatedAt: new Date('2026-12-01T00:00:00.000Z'),
    ...overrides,
  }
}

type Harness = {
  container: AwilixContainer
  service: {
    getApproval: jest.Mock
    requestApproval: jest.Mock
    withdrawApproval: jest.Mock
  }
  factoryReader: { getApproval: jest.Mock }
  onRefresh: (count: number, cart: FakeRow) => void
}

function buildHarness(options: {
  threshold?: number | null
  current?: ApprovalRow | null
  requested?: { approval: ApprovalRow; created: boolean }
  register?: { approvalService?: boolean; factory?: boolean }
} = {}): Harness {
  const harness = {} as Harness
  harness.onRefresh = () => {}
  let refreshCount = 0
  const em = {
    fork: () => em,
    refresh: jest.fn(async (cart: FakeRow) => {
      refreshCount += 1
      harness.onRefresh(refreshCount, cart)
      return cart
    }),
  }
  const assertUnlocked = (name: string) => {
    trace.push(`service:${name}`)
    if (lockState.held) throw new Error(`[test] request-root ${name} called under the cart lock`)
  }
  harness.service = {
    getApproval: jest.fn(async () => {
      assertUnlocked('getApproval')
      return options.current ?? null
    }),
    requestApproval: jest.fn(async () => {
      assertUnlocked('requestApproval')
      return options.requested ?? { approval: approvalRow({ id: 'approval-new' }), created: true }
    }),
    withdrawApproval: jest.fn(async () => {
      assertUnlocked('withdrawApproval')
      return {}
    }),
  }
  harness.factoryReader = {
    getApproval: jest.fn(async () => {
      trace.push('factory:getApproval')
      return options.current ?? null
    }),
  }
  const threshold = options.threshold === undefined ? 100 : options.threshold
  const container = createContainer({ injectionMode: InjectionMode.PROXY })
  container.register({
    em: asValue(em),
    dataEngine: asValue({}),
    currencyPrecisionService: asValue({
      getCurrency: async ({ code }: { code: string }) => ({ code, decimalPlaces: 2, symbol: null }),
      getDecimalPlaces: async () => 2,
    }),
    customerGroupsService: asValue({
      resolveTerms: async () => ({ approvalRequiredAbove: threshold, termsCurrencyCode: 'USD' }),
    }),
  })
  if (options.register?.approvalService !== false) {
    container.register({ customerPurchaseApprovalService: asValue(harness.service) })
  }
  if (options.register?.factory !== false) {
    container.register({ customerPurchaseApprovalServiceFactory: asValue(() => harness.factoryReader) })
  }
  harness.container = container
  return harness
}

async function run(harness: Harness, input: Partial<CartRequestApprovalInput> = {}): Promise<CartRequestApprovalResult> {
  const ctx = { container: harness.container } as unknown as CommandRuntimeContext
  return requestApprovalCommand.execute(
    { cartId: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID, ...input },
    ctx,
  ) as Promise<CartRequestApprovalResult>
}

async function expectHttpError(promise: Promise<unknown>, status: number, code: string) {
  const error = await promise.then(
    () => null,
    (err: unknown) => err,
  )
  expect(isCrudHttpError(error)).toBe(true)
  const http = error as { status: number; body: Record<string, unknown> }
  expect(http.status).toBe(status)
  expect(http.body.code).toBe(code)
  return http
}

beforeEach(() => {
  trace.length = 0
  lockState.held = false
  lockTimeouts.remaining = 0
  seededCart = cartFixture()
  emitCartEventMock.mockClear()
  emitCrudSideEffectsMock.mockClear()
})

describe('cart.approval.request', () => {
  it('is registered as a non-undoable command', () => {
    expect(requestApprovalCommand.id).toBe('cart.approval.request')
    expect(requestApprovalCommand.isUndoable).toBe(false)
  })

  it('answers 503 approval_service_unavailable before any lock', async () => {
    const harness = buildHarness({ register: { approvalService: false } })
    await expectHttpError(run(harness), 503, 'approval_service_unavailable')
    expect(trace).toEqual([])
  })

  it('requests approval between the two locked steps and links it under the lock', async () => {
    const harness = buildHarness()
    const result = await run(harness)

    expect(result).toMatchObject({ approvalId: 'approval-new', created: true })
    expect(result.cart.approvalId).toBe('approval-new')
    expect(result.cart.awaitingApprovalSince).toBeInstanceOf(Date)
    expect(seededCart!.approvalId).toBe('approval-new')
    expect(trace).toEqual([
      'lock:enter',
      'lock:commit',
      'lock:exit',
      'service:requestApproval',
      'lock:enter',
      'factory:getApproval',
      'lock:commit',
      'lock:exit',
    ])
    expect(harness.service.requestApproval).toHaveBeenCalledWith({
      scope: SCOPE,
      buyer: { customerIds: [PERSON_ID, COMPANY_ID] },
      requestedBy: REQUESTER,
      subjectType: 'cart',
      subjectId: CART_ID,
      amountGross: expect.anything(),
    })
    const request = harness.service.requestApproval.mock.calls[0][0]
    expect(serializeMoney(request.amountGross)).toEqual({ amount: '150', currencyCode: 'USD' })
    expect(request.amountGross.currency.decimalPlaces).toBe(2)
    expect(request).not.toHaveProperty('currencyCode')
    expect(emitCrudSideEffectsMock).toHaveBeenCalledTimes(1)
  })

  it('emits cart.approval.requested with the §11 payload only when created', async () => {
    const harness = buildHarness()
    await run(harness)
    expect(emitCartEventMock).toHaveBeenCalledTimes(1)
    expect(emitCartEventMock).toHaveBeenCalledWith(
      'cart.approval.requested',
      {
        cartId: CART_ID,
        approvalId: 'approval-new',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        customerId: COMPANY_ID,
        customerUserId: USER_ID,
        amountGross: '150',
        currencyCode: 'USD',
      },
      expect.objectContaining({ tenantId: TENANT_ID, organizationId: ORG_ID }),
    )

    emitCartEventMock.mockClear()
    seededCart = cartFixture()
    const existing = buildHarness({ requested: { approval: approvalRow({ id: 'approval-existing' }), created: false } })
    const result = await run(existing)
    expect(result).toMatchObject({ approvalId: 'approval-existing', created: false })
    expect(emitCartEventMock).not.toHaveBeenCalled()
  })

  it('answers 423 cart_locked for a locked cart', async () => {
    seededCart = cartFixture({ status: 'locked', checkoutSessionId: 'session-1' })
    const harness = buildHarness()
    const error = await expectHttpError(run(harness), 423, 'cart_locked')
    expect(error.body.checkoutSessionId).toBe('session-1')
    expect(harness.service.requestApproval).not.toHaveBeenCalled()
  })

  it.each(['merged', 'expired', 'converted'])('answers 409 cart_not_active for a %s cart', async (status) => {
    seededCart = cartFixture({ status })
    const harness = buildHarness()
    const error = await expectHttpError(run(harness), 409, 'cart_not_active')
    expect(error.body.status).toBe(status)
  })

  it('reactivates an abandoned basket and requests approval', async () => {
    seededCart = cartFixture({ status: 'abandoned' })
    const harness = buildHarness()
    const result = await run(harness)
    expect(result.created).toBe(true)
    expect(seededCart!.status).toBe('active')
  })

  it('answers 409 approval_requires_identified_buyer for a guest basket', async () => {
    seededCart = cartFixture({ customerUserId: null, customerId: null, customerIds: [] })
    const harness = buildHarness()
    await expectHttpError(run(harness), 409, 'approval_requires_identified_buyer')
  })

  it('answers the uniform 404 for another buyer session', async () => {
    const harness = buildHarness()
    await expect(
      run(harness, { routeContext: { customerUserId: 'someone-else' } as CartRequestApprovalInput['routeContext'] }),
    ).rejects.toMatchObject({ status: 404 })
  })

  it('answers 409 approval_not_required under the threshold', async () => {
    const harness = buildHarness({ threshold: 500 })
    await expectHttpError(run(harness), 409, 'approval_not_required')
    expect(harness.service.requestApproval).not.toHaveBeenCalled()
  })

  it('answers 409 approval_not_required when the current approval already qualifies', async () => {
    seededCart = cartFixture({ approvalId: 'approval-1' })
    const harness = buildHarness({ current: approvalRow({ status: 'approved' }) })
    await expectHttpError(run(harness), 409, 'approval_not_required')
    expect(harness.factoryReader.getApproval).toHaveBeenCalledWith({ scope: SCOPE, approvalId: 'approval-1' })
    expect(harness.service.getApproval).not.toHaveBeenCalled()
  })

  it('returns a covering pending approval with created false, no write and no event', async () => {
    seededCart = cartFixture({ approvalId: 'approval-1', awaitingApprovalSince: new Date('2026-12-20T00:00:00.000Z') })
    const harness = buildHarness({ current: approvalRow() })
    const result = await run(harness)
    expect(result).toMatchObject({ approvalId: 'approval-1', created: false })
    expect(harness.service.requestApproval).not.toHaveBeenCalled()
    expect(harness.service.withdrawApproval).not.toHaveBeenCalled()
    expect(emitCartEventMock).not.toHaveBeenCalled()
    expect(emitCrudSideEffectsMock).not.toHaveBeenCalled()
    expect(trace.filter((entry) => entry === 'lock:enter')).toHaveLength(1)
  })

  it('ignores an approval of another subject', async () => {
    seededCart = cartFixture({ approvalId: 'approval-foreign' })
    const harness = buildHarness({ current: approvalRow({ id: 'approval-foreign', status: 'approved', subjectId: 'other-cart' }) })
    const result = await run(harness)
    expect(result.created).toBe(true)
    expect(harness.service.withdrawApproval).not.toHaveBeenCalled()
  })

  it('withdraws a non-covering pending approval as the requester, then requests a new one', async () => {
    seededCart = cartFixture({ approvalId: 'approval-1' })
    const harness = buildHarness({ current: approvalRow({ amountGross: createMoney('90.00', USD) }) })
    const result = await run(harness)
    expect(harness.service.withdrawApproval).toHaveBeenCalledWith({ scope: SCOPE, approvalId: 'approval-1', actor: REQUESTER })
    expect(trace.indexOf('service:withdrawApproval')).toBeLessThan(trace.indexOf('service:requestApproval'))
    expect(result).toMatchObject({ approvalId: 'approval-new', created: true })
  })

  it('counts approval_not_pending on that withdrawal as settled', async () => {
    seededCart = cartFixture({ approvalId: 'approval-1' })
    const harness = buildHarness({ current: approvalRow({ amountGross: createMoney('90.00', USD) }) })
    harness.service.withdrawApproval.mockImplementationOnce(async () => Promise.reject(serviceError('approval_not_pending')))
    await expect(run(harness)).resolves.toMatchObject({ created: true })
  })

  it('propagates any other withdrawal failure without requesting', async () => {
    seededCart = cartFixture({ approvalId: 'approval-1' })
    const harness = buildHarness({ current: approvalRow({ amountGross: createMoney('90.00', USD) }) })
    harness.service.withdrawApproval.mockImplementationOnce(async () => Promise.reject(new Error('db down')))
    await expect(run(harness)).rejects.toThrow('db down')
    expect(harness.service.requestApproval).not.toHaveBeenCalled()
  })

  it('maps invalid_buyer, recognised by shape, to 409 approval_requires_company_buyer', async () => {
    const harness = buildHarness()
    harness.service.requestApproval.mockImplementationOnce(async () => Promise.reject(serviceError('invalid_buyer')))
    await expectHttpError(run(harness), 409, 'approval_requires_company_buyer')
    expect(seededCart!.approvalId).toBeNull()
  })

  it.each([
    ['locked', 423, 'cart_locked'],
    ['merged', 409, 'cart_not_active'],
  ])('writes nothing and withdraws the new approval when step 2 finds the cart %s', async (status, httpStatus, code) => {
    const harness = buildHarness()
    harness.onRefresh = (count, cart) => {
      if (count === 2) cart.status = status
    }
    await expectHttpError(run(harness), httpStatus, code)
    expect(seededCart!.approvalId).toBeNull()
    expect(seededCart!.awaitingApprovalSince).toBeNull()
    expect(harness.service.withdrawApproval).toHaveBeenCalledWith({ scope: SCOPE, approvalId: 'approval-new', actor: REQUESTER })
    expect(trace.indexOf('service:withdrawApproval')).toBeGreaterThan(trace.lastIndexOf('lock:exit'))
    expect(emitCartEventMock).not.toHaveBeenCalled()
  })

  it('withdraws the new approval when step 2 times out waiting for the cart lock', async () => {
    const harness = buildHarness()
    harness.service.requestApproval.mockImplementationOnce(async () => {
      trace.push('service:requestApproval')
      lockTimeouts.remaining = 1
      return { approval: approvalRow({ id: 'approval-new' }), created: true }
    })
    await expect(run(harness)).rejects.toBeInstanceOf(TestLockTimeoutError)
    expect(seededCart!.approvalId).toBeNull()
    expect(harness.service.withdrawApproval).toHaveBeenCalledWith({ scope: SCOPE, approvalId: 'approval-new', actor: REQUESTER })
    expect(trace.indexOf('service:withdrawApproval')).toBeGreaterThan(trace.indexOf('lock:timeout'))
    expect(emitCartEventMock).not.toHaveBeenCalled()
  })

  it('links an approval decided before step 2 without marking the basket as awaiting', async () => {
    const harness = buildHarness()
    harness.factoryReader.getApproval.mockImplementation(async ({ approvalId }: { approvalId: string }) => {
      trace.push('factory:getApproval')
      return approvalId === 'approval-new' ? approvalRow({ id: 'approval-new', status: 'approved' }) : null
    })
    const result = await run(harness)
    expect(result.approvalId).toBe('approval-new')
    expect(seededCart!.approvalId).toBe('approval-new')
    expect(seededCart!.awaitingApprovalSince).toBeNull()
  })

  it('keeps the awaiting flag when the linked approval is still pending under the lock', async () => {
    const harness = buildHarness()
    harness.factoryReader.getApproval.mockImplementation(async ({ approvalId }: { approvalId: string }) =>
      approvalId === 'approval-new' ? approvalRow({ id: 'approval-new' }) : null,
    )
    await run(harness)
    expect(seededCart!.awaitingApprovalSince).toBeInstanceOf(Date)
  })

  it('does not withdraw an approval it did not create when step 2 refuses', async () => {
    const harness = buildHarness({ requested: { approval: approvalRow({ id: 'approval-existing' }), created: false } })
    harness.onRefresh = (count, cart) => {
      if (count === 2) cart.status = 'merged'
    }
    await expectHttpError(run(harness), 409, 'cart_not_active')
    expect(harness.service.withdrawApproval).not.toHaveBeenCalled()
  })

  it('reports a failed withdrawal of the new approval and still answers the refusal', async () => {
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
      const harness = buildHarness()
      harness.onRefresh = (count, cart) => {
        if (count === 2) cart.status = 'locked'
      }
      harness.service.withdrawApproval.mockImplementationOnce(async () => Promise.reject(new Error('withdraw failed')))
      await expectHttpError(run(harness), 423, 'cart_locked')
      expect(reportError).toHaveBeenCalledWith(expect.any(Error), { module: 'cart', code: 'cart.requested_approval_withdraw_failed' })
    } finally {
      unregister()
    }
  })
})
