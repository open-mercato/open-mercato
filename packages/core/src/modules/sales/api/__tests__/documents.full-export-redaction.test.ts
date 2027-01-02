/** @jest-environment node */

import { GET as getOrders } from '@open-mercato/core/modules/sales/api/orders/route'
import { GET as getQuotes } from '@open-mercato/core/modules/sales/api/quotes/route'
import { registerDefaultSalesProviders } from '../../lib/providers/defaultProviders'

const mockQueryEngine = {
  query: jest.fn(),
}

const mockEm = {
  find: jest.fn(async () => []),
  findOne: jest.fn(async () => null),
  fork: jest.fn(),
  getKysely: jest.fn(() => ({
    selectFrom: () => ({
      select: () => ({
        distinct: () => ({
          where: () => ({
            where: () => ({
              where: () => ({
                execute: async () => [],
              }),
              execute: async () => [],
            }),
          }),
        }),
      }),
    }),
  })),
}
mockEm.fork.mockReturnValue(mockEm)

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => {
      if (token === 'queryEngine') return mockQueryEngine
      if (token === 'em') return mockEm
      if (token === 'rbacService') {
        return {
          userHasAllFeatures: jest.fn(async () => true),
        }
      }
      return null
    },
  })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(),
}))

const TENANT_ID = '00000000-0000-4000-8000-000000000000'
const ORG_ID = '11111111-1111-4111-8111-111111111111'
const DOC_A_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const DOC_B_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const RANDOM_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

const FAKE_SECRET_KEY = 'sk_test_fake_full_export_14637'
const FAKE_WEBHOOK_SECRET = 'whsec_fake_full_export_14637'
const FAKE_SHIPPING_TOKEN = 'ship_tok_fake_full_export_14637'

