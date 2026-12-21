const mockNotify = jest.fn(async (..._args: unknown[]) => {})
const mockSendRequested = jest.fn(async (..._args: unknown[]) => {})
const mockGetApproval = jest.fn(async (..._args: unknown[]) => ({ status: 'pending' }) as { status: string } | null)

jest.mock('../../lib/approvalNotifications', () => ({
  notifyMerchantDecidersOfApprovalRequested: (...args: unknown[]) => mockNotify(...args),
}))
jest.mock('../../lib/approvalEmails', () => ({
  sendApprovalRequestedBuyerEmails: (...args: unknown[]) => mockSendRequested(...args),
}))

import handle, { metadata } from '../approval-requested-notification'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const APPROVAL_ID = '44444444-4444-4444-8444-444444444444'
const COMPANY_ID = '55555555-5555-4555-8555-555555555555'
const REQUESTER_ID = '66666666-6666-4666-8666-666666666666'

const forkedEm = { forked: true }
const factory = jest.fn((_em: unknown) => ({ getApproval: mockGetApproval }))
const ctx = {
  tenantId: TENANT_ID,
  organizationId: ORG_ID,
  resolve: jest.fn((name: string) => {
    if (name === 'em') return { fork: () => forkedEm }
    if (name === 'customerPurchaseApprovalServiceFactory') return factory
    throw new Error(`unexpected resolve: ${name}`)
  }),
}

function payloadFor(approvalPolicy: 'buyer' | 'merchant' | 'both') {
  return {
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    recipientUserIds: [REQUESTER_ID],
    approvalId: APPROVAL_ID,
    customerId: COMPANY_ID,
    subjectType: 'cart',
    subjectId: 'cart-1',
    amountGross: { amount: '500', currencyCode: 'USD', currencyDecimalPlaces: 2 },
    approvalPolicy,
    status: 'pending',
    buyerDecision: 'pending',
    merchantDecision: 'pending',
    requestedBy: { actorType: 'customer_user', actorId: REQUESTER_ID },
  }
}

describe('approval-requested-notification subscriber', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetApproval.mockResolvedValue({ status: 'pending' })
  })

  it('is a persistent subscriber of customer_groups.approval.requested', () => {
    expect(metadata).toEqual({
      event: 'customer_groups.approval.requested',
      persistent: true,
      id: 'customer_groups:approval-requested-notification',
    })
  })

  it('policy merchant notifies staff in-app only', async () => {
    await handle(payloadFor('merchant'), ctx)
    expect(mockNotify).toHaveBeenCalledWith(ctx, { tenantId: TENANT_ID, organizationId: ORG_ID }, {
      approvalId: APPROVAL_ID,
      customerId: COMPANY_ID,
      amountGross: { amount: '500', currencyCode: 'USD', currencyDecimalPlaces: 2 },
    })
    expect(mockSendRequested).not.toHaveBeenCalled()
  })

  it('policy buyer e-mails only', async () => {
    await handle(payloadFor('buyer'), ctx)
    expect(mockNotify).not.toHaveBeenCalled()
    expect(mockSendRequested).toHaveBeenCalledWith(forkedEm, ctx, expect.objectContaining({ approvalId: APPROVAL_ID, approvalPolicy: 'buyer' }))
  })

  it('policy both runs both channels and resolves on success', async () => {
    await expect(handle(payloadFor('both'), ctx)).resolves.toBeUndefined()
    expect(mockNotify).toHaveBeenCalledTimes(1)
    expect(mockSendRequested).toHaveBeenCalledTimes(1)
    expect(factory).toHaveBeenCalledWith(forkedEm)
    expect(mockGetApproval).toHaveBeenCalledWith({ scope: { tenantId: TENANT_ID, organizationId: ORG_ID }, approvalId: APPROVAL_ID })
  })

  it('runs each channel even when the other throws, then rethrows one AggregateError', async () => {
    mockNotify.mockRejectedValueOnce(new Error('in-app failed'))
    mockSendRequested.mockRejectedValueOnce(new Error('e-mail failed'))
    const caught = await handle(payloadFor('both'), ctx).then(() => null, (error: unknown) => error)
    expect(mockNotify).toHaveBeenCalledTimes(1)
    expect(mockSendRequested).toHaveBeenCalledTimes(1)
    expect(caught).toBeInstanceOf(AggregateError)
    expect((caught as AggregateError).errors.map((error: Error) => error.message)).toEqual(['in-app failed', 'e-mail failed'])
  })

  it('still e-mails when only the in-app channel throws', async () => {
    mockNotify.mockRejectedValueOnce(new Error('in-app failed'))
    await expect(handle(payloadFor('both'), ctx)).rejects.toBeInstanceOf(AggregateError)
    expect(mockSendRequested).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['withdrawn', { status: 'withdrawn' }],
    ['approved', { status: 'approved' }],
    ['rejected', { status: 'rejected' }],
    ['derived-expired', { status: 'expired' }],
    ['not found', null],
  ])('sends nothing when the request is %s by the time the handler runs', async (_label, approval) => {
    mockGetApproval.mockResolvedValueOnce(approval)
    await handle(payloadFor('both'), ctx)
    expect(mockNotify).not.toHaveBeenCalled()
    expect(mockSendRequested).not.toHaveBeenCalled()
  })

  it('skips an incomplete payload without reading the request', async () => {
    const { customerId: _customerId, ...incomplete } = payloadFor('both')
    await handle(incomplete, ctx)
    expect(mockGetApproval).not.toHaveBeenCalled()
    expect(mockNotify).not.toHaveBeenCalled()
  })
})
