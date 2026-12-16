const TENANT = '33333333-3333-4333-8333-333333333333'
const ORG = '11111111-1111-4111-8111-111111111111'
const RECURRING_ORDER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ONE_TIME_ORDER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const mockResolveWidgetScope = jest.fn()
const mockFindAndCountWithDecryption = jest.fn()
const mockFindWithDecryption = jest.fn()

jest.mock('@open-mercato/core/modules/dashboards/lib/widgetScope', () => ({
  resolveWidgetScope: (...args: unknown[]) => mockResolveWidgetScope(...args),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback?: string) => fallback ?? _key }),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findAndCountWithDecryption: (...args: unknown[]) => mockFindAndCountWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))
jest.mock('@open-mercato/ui/backend/date-range', () => ({
  resolveDateRange: () => ({ start: new Date('2026-12-01T00:00:00.000Z'), end: new Date('2026-12-16T23:59:59.999Z') }),
}))
jest.mock('@open-mercato/cache', () => ({
  runWithCacheTenant: async (_tenantId: string | null, fn: () => unknown) => await fn(),
}))

import { SalesOrderRecurrence } from '../../../../data/entities'
import { GET } from '../../../../api/dashboard/widgets/new-orders/route'

function order(id: string, orderNumber: string) {
  return {
    id,
    orderNumber,
    status: 'confirmed',
    grandTotalNetAmount: '100.00',
    grandTotalGrossAmount: '123.00',
    currencyCode: 'USD',
    createdAt: new Date('2026-12-10T10:00:00.000Z'),
  }
}

describe('new-orders widget route recurrenceFrequency', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockResolveWidgetScope.mockResolvedValue({
      container: { resolve: () => { throw new Error('unavailable') } },
      em: { marker: 'em' },
      tenantId: TENANT,
      organizationIds: [ORG],
    })
  })

  it('looks up live recurrences for the listed orders in one scoped query', async () => {
    mockFindAndCountWithDecryption.mockResolvedValue([[order(RECURRING_ORDER, 'SO-1'), order(ONE_TIME_ORDER, 'SO-2')], 2])
    mockFindWithDecryption.mockResolvedValue([{ orderId: RECURRING_ORDER, frequency: 'monthly' }])

    const res = await GET(new Request('http://localhost/api/sales/dashboard/widgets/new-orders?limit=5'))
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body.items.map((item: { id: string; recurrenceFrequency: string | null }) => [item.id, item.recurrenceFrequency])).toEqual([
      [RECURRING_ORDER, 'monthly'],
      [ONE_TIME_ORDER, null],
    ])
    expect(mockFindWithDecryption).toHaveBeenCalledTimes(1)
    const [em, entity, where, options, scope] = mockFindWithDecryption.mock.calls[0]
    expect(em).toEqual({ marker: 'em' })
    expect(entity).toBe(SalesOrderRecurrence)
    expect(where).toEqual({
      orderId: { $in: [RECURRING_ORDER, ONE_TIME_ORDER] },
      tenantId: TENANT,
      deletedAt: null,
      organizationId: { $in: [ORG] },
    })
    expect(options).toEqual({ fields: ['orderId', 'frequency'] })
    expect(scope).toEqual({ tenantId: TENANT, organizationId: ORG })
  })

  it('skips the recurrence lookup when no orders are listed', async () => {
    mockFindAndCountWithDecryption.mockResolvedValue([[], 0])

    const res = await GET(new Request('http://localhost/api/sales/dashboard/widgets/new-orders?limit=5'))

    expect(res.status).toBe(200)
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })
})
