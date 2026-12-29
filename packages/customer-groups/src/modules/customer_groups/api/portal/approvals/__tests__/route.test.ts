/** @jest-environment node */
import { restoreMoney } from '@open-mercato/shared/lib/money'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const COMPANY_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_COMPANY_ID = '99999999-9999-4999-8999-999999999999'
const USER_ID = '44444444-4444-4444-8444-444444444444'
const OTHER_USER_ID = '55555555-5555-4555-8555-555555555555'
const APPROVAL_ID = '66666666-6666-4666-8666-666666666666'
const NOW = new Date('2026-12-17T12:00:00.000Z')

const resolveContextMock = jest.fn()
const runRouteMutationGuardsMock = jest.fn()
const getApprovalMock = jest.fn()
const withdrawApprovalMock = jest.fn()
const runAfterSuccessMock = jest.fn(async () => {})

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: (...args: unknown[]) => runRouteMutationGuardsMock(...args),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({})),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))
jest.mock('../../../../lib/portalApprovalAuth', () => ({
  ...jest.requireActual('../../../../lib/portalApprovalAuth'),
  resolvePortalApprovalContext: (...args: unknown[]) => resolveContextMock(...args),
}))
jest.mock('../../../../services/customerPurchaseApprovalService', () => ({
  ...jest.requireActual('../../../../services/customerPurchaseApprovalService'),
  readDatabaseNow: jest.fn(async () => NOW),
}))

import { GET as listApprovals, metadata as listMetadata } from '../route'
import { GET as getApproval, metadata as detailMetadata } from '../[id]/route'
import { POST as withdraw, metadata as withdrawMetadata } from '../[id]/withdraw/route'
import { CustomerPurchaseApprovalServiceError } from '../../../../services/customerPurchaseApprovalService'

function view(overrides: Record<string, unknown> = {}) {
  return {
    id: APPROVAL_ID,
    customerId: COMPANY_ID,
    subjectType: 'cart',
    subjectId: '77777777-7777-4777-8777-777777777777',
    amountGross: restoreMoney({ amount: '10.5', currencyCode: 'EUR', currencyDecimalPlaces: 2 }),
    approvalPolicy: 'buyer',
    status: 'pending',
    requestedBy: { actorType: 'customer_user', actorId: USER_ID },
    buyer: { decision: 'pending', decidedBy: null, decidedAt: null, note: null },
    merchant: { decision: 'not_required', decidedBy: null, decidedAt: null, note: 'Credit risk' },
    withdrawnReason: null,
    decidedAt: null,
    expiresAt: '2026-12-31T00:00:00.000Z',
    createdAt: '2026-12-16T00:00:00.000Z',
    updatedAt: '2026-12-16T00:00:00.000Z',
    ...overrides,
  }
}

function portalContext(canDecide: boolean, em: unknown = {}) {
  return {
    auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID, customerEntityId: COMPANY_ID },
    principal: { tenantId: TENANT_ID, organizationId: ORG_ID, customerEntityId: COMPANY_ID, customerUserId: USER_ID, canDecide },
    em,
    approvalService: { getApproval: getApprovalMock, withdrawApproval: withdrawApprovalMock },
    container: {},
  }
}

function fakeEm(pendingIds: string[], otherIds: string[], rows: Array<Record<string, unknown>>) {
  const counts: unknown[] = []
  return {
    counts,
    count: jest.fn(async (_entity: unknown, where: unknown) => {
      counts.push(where)
      return counts.length === 1 ? pendingIds.length : otherIds.length
    }),
    find: jest.fn(async (_entity: unknown, where: Record<string, unknown>, options?: Record<string, unknown>) => {
      if (!options?.fields) return rows
      const parts = (where.$and as Record<string, unknown>[]) ?? []
      const source = parts.some((part) => part.status === 'pending' && 'expiresAt' in part) ? pendingIds : otherIds
      const offset = Number(options.offset ?? 0)
      return source.slice(offset, offset + Number(options.limit)).map((id) => ({ id }))
    }),
  }
}