describe('sales orders & quotes full export redacts legacy provider secrets (#14637)', () => {
  beforeAll(() => {
    registerDefaultSalesProviders()
  })

  beforeEach(async () => {
    jest.clearAllMocks()
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { resolveOrganizationScopeForRequest } = await import(
      '@open-mercato/core/modules/directory/utils/organizationScope'
    )
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'viewer-1',
      tenantId: TENANT_ID,
      orgId: ORG_ID,
    })
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
      selectedId: ORG_ID,
      filterIds: [ORG_ID],
      allowedIds: [ORG_ID],
    })
  })

  function buildLegacyRows(numberColumn: 'order_number' | 'quote_number') {
    return [
      {
        id: DOC_A_ID,
        [numberColumn]: 'DOC-1',
        currency_code: 'USD',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        payment_method_snapshot: {
          id: 'pm-1',
          code: 'stripe',
          name: 'Stripe',
          providerKey: 'stripe',
          metadata: {
            providerSettings: {
              secretKey: FAKE_SECRET_KEY,
              webhookSecret: FAKE_WEBHOOK_SECRET,
              applicationFeePercent: 2.9,
            },
          },
        },
        shipping_method_snapshot: {
          id: 'sm-1',
          code: 'flat',
          name: 'Flat Rate',
          providerKey: 'flat-rate',
          metadata: {
            providerSettings: {
              apiToken: FAKE_SHIPPING_TOKEN,
              applyBaseRate: true,
            },
          },
        },
      },
      {
        id: DOC_B_ID,
        [numberColumn]: 'DOC-2',
        currency_code: 'USD',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        payment_method_snapshot: JSON.stringify({
          id: 'pm-2',
          code: 'stripe',
          name: 'Stripe',
          providerKey: 'stripe',
          metadata: {
            providerSettings: {
              secretKey: FAKE_SECRET_KEY,
              applicationFeePercent: 2.9,
            },
          },
        }),
        shipping_method_snapshot: JSON.stringify({
          id: 'sm-2',
          code: 'flat',
          name: 'Flat Rate',
          providerKey: 'flat-rate',
          metadata: {
            providerSettings: {
              apiToken: FAKE_SHIPPING_TOKEN,
              applyBaseRate: true,
            },
          },
        }),
      },
    ]
  }

  it.each([
    { label: 'orders', handler: getOrders, path: '/api/sales/orders', numberColumn: 'order_number' as const },
    { label: 'quotes', handler: getQuotes, path: '/api/sales/quotes', numberColumn: 'quote_number' as const },
  ])('$label full JSON export strips secrets with exact id and random UUID id while keeping non-secret settings', async ({
    handler,
    path,
    numberColumn,
  }) => {
    for (const queryId of [DOC_A_ID, RANDOM_ID]) {
      mockQueryEngine.query.mockResolvedValueOnce({
        items: buildLegacyRows(numberColumn),
        total: 2,
      })

      const res = await handler(
        new Request(`http://localhost${path}?id=${queryId}&format=json&exportScope=full`, { method: 'GET' }),
      )

      expect(res.status).toBe(200)
      const bodyText = await res.text()
      expect(bodyText).not.toContain(FAKE_SECRET_KEY)
      expect(bodyText).not.toContain(FAKE_WEBHOOK_SECRET)
      expect(bodyText).not.toContain(FAKE_SHIPPING_TOKEN)
      expect(bodyText).not.toContain('"secretKey"')
      expect(bodyText).not.toContain('"webhookSecret"')
      expect(bodyText).not.toContain('"apiToken"')

      const rows = JSON.parse(bodyText) as Array<Record<string, unknown>>
      expect(rows).toHaveLength(2)
      for (const row of rows) {
        const paymentSnapshot = row['Payment Method Snapshot'] as Record<string, unknown>
        const shippingSnapshot = row['Shipping Method Snapshot'] as Record<string, unknown>
        expect(paymentSnapshot.metadata).toBeUndefined()
        expect(paymentSnapshot.providerSettings).toEqual({ applicationFeePercent: 2.9 })
        expect(shippingSnapshot.metadata).toBeUndefined()
        expect(shippingSnapshot.providerSettings).toEqual({ applyBaseRate: true })
      }
    }
  })

  it.each([
    { label: 'orders', handler: getOrders, path: '/api/sales/orders', numberColumn: 'order_number' as const },
    { label: 'quotes', handler: getQuotes, path: '/api/sales/quotes', numberColumn: 'quote_number' as const },
  ])('$label full CSV export strips secrets while preserving non-secret settings', async ({
    handler,
    path,
    numberColumn,
  }) => {
    mockQueryEngine.query.mockResolvedValueOnce({
      items: buildLegacyRows(numberColumn),
      total: 2,
    })

    const res = await handler(
      new Request(`http://localhost${path}?id=${DOC_A_ID}&format=csv&exportScope=full`, { method: 'GET' }),
    )

    expect(res.status).toBe(200)
    const csvText = await res.text()
    expect(csvText).not.toContain(FAKE_SECRET_KEY)
    expect(csvText).not.toContain(FAKE_WEBHOOK_SECRET)
    expect(csvText).not.toContain(FAKE_SHIPPING_TOKEN)
    expect(csvText).not.toContain('secretKey')
    expect(csvText).not.toContain('webhookSecret')
    expect(csvText).not.toContain('apiToken')
    expect(csvText).toContain('applicationFeePercent')
    expect(csvText).toContain('applyBaseRate')
  })

  it('orders full export without id does not add snapshot columns when omitted from projection', async () => {
    mockQueryEngine.query.mockResolvedValueOnce({
      items: [
        {
          id: DOC_A_ID,
          order_number: 'DOC-1',
          currency_code: 'USD',
          organization_id: ORG_ID,
          tenant_id: TENANT_ID,
        },
      ],
      total: 1,
    })

    const res = await getOrders(
      new Request('http://localhost/api/sales/orders?format=json&exportScope=full', { method: 'GET' }),
    )

    expect(res.status).toBe(200)
    const rows = (await res.json()) as Array<Record<string, unknown>>
    expect(rows).toHaveLength(1)
    expect('Payment Method Snapshot' in rows[0]).toBe(false)
    expect('Shipping Method Snapshot' in rows[0]).toBe(false)
  })
})
