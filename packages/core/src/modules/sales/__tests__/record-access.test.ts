import { createRecordAccessFixture, type RecordAccessFixture } from '@open-mercato/shared/lib/access/__fixtures__/recordAccessFixture'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const RETURN_ID = '33333333-3333-4333-8333-333333333333'
const ORDER_ID = '44444444-4444-4444-8444-444444444444'
const QUOTE_ID = '55555555-5555-4555-8555-555555555555'
const TOKEN = '66666666-6666-4666-8666-666666666666'

const mockFindOne = jest.fn()
const mockFind = jest.fn()
const mockFindAndCount = jest.fn()
const mockActionLogList = jest.fn()
let mockFixture: RecordAccessFixture | null = null
let mockAuth: Record<string, unknown> | null = null

const mockEm = {
  fork: () => mockEm,
  getMetadata: () => ({ find: () => ({ properties: { status: { name: 'status', fieldNames: ['status'] } } }) }),
}

function createMockContainer() {
  return {
    resolve: (name: string) => {
      if (name === 'accessScopeQueryHook') return mockFixture?.queryHook ?? null
      if (name === 'accessScopeFieldHook') return mockFixture?.fieldHook ?? null
      if (name === 'em') return mockEm
      if (name === 'rbacService') return { userHasAllFeatures: async () => true }
      if (name === 'actionLogService') return { list: mockActionLogList }
      return null
    },
  }
}

let mockContainer = createMockContainer()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => mockContainer,
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => mockAuth,
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback?: string) => fallback ?? _key }),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => ({ selectedId: ORG_ID, filterIds: [ORG_ID], allowedIds: [ORG_ID], tenantId: TENANT_ID }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOne(...args),
  findWithDecryption: (...args: unknown[]) => mockFind(...args),
  findAndCountWithDecryption: (...args: unknown[]) => mockFindAndCount(...args),
}))

jest.mock('@open-mercato/core/modules/dashboards/lib/widgetScope', () => ({
  resolveWidgetScope: async () => ({
    container: mockContainer,
    em: mockEm,
    tenantId: TENANT_ID,
    organizationIds: [ORG_ID],
    auth: mockAuth,
  }),
}))

jest.mock('@open-mercato/ui/backend/date-range', () => ({
  resolveDateRange: () => ({ start: new Date('2026-01-01T00:00:00.000Z'), end: new Date('2026-01-02T00:00:00.000Z') }),
}))

jest.mock('@open-mercato/cache', () => ({
  runWithCacheTenant: async (_tenantId: string | null, run: () => unknown) => run(),
}))

import { GET as getReturn } from '../api/returns/[id]/route'
import { GET as getDocumentHistory } from '../api/document-history/route'
import { GET as getPublicQuote } from '../api/quotes/public/[token]/route'
import { GET as getNewOrders } from '../api/dashboard/widgets/new-orders/route'

const ORDER_ENTITY = 'sales:sales_order'
const RETURN_ENTITY = 'sales:sales_return'
const QUOTE_ENTITY = 'sales:sales_quote'

function principalAuth() {
  return { sub: 'user-1', userId: 'user-1', tenantId: TENANT_ID, orgId: ORG_ID }
}

