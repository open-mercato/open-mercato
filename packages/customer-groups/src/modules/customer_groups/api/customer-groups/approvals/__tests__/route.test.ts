/** @jest-environment node */
const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const COMPANY_ID = '33333333-3333-4333-8333-333333333333'
const NOW = new Date('2026-12-17T12:00:00.000Z')

const resolveContextMock = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({})),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))
jest.mock('../../../../lib/approvalStaffContext', () => ({
  ...jest.requireActual('../../../../lib/approvalStaffContext'),
  resolveStaffApprovalContext: (...args: unknown[]) => resolveContextMock(...args),
}))
jest.mock('../../../../services/customerPurchaseApprovalService', () => ({
  ...jest.requireActual('../../../../services/customerPurchaseApprovalService'),
  readDatabaseNow: jest.fn(async () => NOW),
}))

import { GET as listApprovals, metadata as listMetadata } from '../route'
import { GET as getApproval, metadata as detailMetadata } from '../[id]/route'

type Row = Record<string, unknown> & { id: string }

function row(id: string, overrides: Record<string, unknown> = {}): Row {
  return {
    id,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    customerId: COMPANY_ID,
    subjectType: 'cart',
    subjectId: id,
    amountGross: { amount: '99.999', currencyCode: 'EUR', currencyDecimalPlaces: 2 },
    approvalPolicy: 'merchant',
    status: 'pending',
    requestedByActorType: 'customer_user',
    requestedByActorId: '44444444-4444-4444-8444-444444444444',
    buyerDecision: 'not_required',
    merchantDecision: 'pending',
    withdrawnReason: null,
    decidedAt: null,
    expiresAt: new Date('2026-12-31T00:00:00.000Z'),
    createdAt: new Date('2026-12-16T00:00:00.000Z'),
    updatedAt: new Date('2026-12-16T00:00:00.000Z'),
    ...overrides,
  }
}

function fakeEm(pending: Row[], other: Row[], all: Row[]) {
  const counts: unknown[] = []
  const finds: Array<{ where: Record<string, unknown>; options: Record<string, unknown> | undefined }> = []
  const em = {
    count: jest.fn(async (_entity: unknown, where: unknown) => {
      counts.push(where)
      return counts.length === 1 ? pending.length : other.length
    }),
    find: jest.fn(async (_entity: unknown, where: Record<string, unknown>, options?: Record<string, unknown>) => {
      finds.push({ where, options })
      if (options?.fields) {
        const parts = (where.$and as Record<string, unknown>[]) ?? []
        const source = parts.some((part) => part.status === 'pending' && 'expiresAt' in part && !('$or' in part)) ? pending : other
        const offset = Number(options.offset ?? 0)
        return source.slice(offset, offset + Number(options.limit)).map((entry) => ({ id: entry.id }))
      }
      return all
    }),
    findOne: jest.fn(async () => all[0] ?? null),
  }
  return { em, counts, finds }
}

function context(em: unknown, organizationIds: string[] | null = [ORG_ID]) {
  return {
    auth: { sub: 'staff-1', tenantId: TENANT_ID, orgId: ORG_ID },
    tenantId: TENANT_ID,
    organizationIds,
    organizationScope: null,
    em,
    approvalService: {},
    container: {},
  }
}

function listRequest(query = '') {
  return new Request(`http://localhost/api/customer_groups/customer-groups/approvals${query}`)
}

beforeEach(() => jest.clearAllMocks())

