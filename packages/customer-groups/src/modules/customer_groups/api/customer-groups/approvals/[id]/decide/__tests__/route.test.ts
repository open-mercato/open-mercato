/** @jest-environment node */
import { restoreMoney } from '@open-mercato/shared/lib/money'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const APPROVAL_ID = '44444444-4444-4444-8444-444444444444'
const OTHER_STAFF_ID = '55555555-5555-4555-8555-555555555555'

const runRouteMutationGuardsMock = jest.fn()
const enforceLockMock = jest.fn()
const findStaffApprovalMock = jest.fn()
const resolveContextMock = jest.fn()
const decideApprovalMock = jest.fn()
const runAfterSuccessMock = jest.fn(async () => {})
const reportErrorMock = jest.fn()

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
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: reportErrorMock }),
}))
jest.mock('../../../../../../lib/approvalStaffContext', () => ({
  ...jest.requireActual('../../../../../../lib/approvalStaffContext'),
  resolveStaffApprovalContext: (...args: unknown[]) => resolveContextMock(...args),
  findStaffApproval: (...args: unknown[]) => findStaffApprovalMock(...args),
}))

import { POST, metadata } from '../route'
import { CustomerPurchaseApprovalServiceError } from '../../../../../../services/customerPurchaseApprovalService'

const container = { resolve: jest.fn() }
const organizationScope = { allowedIds: [ORG_ID], filterIds: [ORG_ID], selectedId: ORG_ID }

function routeCtx(id = APPROVAL_ID) {
  return { params: Promise.resolve({ id }) }
}