describe('sales direct reads — record access', () => {
  beforeEach(() => {
    mockFindOne.mockReset()
    mockFind.mockReset()
    mockFindAndCount.mockReset()
    mockActionLogList.mockReset()
    mockFixture = null
    mockAuth = principalAuth()
    mockContainer = createMockContainer()
  })

  it('returns 404 for a return whose parent order is unreadable', async () => {
    mockFixture = createRecordAccessFixture({ decisions: { [ORDER_ENTITY]: { kind: 'deny', reason: 'not-shared' } } })
    mockFindOne.mockResolvedValueOnce({ id: RETURN_ID, order: { id: ORDER_ID }, returnNumber: 'R-1' })

    const response = await getReturn(new Request(`http://localhost/api/sales/returns/${RETURN_ID}`), { params: { id: RETURN_ID } })

    expect(response.status).toBe(404)
    expect(mockFind).not.toHaveBeenCalled()
  })

  it('projects the return header through the field hook', async () => {
    mockFixture = createRecordAccessFixture({ fieldLevels: { [RETURN_ENTITY]: { notes: 'hidden', reason: 'masked' } } })
    mockFindOne.mockResolvedValueOnce({ id: RETURN_ID, order: { id: ORDER_ID }, returnNumber: 'R-1', notes: 'secret', reason: 'damaged' })
    mockFind.mockResolvedValueOnce([])

    const response = await getReturn(new Request(`http://localhost/api/sales/returns/${RETURN_ID}`), { params: { id: RETURN_ID } })
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.return).not.toHaveProperty('notes')
    expect(body.return.reason).toBe('••••')
    expect(body.return.returnNumber).toBe('R-1')
  })

  it('returns 404 for the history of an unreadable order', async () => {
    mockFixture = createRecordAccessFixture({ decisions: { [ORDER_ENTITY]: { kind: 'deny', reason: 'not-shared' } } })
    mockFindOne.mockResolvedValueOnce({ id: ORDER_ID, organizationId: ORG_ID })

    const response = await getDocumentHistory(new Request(`http://localhost/api/sales/document-history?kind=order&id=${ORDER_ID}`))

    expect(response.status).toBe(404)
    expect(mockActionLogList).not.toHaveBeenCalled()
    expect(mockFixture.decideCalls[0]?.subject).toMatchObject({ kind: 'principal', requiredFeatures: ['sales.orders.view'] })
  })

  it('projects the public quote with a system subject', async () => {
    mockAuth = null
    mockFixture = createRecordAccessFixture({ fieldLevels: { [QUOTE_ENTITY]: { grandTotalNetAmount: 'hidden' } } })
    mockFindOne.mockResolvedValueOnce({
      id: QUOTE_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      quoteNumber: 'Q-1',
      currencyCode: 'EUR',
      grandTotalNetAmount: '10',
      grandTotalGrossAmount: '12',
    })
    mockFind.mockResolvedValue([])

    const response = await getPublicQuote(new Request(`http://localhost/api/sales/quotes/public/${TOKEN}`), { params: { token: TOKEN } })
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.quote.quoteNumber).toBe('Q-1')
    expect(body.quote).not.toHaveProperty('grandTotalNetAmount')
    expect(mockFixture.projectCalls[0]?.subject).toEqual({ kind: 'system', tenantId: TENANT_ID, reason: 'public-quote-token' })
  })

  it('new-orders widget returns nothing when orders are denied', async () => {
    mockFixture = createRecordAccessFixture({ decisions: { [ORDER_ENTITY]: { kind: 'deny', reason: 'not-shared' } } })

    const response = await getNewOrders(new Request('http://localhost/api/sales/dashboard/widgets/new-orders?limit=5'))
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.items).toEqual([])
    expect(body.total).toBe(0)
    expect(mockFindAndCount).not.toHaveBeenCalled()
  })

  it('new-orders widget narrows the ORM filter with row access terms', async () => {
    mockFixture = createRecordAccessFixture({
      decisions: { [ORDER_ENTITY]: { kind: 'terms', terms: [{ op: 'eq', column: 'status', value: 'open' }], fingerprint: 'open-only' } },
    })
    mockFindAndCount.mockResolvedValueOnce([[], 0])

    const response = await getNewOrders(new Request('http://localhost/api/sales/dashboard/widgets/new-orders?limit=5'))

    expect(response.status).toBe(200)
    const where = mockFindAndCount.mock.calls[0][2] as { $and?: Array<Record<string, unknown>> }
    expect(where.$and?.[1]).toEqual({ status: 'open' })
  })

  it('leaves widget reads untouched without a provider', async () => {
    mockFindAndCount.mockResolvedValueOnce([[], 0])

    const response = await getNewOrders(new Request('http://localhost/api/sales/dashboard/widgets/new-orders?limit=5'))

    expect(response.status).toBe(200)
    expect(mockFindAndCount.mock.calls[0][2]).not.toHaveProperty('$and')
  })
})
