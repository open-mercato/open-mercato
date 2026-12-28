import { registerTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { Cart } from '../../data/entities'
import { CART_APPROVAL_SUBSCRIBER_FAILED, createCartApprovalDecidedHandler } from '../approvalDecidedSubscriber'
import handleApproved, { metadata as approvedMetadata } from '../../subscribers/approval-approved'
import handleRejected, { metadata as rejectedMetadata } from '../../subscribers/approval-rejected'
import handleExpired, { metadata as expiredMetadata } from '../../subscribers/approval-expired'
import handleWithdrawn, { metadata as withdrawnMetadata } from '../../subscribers/approval-withdrawn'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const CART_ID = '33333333-3333-4333-8333-333333333333'
const APPROVAL_ID = '44444444-4444-4444-8444-444444444444'

function payload(overrides: Record<string, unknown> = {}) {
  return {
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    approvalId: APPROVAL_ID,
    customerId: '55555555-5555-4555-8555-555555555555',
    subjectType: 'cart',
    subjectId: CART_ID,
    status: 'approved',
    amountGross: { amount: '100', currencyCode: 'USD', currencyDecimalPlaces: 2 },
    ...overrides,
  }
}

function subscriberContext(nativeUpdate: jest.Mock, scope: { tenantId?: string | null; organizationId?: string | null } = {}) {
  const forked = { nativeUpdate }
  const em = { fork: jest.fn(() => forked) }
  return {
    ctx: { resolve: <T,>(name: string) => (name === 'em' ? em : null) as T, tenantId: TENANT_ID, organizationId: ORG_ID, ...scope },
    em,
  }
}

const expectedWhere = {
  id: CART_ID,
  tenantId: TENANT_ID,
  organizationId: ORG_ID,
  approvalId: APPROVAL_ID,
  awaitingApprovalSince: { $ne: null },
}

describe.each([
  ['approved', handleApproved, approvedMetadata],
  ['rejected', handleRejected, rejectedMetadata],
  ['expired', handleExpired, expiredMetadata],
  ['withdrawn', handleWithdrawn, withdrawnMetadata],
] as const)('subscribers/approval-%s', (status, handler, metadata) => {
  it('subscribes persistently to the customer_groups decision event', () => {
    expect(metadata).toEqual({ event: `customer_groups.approval.${status}`, persistent: true, id: `cart:approval-${status}` })
  })

  it('clears only awaiting_approval_since on a forked em, scoped and matched on approval_id', async () => {
    const nativeUpdate = jest.fn(async () => 1)
    const { ctx, em } = subscriberContext(nativeUpdate)
    await handler(payload({ status }), ctx)
    expect(em.fork).toHaveBeenCalledTimes(1)
    expect(nativeUpdate).toHaveBeenCalledWith(Cart, expectedWhere, { awaitingApprovalSince: null, updatedAt: expect.any(Date) })
  })
})

describe('createCartApprovalDecidedHandler', () => {
  const handler = createCartApprovalDecidedHandler('cart:approval-test')

  it('ignores another subject type', async () => {
    const nativeUpdate = jest.fn(async () => 1)
    await handler(payload({ subjectType: 'quote' }), subscriberContext(nativeUpdate).ctx)
    expect(nativeUpdate).not.toHaveBeenCalled()
  })

  it.each([
    ['no payload', null],
    ['a missing approval id', { ...payload(), approvalId: undefined }],
    ['a missing subject id', { ...payload(), subjectId: undefined }],
    ['a missing tenant', { ...payload(), tenantId: undefined }],
    ['a missing organization', { ...payload(), organizationId: undefined }],
    ['a non-uuid subject id', payload({ subjectId: 'not-a-uuid' })],
  ])('returns on %s without a write', async (_label, value) => {
    const nativeUpdate = jest.fn(async () => 1)
    await expect(handler(value, subscriberContext(nativeUpdate).ctx)).resolves.toBeUndefined()
    expect(nativeUpdate).not.toHaveBeenCalled()
  })

  it('touches nothing for a payload outside the subscriber scope', async () => {
    const nativeUpdate = jest.fn(async () => 1)
    const otherTenant = '66666666-6666-4666-8666-666666666666'
    await handler(payload(), subscriberContext(nativeUpdate, { tenantId: otherTenant }).ctx)
    await handler(payload(), subscriberContext(nativeUpdate, { organizationId: otherTenant }).ctx)
    expect(nativeUpdate).not.toHaveBeenCalled()
  })

  it('treats 0 rows (a newer request, or the flag already clear) as a no-op', async () => {
    const nativeUpdate = jest.fn(async () => 0)
    await expect(handler(payload(), subscriberContext(nativeUpdate).ctx)).resolves.toBeUndefined()
    expect(nativeUpdate).toHaveBeenCalledTimes(1)
  })

  it('reports and rethrows a failed write so the persistent queue redelivers', async () => {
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
      const failure = new Error('connection lost')
      const nativeUpdate = jest.fn(async () => Promise.reject(failure))
      await expect(handler(payload(), subscriberContext(nativeUpdate).ctx)).rejects.toBe(failure)
      expect(reportError).toHaveBeenCalledWith(
        failure,
        expect.objectContaining({ module: 'cart', code: CART_APPROVAL_SUBSCRIBER_FAILED }),
      )
    } finally {
      unregister()
    }
  })
})
