/** @jest-environment node */
import { restoreMoney } from '@open-mercato/shared/lib/money'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const COMPANY_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_COMPANY_ID = '99999999-9999-4999-8999-999999999999'
const DECIDER_ID = '44444444-4444-4444-8444-444444444444'
const REQUESTER_ID = '55555555-5555-4555-8555-555555555555'
const APPROVAL_ID = '66666666-6666-4666-8666-666666666666'

const resolveContextMock = jest.fn()
const runRouteMutationGuardsMock = jest.fn()
const enforceLockMock = jest.fn()
const getApprovalMock = jest.fn()
const decideApprovalMock = jest.fn()
const runAfterSuccessMock = jest.fn(async () => {})

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: (...args: unknown[]) => runRouteMutationGuardsMock(...args),
}))
jest.mock('@open-mercato/shared/lib/crud/optimistic-lock-command', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/crud/optimistic-lock-command'),
  enforceCommandOptimisticLockWithGuards: (...args: unknown[]) => enforceLockMock(...args),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({})),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))
jest.mock('../../../../../../lib/portalApprovalAuth', () => ({
  ...jest.requireActual('../../../../../../lib/portalApprovalAuth'),
  resolvePortalApprovalContext: (...args: unknown[]) => resolveContextMock(...args),
}))

import { POST, metadata } from '../route'
import { CustomerPurchaseApprovalServiceError } from '../../../../../../services/customerPurchaseApprovalService'

const container = { resolve: jest.fn() }
const updatedAt = '2026-12-17T10:00:00.000Z'

function view(overrides: Record<string, unknown> = {}) {
  return {
    id: APPROVAL_ID,
    customerId: COMPANY_ID,
    subjectType: 'cart',
    subjectId: '77777777-7777-4777-8777-777777777777',
    amountGross: restoreMoney({ amount: '500', currencyCode: 'PLN', currencyDecimalPlaces: 2 }),
    approvalPolicy: 'buyer',
    status: 'pending',
    requestedBy: { actorType: 'customer_user', actorId: REQUESTER_ID },
    buyer: { decision: 'pending', decidedBy: null, decidedAt: null, note: null },
    merchant: { decision: 'not_required', decidedBy: null, decidedAt: null, note: null },
    withdrawnReason: null,
    decidedAt: null,
    expiresAt: '2026-12-31T00:00:00.000Z',
    createdAt: '2026-12-16T00:00:00.000Z',
    updatedAt,
    ...overrides,
  }
}

function routeCtx(id = APPROVAL_ID) {
  return { params: Promise.resolve({ id }) }
}

function jsonRequest(body: unknown) {
  return new Request(`http://localhost/api/customer_groups/portal/approvals/${APPROVAL_ID}/decide`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  resolveContextMock.mockResolvedValue({
    auth: { sub: DECIDER_ID, tenantId: TENANT_ID, orgId: ORG_ID, customerEntityId: COMPANY_ID },
    principal: { tenantId: TENANT_ID, organizationId: ORG_ID, customerEntityId: COMPANY_ID, customerUserId: DECIDER_ID, canDecide: true },
    em: {},
    approvalService: { getApproval: getApprovalMock, decideApproval: decideApprovalMock },
    container,
  })
  getApprovalMock.mockResolvedValue(view())
  enforceLockMock.mockResolvedValue(undefined)
  runRouteMutationGuardsMock.mockResolvedValue({ ok: true, modifiedPayload: undefined, runAfterSuccess: runAfterSuccessMock })
  decideApprovalMock.mockResolvedValue(view({ status: 'approved' }))
})