function jsonRequest(body: unknown, headers: Record<string, string> = {}) {
  return new Request(`http://localhost/api/customer_groups/customer-groups/approvals/${APPROVAL_ID}/decide`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

const updatedAt = new Date('2026-12-17T10:00:00.000Z')
const currentRow = { id: APPROVAL_ID, tenantId: TENANT_ID, organizationId: ORG_ID, updatedAt }

function approvalView(overrides: Record<string, unknown> = {}) {
  return {
    id: APPROVAL_ID,
    customerId: '66666666-6666-4666-8666-666666666666',
    subjectType: 'cart',
    subjectId: '77777777-7777-4777-8777-777777777777',
    amountGross: restoreMoney({ amount: '1250.5', currencyCode: 'EUR', currencyDecimalPlaces: 2 }),
    approvalPolicy: 'merchant',
    status: 'approved',
    requestedBy: { actorType: 'customer_user', actorId: '88888888-8888-4888-8888-888888888888' },
    buyer: { decision: 'not_required', decidedBy: null, decidedAt: null, note: null },
    merchant: { decision: 'approved', decidedBy: { actorType: 'staff_user', actorId: USER_ID }, decidedAt: updatedAt.toISOString(), note: null },
    withdrawnReason: null,
    decidedAt: updatedAt.toISOString(),
    expiresAt: '2026-12-31T00:00:00.000Z',
    createdAt: '2026-12-16T00:00:00.000Z',
    updatedAt: updatedAt.toISOString(),
    ...overrides,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  resolveContextMock.mockResolvedValue({
    auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID },
    tenantId: TENANT_ID,
    organizationIds: [ORG_ID],
    organizationScope,
    em: {},
    approvalService: { decideApproval: decideApprovalMock },
    container,
  })
  findStaffApprovalMock.mockResolvedValue(currentRow)
  enforceLockMock.mockResolvedValue(undefined)
  runRouteMutationGuardsMock.mockResolvedValue({ ok: true, modifiedPayload: undefined, runAfterSuccess: runAfterSuccessMock })
  decideApprovalMock.mockResolvedValue(approvalView())
})

describe('POST /api/customer_groups/customer-groups/approvals/:id/decide', () => {
  it('requires customer_groups.approvals.decide', () => {
    expect(metadata.POST).toEqual({ requireAuth: true, requireFeatures: ['customer_groups.approvals.decide'] })
  })

  it('decides the merchant slot as the staff user, in the row organization, and answers a MoneyInput amount', async () => {
    const res = await POST(jsonRequest({ decision: 'approved', note: 'ok' }), routeCtx())
    expect(res.status).toBe(200)
    expect(decideApprovalMock).toHaveBeenCalledWith({
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      approvalId: APPROVAL_ID,
      expectedUpdatedAt: null,
      decision: 'approved',
      actor: { actorType: 'staff_user', actorId: USER_ID },
      note: 'ok',
    })
    const body = await res.json()
    expect(body.item.amountGross).toEqual({ amount: '1250.5', currencyCode: 'EUR' })
    expect(runAfterSuccessMock).toHaveBeenCalledTimes(1)
  })

  it('runs the optimistic lock with guards against the row updatedAt before the mutation guards', async () => {
    const request = jsonRequest({ decision: 'approved' })
    await POST(request, routeCtx())
    expect(enforceLockMock).toHaveBeenCalledWith(container, {
      resourceKind: 'customer_groups:customer_purchase_approval',
      resourceId: APPROVAL_ID,
      current: updatedAt,
      request,
    })
    expect(enforceLockMock.mock.invocationCallOrder[0]).toBeLessThan(runRouteMutationGuardsMock.mock.invocationCallOrder[0])
  })

  it('answers the optimistic-lock 409 without deciding', async () => {
    enforceLockMock.mockRejectedValue(new CrudHttpError(409, { error: 'conflict', code: 'record_conflict' }))
    const res = await POST(jsonRequest({ decision: 'approved' }), routeCtx())
    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toEqual({ error: 'conflict', code: 'record_conflict' })
    expect(runRouteMutationGuardsMock).not.toHaveBeenCalled()
    expect(decideApprovalMock).not.toHaveBeenCalled()
  })

  it('lets the guard wrapper resolve the staff features itself (no userFeatures override)', async () => {
    await POST(jsonRequest({ decision: 'approved' }), routeCtx())
    const [{ auth, input }] = runRouteMutationGuardsMock.mock.calls[0] as [{ auth: Record<string, unknown>; input: Record<string, unknown> }]
    expect(auth).toEqual({ userId: USER_ID, tenantId: TENANT_ID, organizationId: ORG_ID, organizationScope })
    expect(auth).not.toHaveProperty('userFeatures')
    expect(input).toMatchObject({
      resourceKind: 'customer_groups:customer_purchase_approval',
      resourceId: APPROVAL_ID,
      operation: 'update',
      mutationPayload: { decision: 'approved' },
    })
  })

  it('dispatches the guard-transformed payload, re-validated, never the original body', async () => {
    runRouteMutationGuardsMock.mockResolvedValue({
      ok: true,
      modifiedPayload: { decision: 'rejected', note: '  sanitized by guard ' },
      runAfterSuccess: runAfterSuccessMock,
    })
    await POST(jsonRequest({ decision: 'approved', note: 'original' }), routeCtx())
    expect(decideApprovalMock).toHaveBeenCalledWith(expect.objectContaining({ decision: 'rejected', note: 'sanitized by guard' }))
  })

  it('refuses a guard payload that fails the schema instead of deciding with it', async () => {
    runRouteMutationGuardsMock.mockResolvedValue({
      ok: true,
      modifiedPayload: { decision: 'approved', actorId: OTHER_STAFF_ID },
      runAfterSuccess: runAfterSuccessMock,
    })
    const res = await POST(jsonRequest({ decision: 'approved' }), routeCtx())
    expect(res.status).toBe(500)
    expect(decideApprovalMock).not.toHaveBeenCalled()
    expect(reportErrorMock).toHaveBeenCalled()
  })

  it('returns the guard response when a guard blocks', async () => {
    runRouteMutationGuardsMock.mockResolvedValue({
      ok: false,
      errorStatus: 423,
      errorBody: { error: 'locked' },
      response: new Response(JSON.stringify({ error: 'locked' }), { status: 423 }),
    })
    const res = await POST(jsonRequest({ decision: 'approved' }), routeCtx())
    expect(res.status).toBe(423)
    expect(decideApprovalMock).not.toHaveBeenCalled()
  })

  it('maps approval_not_pending to 409 naming both deciders', async () => {
    const details = {
      status: 'approved' as const,
      buyerDecision: 'not_required' as const,
      merchantDecision: 'approved' as const,
      buyer: { decision: 'not_required' as const, decidedBy: null, decidedAt: null },
      merchant: {
        decision: 'approved' as const,
        decidedBy: { actorType: 'staff_user' as const, actorId: OTHER_STAFF_ID },
        decidedAt: updatedAt.toISOString(),
      },
    }
    decideApprovalMock.mockRejectedValue(new CustomerPurchaseApprovalServiceError('approval_not_pending', '[internal] x', details))
    const res = await POST(jsonRequest({ decision: 'approved' }), routeCtx())
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body).toMatchObject({ code: 'approval_not_pending', ...details })
    expect(runAfterSuccessMock).not.toHaveBeenCalled()
  })

  it('maps a self-decision to 403', async () => {
    decideApprovalMock.mockRejectedValue(new CustomerPurchaseApprovalServiceError('approval_self_decision_forbidden', '[internal] x'))
    const res = await POST(jsonRequest({ decision: 'approved' }), routeCtx())
    expect(res.status).toBe(403)
    await expect(res.json()).resolves.toMatchObject({ code: 'approval_self_decision_forbidden' })
  })

  it('answers 404 with the unknown-id body for an approval outside the scope and a malformed id', async () => {
    findStaffApprovalMock.mockResolvedValue(null)
    const outside = await POST(jsonRequest({ decision: 'approved' }), routeCtx())
    const malformed = await POST(jsonRequest({ decision: 'approved' }), routeCtx('not-a-uuid'))
    expect(outside.status).toBe(404)
    expect(malformed.status).toBe(404)
    const expected = { error: 'Purchase approval not found.', code: 'approval_not_found' }
    await expect(outside.json()).resolves.toEqual(expected)
    await expect(malformed.json()).resolves.toEqual(expected)
    expect(decideApprovalMock).not.toHaveBeenCalled()
  })

  it('answers 400 for a body that is not strict', async () => {
    const res = await POST(jsonRequest({ decision: 'approved', organizationId: ORG_ID }), routeCtx())
    expect(res.status).toBe(400)
    expect(enforceLockMock).not.toHaveBeenCalled()
  })

  it('refuses an API key without a bound user with 403', async () => {
    resolveContextMock.mockResolvedValue({
      auth: { sub: 'api_key:k1', isApiKey: true, tenantId: TENANT_ID, orgId: ORG_ID },
      tenantId: TENANT_ID,
      organizationIds: [ORG_ID],
      organizationScope,
      em: {},
      approvalService: { decideApproval: decideApprovalMock },
      container,
    })
    const res = await POST(jsonRequest({ decision: 'approved' }), routeCtx())
    expect(res.status).toBe(403)
    expect(decideApprovalMock).not.toHaveBeenCalled()
  })
})