function entityRow(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    customerId: COMPANY_ID,
    subjectType: 'cart',
    subjectId: id,
    amountGross: { amount: '10.5', currencyCode: 'EUR', currencyDecimalPlaces: 2 },
    approvalPolicy: 'buyer',
    status: 'pending',
    requestedByActorType: 'customer_user',
    requestedByActorId: USER_ID,
    buyerDecision: 'pending',
    merchantDecision: 'not_required',
    expiresAt: new Date('2026-12-31T00:00:00.000Z'),
    createdAt: new Date('2026-12-16T00:00:00.000Z'),
    updatedAt: new Date('2026-12-16T00:00:00.000Z'),
    ...overrides,
  }
}

const idCtx = (id = APPROVAL_ID) => ({ params: Promise.resolve({ id }) })

beforeEach(() => {
  jest.clearAllMocks()
  getApprovalMock.mockResolvedValue(view())
  runRouteMutationGuardsMock.mockResolvedValue({ ok: true, modifiedPayload: undefined, runAfterSuccess: runAfterSuccessMock })
  withdrawApprovalMock.mockResolvedValue(view({ status: 'withdrawn', withdrawnReason: 'requester' }))
})

describe('portal approval routes metadata', () => {
  it('declares requireAuth: false and authenticates in the handler', () => {
    expect(listMetadata.GET).toEqual({ requireAuth: false })
    expect(detailMetadata.GET).toEqual({ requireAuth: false })
    expect(withdrawMetadata.POST).toEqual({ requireAuth: false })
  })
})

describe('GET /api/customer_groups/portal/approvals', () => {
  it('narrows a non-decider to their own requests in their company, pending first, MoneyInput amounts', async () => {
    const em = fakeEm(['a1'], ['b1'], [entityRow('b1', { status: 'approved' }), entityRow('a1')])
    resolveContextMock.mockResolvedValue(portalContext(false, em))
    const res = await listApprovals(new Request('http://localhost/api/customer_groups/portal/approvals'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.items.map((item: { id: string }) => item.id)).toEqual(['a1', 'b1'])
    expect(body.items[0].amountGross).toEqual({ amount: '10.5', currencyCode: 'EUR' })
    expect(em.counts[0]).toEqual({
      $and: [
        {
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          customerId: COMPANY_ID,
          requestedByActorType: 'customer_user',
          requestedByActorId: USER_ID,
        },
        { status: 'pending', expiresAt: { $gt: NOW } },
      ],
    })
    expect(resolveContextMock).toHaveBeenCalledWith(expect.any(Request), 'customer_groups.portal.approvals.view', expect.any(Function), expect.any(Object))
  })

  it('shows a decider the whole company', async () => {
    const em = fakeEm([], [], [])
    resolveContextMock.mockResolvedValue(portalContext(true, em))
    await listApprovals(new Request('http://localhost/api/customer_groups/portal/approvals'))
    expect(em.counts[0]).toEqual({
      $and: [
        { tenantId: TENANT_ID, organizationId: ORG_ID, customerId: COMPANY_ID },
        { status: 'pending', expiresAt: { $gt: NOW } },
      ],
    })
  })

  it('caps pageSize at 100 and passes auth failures through', async () => {
    resolveContextMock.mockResolvedValue(portalContext(false, fakeEm([], [], [])))
    expect((await listApprovals(new Request('http://localhost/x?pageSize=101'))).status).toBe(400)
    resolveContextMock.mockResolvedValue(new Response('{}', { status: 401 }))
    expect((await listApprovals(new Request('http://localhost/x'))).status).toBe(401)
  })
})

describe('GET /api/customer_groups/portal/approvals/:id', () => {
  it('returns a visible approval, including the merchant note, with a MoneyInput amount', async () => {
    resolveContextMock.mockResolvedValue(portalContext(false))
    const res = await getApproval(new Request('http://localhost/x'), idCtx())
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.item.amountGross).toEqual({ amount: '10.5', currencyCode: 'EUR' })
    expect(body.item.merchant.note).toBe('Credit risk')
    expect(getApprovalMock).toHaveBeenCalledWith({ scope: { tenantId: TENANT_ID, organizationId: ORG_ID }, approvalId: APPROVAL_ID })
  })

  it.each([
    ['another company', view({ customerId: OTHER_COMPANY_ID }), true],
    ['another user (non-decider)', view({ requestedBy: { actorType: 'customer_user', actorId: OTHER_USER_ID } }), false],
    ['an unknown id', null, true],
  ])('answers the same 404 for %s', async (_label, approval, canDecide) => {
    resolveContextMock.mockResolvedValue(portalContext(canDecide))
    getApprovalMock.mockResolvedValue(approval)
    const res = await getApproval(new Request('http://localhost/x'), idCtx())
    expect(res.status).toBe(404)
    await expect(res.json()).resolves.toEqual({ error: 'Purchase approval not found.', code: 'approval_not_found' })
  })
})

