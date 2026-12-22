const mockSendDecided = jest.fn(async (..._args: unknown[]) => {})
const mockReportTelemetryError = jest.fn()

jest.mock('../approvalEmails', () => ({
  sendApprovalDecidedRequesterEmail: (...args: unknown[]) => mockSendDecided(...args),
}))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => mockReportTelemetryError(...args),
}))

import { createApprovalDecidedHandler } from '../approvalDecidedSubscriberHandler'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_ORG_ID = '33333333-3333-4333-8333-333333333333'
const APPROVAL_ID = '44444444-4444-4444-8444-444444444444'
const COMPANY_ID = '55555555-5555-4555-8555-555555555555'
const REQUESTER_ID = '66666666-6666-4666-8666-666666666666'

const forkedEm = { forked: true }
const ctx = {
  tenantId: TENANT_ID,
  organizationId: ORG_ID,
  resolve: jest.fn((name: string) => (name === 'em' ? { fork: () => forkedEm } : undefined)),
}

const payload = {
  tenantId: TENANT_ID,
  organizationId: ORG_ID,
  recipientUserIds: [REQUESTER_ID],
  approvalId: APPROVAL_ID,
  customerId: COMPANY_ID,
  subjectType: 'cart',
  subjectId: 'cart-1',
  amountGross: { amount: '179.9982', currencyCode: 'EUR', currencyDecimalPlaces: 2 },
  approvalPolicy: 'buyer',
  status: 'approved',
  buyerDecision: 'approved',
  merchantDecision: 'not_required',
  requestedBy: { actorType: 'customer_user', actorId: REQUESTER_ID },
}

describe('createApprovalDecidedHandler', () => {
  beforeEach(() => jest.clearAllMocks())

  it.each(['approved', 'rejected', 'expired'] as const)('binds status %s per instance and passes a forked em with the ctx scope', async (status) => {
    await createApprovalDecidedHandler(status)(payload, ctx)
    expect(mockSendDecided).toHaveBeenCalledWith(forkedEm, ctx, {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      approvalId: APPROVAL_ID,
      customerId: COMPANY_ID,
      amountGross: payload.amountGross,
      approvalPolicy: 'buyer',
      requestedBy: { actorType: 'customer_user', actorId: REQUESTER_ID },
    }, status)
  })

  it('skips an incomplete payload or a ctx without scope', async () => {
    const { approvalId: _approvalId, ...incomplete } = payload
    await createApprovalDecidedHandler('approved')(incomplete, ctx)
    await createApprovalDecidedHandler('approved')(payload, { resolve: ctx.resolve })
    expect(mockSendDecided).not.toHaveBeenCalled()
  })

  it('skips a malformed amountGross', async () => {
    await createApprovalDecidedHandler('approved')({ ...payload, amountGross: '500.00' }, ctx)
    await createApprovalDecidedHandler('approved')({ ...payload, amountGross: { amount: 'abc', currencyCode: 'EUR', currencyDecimalPlaces: 2 } }, ctx)
    expect(mockSendDecided).not.toHaveBeenCalled()
  })

  it('skips and reports a payload scope that differs from ctx', async () => {
    await createApprovalDecidedHandler('approved')({ ...payload, organizationId: OTHER_ORG_ID }, ctx)
    expect(mockSendDecided).not.toHaveBeenCalled()
    expect(mockReportTelemetryError).toHaveBeenCalledWith(expect.any(Error), {
      module: 'customer_groups',
      code: 'customer_groups.approval_event_scope_mismatch',
      attributes: { tenantId: TENANT_ID, organizationId: ORG_ID, approvalId: APPROVAL_ID },
    })
  })

  it('rethrows a send failure so the bus redelivers', async () => {
    mockSendDecided.mockRejectedValueOnce(new Error('smtp down'))
    await expect(createApprovalDecidedHandler('rejected')(payload, ctx)).rejects.toThrow('smtp down')
  })
})
