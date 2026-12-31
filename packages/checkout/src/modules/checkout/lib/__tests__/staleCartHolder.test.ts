const mockReadView = jest.fn()
jest.mock('../cartCheckoutView', () => ({
  readCartCheckoutView: (...args: unknown[]) => mockReadView(...args),
}))
const mockFindOne = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOne(...args),
}))

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { CheckoutSessionEvent } from '../../data/entities'
import type { CartCheckoutView } from '../cartCheckoutView'
import { isStaleCartHolder, releaseStaleCartHolder } from '../staleCartHolder'

const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }

function lockedView(overrides: Partial<CartCheckoutView> = {}): CartCheckoutView {
  return {
    status: 'locked',
    checkoutSessionId: 'holder-1',
    checkoutAttempt: 2,
    lockExpiresAt: '2026-12-31T12:30:00.000Z',
    channel: 'api',
    storeId: null,
    salesChannelId: 'channel-1',
    currencyCode: 'EUR',
    locale: 'en',
    customerId: null,
    customerUserId: null,
    companyId: null,
    approvalId: null,
    updatedAt: '2026-12-31T12:00:00.000Z',
    totals: {},
    ...overrides,
  }
}

function makeContainer(unlock: jest.Mock) {
  const em = {
    fork: () => em,
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
  }
  const registrations: Record<string, unknown> = { em, cartService: { unlock } }
  return { em, container: { resolve: (name: string) => registrations[name] } }
}

describe('isStaleCartHolder (§6 item 2)', () => {
  const holder = (overrides: Record<string, unknown>) => ({
    status: 'submitting', submitAttempt: 2, submitProgress: 'locked', failureCode: null, ...overrides,
  }) as never

  it.each([
    ['another attempt of the session', { submitAttempt: 3 }],
    ['open (reopened)', { status: 'open', submitProgress: null }],
    ['awaiting_approval', { status: 'awaiting_approval', submitProgress: null }],
    ['canceled', { status: 'canceled' }],
    ['expired', { status: 'expired' }],
    ['failed at compensated', { status: 'failed', submitProgress: 'compensated' }],
    ['completed at cart_converted', { status: 'completed', submitProgress: 'cart_converted' }],
    ['completed with cart_conversion_lost', { status: 'completed', submitProgress: 'order_confirmed', failureCode: 'cart_conversion_lost' }],
  ])('is stale: %s', (_label, overrides) => {
    expect(isStaleCartHolder(holder(overrides), 2)).toBe(true)
  })

  it.each([
    ['a live submit', {}],
    ['awaiting_payment', { status: 'awaiting_payment', submitProgress: 'payment_initiated' }],
    ['failed at compensating', { status: 'failed', submitProgress: 'compensating' }],
    ['completed at order_confirmed with no failure code', { status: 'completed', submitProgress: 'order_confirmed' }],
  ])('keeps the lock: %s', (_label, overrides) => {
    expect(isStaleCartHolder(holder(overrides), 2)).toBe(false)
  })
})

describe('releaseStaleCartHolder', () => {
  beforeEach(() => {
    mockReadView.mockReset()
    mockFindOne.mockReset()
  })

  it('releases a stale holder with its own pair, records recovery and returns the fresh view', async () => {
    const unlock = jest.fn(async () => ({}))
    const { em, container } = makeContainer(unlock)
    mockFindOne.mockResolvedValue({ id: 'holder-1', status: 'open', submitAttempt: 2, submitProgress: null, failureCode: null })
    mockReadView.mockResolvedValue(lockedView({ status: 'active', checkoutSessionId: null, checkoutAttempt: null }))

    const result = await releaseStaleCartHolder(container, { cartId: 'cart-1', view: lockedView() }, scope)

    expect(unlock).toHaveBeenCalledWith({ cartId: 'cart-1', ...scope, checkoutSessionId: 'holder-1', checkoutAttempt: 2 })
    expect(em.create).toHaveBeenCalledWith(CheckoutSessionEvent, expect.objectContaining({
      sessionId: 'holder-1',
      kind: 'recovery',
      payload: { reason: 'stale_holder', holderSessionId: 'holder-1', holderAttempt: 2, status: 'open' },
    }))
    expect(result.status).toBe('active')
  })

  it('treats the unlock 404 as already released', async () => {
    const unlock = jest.fn(async () => { throw new CrudHttpError(404, { error: 'not found' }) })
    const { em, container } = makeContainer(unlock)
    mockFindOne.mockResolvedValue({ status: 'expired', submitAttempt: 2, submitProgress: null, failureCode: null })
    mockReadView.mockResolvedValue(lockedView({ status: 'active' }))
    await releaseStaleCartHolder(container, { cartId: 'cart-1', view: lockedView() }, scope)
    expect(em.create).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['failed at compensating', { status: 'failed', submitAttempt: 2, submitProgress: 'compensating', failureCode: 'totals_mismatch' }],
    ['completed at order_confirmed', { status: 'completed', submitAttempt: 2, submitProgress: 'order_confirmed', failureCode: null }],
  ])('never releases a holder %s', async (_label, holder) => {
    const unlock = jest.fn()
    const { container } = makeContainer(unlock)
    mockFindOne.mockResolvedValue(holder)
    const view = lockedView()
    await expect(releaseStaleCartHolder(container, { cartId: 'cart-1', view }, scope)).resolves.toBe(view)
    expect(unlock).not.toHaveBeenCalled()
  })

  it('leaves an unlocked cart, a lock without an attempt and an unknown holder alone', async () => {
    const unlock = jest.fn()
    const { container } = makeContainer(unlock)
    mockFindOne.mockResolvedValue(null)
    await releaseStaleCartHolder(container, { cartId: 'cart-1', view: lockedView({ status: 'active' }) }, scope)
    await releaseStaleCartHolder(container, { cartId: 'cart-1', view: lockedView({ checkoutAttempt: null }) }, scope)
    await releaseStaleCartHolder(container, { cartId: 'cart-1', view: lockedView() }, scope)
    expect(unlock).not.toHaveBeenCalled()
    expect(mockFindOne).toHaveBeenCalledTimes(1)
  })
})