describe('POST /api/customer_groups/portal/approvals/:id/withdraw', () => {
  it('withdraws the caller\'s own request with userFeatures: [] and no optimistic-lock check', async () => {
    resolveContextMock.mockResolvedValue(portalContext(false))
    const res = await withdraw(new Request('http://localhost/x', { method: 'POST' }), idCtx())
    expect(res.status).toBe(200)
    expect(withdrawApprovalMock).toHaveBeenCalledWith({
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      approvalId: APPROVAL_ID,
      actor: { actorType: 'customer_user', actorId: USER_ID, customerEntityId: COMPANY_ID },
    })
    const [{ auth }] = runRouteMutationGuardsMock.mock.calls[0] as [{ auth: Record<string, unknown> }]
    expect(auth.userFeatures).toEqual([])
    expect((await res.json()).item).toMatchObject({ status: 'withdrawn', withdrawnReason: 'requester' })
    expect(resolveContextMock).toHaveBeenCalledWith(expect.any(Request), 'customer_groups.portal.approvals.view', expect.any(Function), expect.any(Object))
  })

  it('answers 404 for a request the caller cannot see, without calling the service', async () => {
    resolveContextMock.mockResolvedValue(portalContext(false))
    getApprovalMock.mockResolvedValue(view({ requestedBy: { actorType: 'customer_user', actorId: OTHER_USER_ID } }))
    const res = await withdraw(new Request('http://localhost/x', { method: 'POST' }), idCtx())
    expect(res.status).toBe(404)
    expect(withdrawApprovalMock).not.toHaveBeenCalled()
  })

  it('answers 403 approval_withdraw_forbidden for a decider who can see but did not request', async () => {
    resolveContextMock.mockResolvedValue(portalContext(true))
    getApprovalMock.mockResolvedValue(view({ requestedBy: { actorType: 'customer_user', actorId: OTHER_USER_ID } }))
    withdrawApprovalMock.mockRejectedValue(new CustomerPurchaseApprovalServiceError('approval_withdraw_forbidden', '[internal] x'))
    const res = await withdraw(new Request('http://localhost/x', { method: 'POST' }), idCtx())
    expect(res.status).toBe(403)
    await expect(res.json()).resolves.toMatchObject({ code: 'approval_withdraw_forbidden' })
  })

  it('answers 409 approval_not_pending for a derived-expired request', async () => {
    resolveContextMock.mockResolvedValue(portalContext(false))
    getApprovalMock.mockResolvedValue(view({ status: 'expired' }))
    withdrawApprovalMock.mockRejectedValue(
      new CustomerPurchaseApprovalServiceError('approval_not_pending', '[internal] x', {
        status: 'expired',
        buyerDecision: 'pending',
        merchantDecision: 'not_required',
        buyer: { decision: 'pending', decidedBy: null, decidedAt: null },
        merchant: { decision: 'not_required', decidedBy: null, decidedAt: null },
      }),
    )
    const res = await withdraw(new Request('http://localhost/x', { method: 'POST' }), idCtx())
    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toMatchObject({ code: 'approval_not_pending', status: 'expired' })
  })
})