describe('GET /api/customer_groups/customer-groups/approvals', () => {
  it('requires customer_groups.approvals.view', () => {
    expect(listMetadata.GET).toEqual({ requireAuth: true, requireFeatures: ['customer_groups.approvals.view'] })
    expect(detailMetadata.GET).toEqual({ requireAuth: true, requireFeatures: ['customer_groups.approvals.view'] })
  })

  it('lists live pending first, then the rest, and writes amountGross as MoneyInput', async () => {
    const pendingRow = row('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', { createdAt: new Date('2026-12-01T00:00:00.000Z') })
    const approvedRow = row('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', { status: 'approved', merchantDecision: 'approved' })
    const { em } = fakeEm([pendingRow], [approvedRow], [approvedRow, pendingRow])
    resolveContextMock.mockResolvedValue(context(em))

    const res = await listApprovals(listRequest())
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.items.map((item: { id: string }) => item.id)).toEqual([pendingRow.id, approvedRow.id])
    expect(body.items[0].amountGross).toEqual({ amount: '99.999', currencyCode: 'EUR' })
    expect(body).toMatchObject({ total: 2, page: 1, pageSize: 20, totalPages: 1 })
  })

  it('reports a pending row past expires_at as expired', async () => {
    const stale = row('cccccccc-cccc-4ccc-8ccc-cccccccccccc', { expiresAt: new Date('2026-12-17T11:00:00.000Z') })
    const { em } = fakeEm([], [stale], [stale])
    resolveContextMock.mockResolvedValue(context(em))
    const body = await (await listApprovals(listRequest())).json()
    expect(body.items[0].status).toBe('expired')
  })

  it('filters status=expired by the derived status and scopes every query to the tenant and organizations', async () => {
    const { em, counts } = fakeEm([], [], [])
    resolveContextMock.mockResolvedValue(context(em))
    await listApprovals(listRequest(`?status=expired&customerId=${COMPANY_ID}&subjectType=cart`))
    expect(counts[0]).toEqual({
      $and: [
        {
          $and: [
            { tenantId: TENANT_ID, organizationId: { $in: [ORG_ID] }, customerId: COMPANY_ID, subjectType: 'cart' },
            { $or: [{ status: 'expired' }, { status: 'pending', expiresAt: { $lte: NOW } }] },
          ],
        },
        { status: 'pending', expiresAt: { $gt: NOW } },
      ],
    })
  })

  it('filters by uuid ids and answers 400 for a malformed ids list or customerId', async () => {
    const { em, counts } = fakeEm([], [], [])
    resolveContextMock.mockResolvedValue(context(em))
    const id = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    expect((await listApprovals(listRequest(`?ids=${id}`))).status).toBe(200)
    expect(JSON.stringify(counts[0])).toContain(id)

    for (const query of ['?ids=1,2', `?ids=${id},x`, '?customerId=nope', '?pageSize=101', '?status=unknown']) {
      const res = await listApprovals(listRequest(query))
      expect(res.status).toBe(400)
    }
  })

  it('answers an empty page without querying when the organization scope is empty', async () => {
    const { em } = fakeEm([], [], [])
    resolveContextMock.mockResolvedValue(context(em, []))
    const body = await (await listApprovals(listRequest())).json()
    expect(body).toEqual({ items: [], total: 0, page: 1, pageSize: 20, totalPages: 0 })
    expect(em.count).not.toHaveBeenCalled()
  })
})

describe('GET /api/customer_groups/customer-groups/approvals/:id', () => {
  const id = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  const ctx = { params: Promise.resolve({ id }) }

  it('returns one approval with a MoneyInput amount, read inside the organization scope', async () => {
    const { em } = fakeEm([], [], [row(id)])
    resolveContextMock.mockResolvedValue(context(em))
    const res = await getApproval(new Request(`http://localhost/x/${id}`), ctx)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.item).toMatchObject({ id, status: 'pending', amountGross: { amount: '99.999', currencyCode: 'EUR' } })
    expect(em.findOne).toHaveBeenCalledWith(
      expect.anything(),
      { tenantId: TENANT_ID, organizationId: { $in: [ORG_ID] }, id },
      undefined,
    )
  })

  it('answers the unknown-id 404 for an approval outside the scope', async () => {
    const { em } = fakeEm([], [], [])
    resolveContextMock.mockResolvedValue(context(em))
    const res = await getApproval(new Request(`http://localhost/x/${id}`), ctx)
    expect(res.status).toBe(404)
    await expect(res.json()).resolves.toEqual({ error: 'Purchase approval not found.', code: 'approval_not_found' })
  })

  it('answers 404 without a query when the organization scope is empty', async () => {
    const { em } = fakeEm([], [], [row(id)])
    resolveContextMock.mockResolvedValue(context(em, []))
    const res = await getApproval(new Request(`http://localhost/x/${id}`), ctx)
    expect(res.status).toBe(404)
    expect(em.findOne).not.toHaveBeenCalled()
  })
})