describe('POST /api/customer_groups/portal/approvals/:id/decide', () => {
  it('authenticates in the handler with the portal decide feature', async () => {
    expect(metadata.POST).toEqual({ requireAuth: false })
    await POST(jsonRequest({ decision: 'approved' }), routeCtx())
    expect(resolveContextMock).toHaveBeenCalledWith(expect.any(Request), 'customer_groups.portal.approvals.decide', expect.any(Function), expect.any(Object))
  })

  it('passes the auth response through (401 / 403)', async () => {
    resolveContextMock.mockResolvedValue(new Response('{}', { status: 401 }))
    expect((await POST(jsonRequest({ decision: 'approved' }), routeCtx())).status).toBe(401)
    resolveContextMock.mockResolvedValue(new Response('{}', { status: 403 }))
    expect((await POST(jsonRequest({ decision: 'approved' }), routeCtx())).status).toBe(403)
    expect(decideApprovalMock).not.toHaveBeenCalled()
  })

  it('decides the buyer slot as the session customer user and answers a MoneyInput amount', async () => {
    const res = await POST(jsonRequest({ decision: 'approved', note: 'fine' }), routeCtx())
    expect(res.status).toBe(200)
    expect(decideApprovalMock).toHaveBeenCalledWith({
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      approvalId: APPROVAL_ID,
      expectedUpdatedAt: null,
      decision: 'approved',
      actor: { actorType: 'customer_user', actorId: DECIDER_ID, customerEntityId: COMPANY_ID },
      note: 'fine',
    })
    const body = await res.json()
    expect(body.item.amountGross).toEqual({ amount: '500', currencyCode: 'PLN' })
    expect(runAfterSuccessMock).toHaveBeenCalledTimes(1)
  })

  it('runs the optimistic lock with guards against the approval updatedAt', async () => {
    const request = jsonRequest({ decision: 'approved' })
    await POST(request, routeCtx())
    expect(enforceLockMock).toHaveBeenCalledWith(container, {
      resourceKind: 'customer_groups:customer_purchase_approval',
      resourceId: APPROVAL_ID,
      current: updatedAt,
      request,
    })
  })

  it('answers the optimistic-lock 409 without deciding', async () => {
    enforceLockMock.mockRejectedValue(new CrudHttpError(409, { error: 'conflict', code: 'record_conflict' }))
    const res = await POST(jsonRequest({ decision: 'approved' }), routeCtx())
    expect(res.status).toBe(409)
    expect(decideApprovalMock).not.toHaveBeenCalled()
  })

  it('passes userFeatures: [] to the mutation guards (a customer user is unknown to staff RBAC)', async () => {
    await POST(jsonRequest({ decision: 'rejected' }), routeCtx())
    const [{ auth }] = runRouteMutationGuardsMock.mock.calls[0] as [{ auth: Record<string, unknown> }]
    expect(auth).toEqual({ userId: DECIDER_ID, tenantId: TENANT_ID, organizationId: ORG_ID, userFeatures: [] })
  })

  it('dispatches the re-validated guard payload', async () => {
    runRouteMutationGuardsMock.mockResolvedValue({
      ok: true,
      modifiedPayload: { decision: 'rejected', note: ' rewritten ' },
      runAfterSuccess: runAfterSuccessMock,
    })
    await POST(jsonRequest({ decision: 'approved' }), routeCtx())
    expect(decideApprovalMock).toHaveBeenCalledWith(expect.objectContaining({ decision: 'rejected', note: 'rewritten' }))
  })

  it('returns a blocking guard response', async () => {
    runRouteMutationGuardsMock.mockResolvedValue({ ok: false, response: new Response('{}', { status: 423 }) })
    const res = await POST(jsonRequest({ decision: 'approved' }), routeCtx())
    expect(res.status).toBe(423)
    expect(decideApprovalMock).not.toHaveBeenCalled()
  })

  it('answers the unknown-id 404 for another company\'s approval before any write', async () => {
    getApprovalMock.mockResolvedValue(view({ customerId: OTHER_COMPANY_ID }))
    const res = await POST(jsonRequest({ decision: 'approved' }), routeCtx())
    expect(res.status).toBe(404)
    await expect(res.json()).resolves.toEqual({ error: 'Purchase approval not found.', code: 'approval_not_found' })
    expect(enforceLockMock).not.toHaveBeenCalled()
    expect(runRouteMutationGuardsMock).not.toHaveBeenCalled()
  })

  it('maps a self-decision to 403 and a lost compare-and-set to 409 with the deciders', async () => {
    decideApprovalMock.mockRejectedValueOnce(new CustomerPurchaseApprovalServiceError('approval_self_decision_forbidden', '[internal] x'))
    const self = await POST(jsonRequest({ decision: 'approved' }), routeCtx())
    expect(self.status).toBe(403)

    const details = {
      status: 'rejected' as const,
      buyerDecision: 'rejected' as const,
      merchantDecision: 'not_required' as const,
      buyer: { decision: 'rejected' as const, decidedBy: { actorType: 'customer_user' as const, actorId: REQUESTER_ID }, decidedAt: updatedAt },
      merchant: { decision: 'not_required' as const, decidedBy: null, decidedAt: null },
    }
    decideApprovalMock.mockRejectedValueOnce(new CustomerPurchaseApprovalServiceError('approval_not_pending', '[internal] x', details))
    const lost = await POST(jsonRequest({ decision: 'approved' }), routeCtx())
    expect(lost.status).toBe(409)
    await expect(lost.json()).resolves.toMatchObject({ code: 'approval_not_pending', buyer: details.buyer })
  })

  it('answers 400 for a non-strict body', async () => {
    const res = await POST(jsonRequest({ decision: 'approved', customerEntityId: OTHER_COMPANY_ID }), routeCtx())
    expect(res.status).toBe(400)
    expect(decideApprovalMock).not.toHaveBeenCalled()
  })
})
