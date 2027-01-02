/** @jest-environment node */

import { registerDefaultSalesProviders } from '../../lib/providers/defaultProviders'

const capturedConfigs: Record<string, any> = {}

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: (config: any) => {
    const key = config?.indexer?.entityType ?? config?.list?.entityId ?? 'unknown'
    capturedConfigs[key] = config
    return {
      metadata: config.metadata,
      GET: jest.fn(),
      POST: jest.fn(),
      PUT: jest.fn(),
      DELETE: jest.fn(),
    }
  },
}))

jest.mock('#generated/entities.ids.generated', () => ({
  E: {
    sales: {
      sales_payment_method: 'sales:sales_payment_method',
      sales_shipping_method: 'sales:sales_shipping_method',
      sales_order: 'sales:sales_order',
      sales_quote: 'sales:sales_quote',
      sales_order_adjustment: 'sales:sales_order_adjustment',
      sales_quote_adjustment: 'sales:sales_quote_adjustment',
      sales_channel: 'sales:sales_channel',
    },
  },
}))

const FAKE_SECRET_KEY = 'sk_test_fake_route_read_13924'
const FAKE_WEBHOOK_SECRET = 'whsec_fake_route_read_13924'
const FAKE_SHIPPING_TOKEN = 'ship_tok_fake_route_read_13924'

describe('sales API routes redact legacy stored provider secrets on read (#13924)', () => {
  beforeAll(async () => {
    registerDefaultSalesProviders()
    await import('../payment-methods/route')
    await import('../shipping-methods/route')
    await import('../order-adjustments/route')
    await import('../quote-adjustments/route')
    await import('../orders/route')
    await import('../quotes/route')
  })

  it('payment-methods GET transformItem strips secrets from existing metadata and providerSettings', () => {
    const transform = capturedConfigs['sales:sales_payment_method'].list.transformItem
    const row = transform({
      id: 'pm-1',
      name: 'Stripe',
      code: 'stripe',
      provider_key: 'stripe',
      is_active: true,
      metadata: {
        providerSettings: {
          secretKey: FAKE_SECRET_KEY,
          webhookSecret: FAKE_WEBHOOK_SECRET,
          publishableKey: 'pk_test_fake_13924',
          applicationFeePercent: 2.9,
          applicationFeeFlat: '0.30',
        },
        displayNote: 'Card',
      },
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
    })

    expect(row.providerSettings).toEqual({
      publishableKey: 'pk_test_fake_13924',
      applicationFeePercent: 2.9,
      applicationFeeFlat: '0.30',
    })
    expect(row.metadata).toEqual({
      displayNote: 'Card',
      providerSettings: {
        publishableKey: 'pk_test_fake_13924',
        applicationFeePercent: 2.9,
        applicationFeeFlat: '0.30',
      },
    })
    expect(JSON.stringify(row)).not.toContain(FAKE_SECRET_KEY)
    expect(JSON.stringify(row)).not.toContain(FAKE_WEBHOOK_SECRET)
  })

  it('shipping-methods GET transformItem strips secrets from existing metadata and providerSettings', () => {
    const transform = capturedConfigs['sales:sales_shipping_method'].list.transformItem
    const row = transform({
      id: 'sm-1',
      name: 'Flat Rate',
      code: 'flat',
      provider_key: 'flat-rate',
      is_active: true,
      metadata: {
        providerSettings: {
          apiToken: FAKE_SHIPPING_TOKEN,
          applyBaseRate: true,
        },
      },
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
    })

    expect(row.providerSettings).toEqual({ applyBaseRate: true })
    expect(JSON.stringify(row)).not.toContain(FAKE_SHIPPING_TOKEN)
  })

  it('orders and quotes GET transformItem redact legacy snapshots on existing DB rows', () => {
    for (const entityKey of ['sales:sales_order', 'sales:sales_quote']) {
      const transform = capturedConfigs[entityKey].list.transformItem
      const row = transform({
        id: 'doc-1',
        order_number: 'ORD-1',
        quote_number: 'Q-1',
        currency_code: 'USD',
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
      })

      expect(row.paymentMethodSnapshot).toEqual({
        id: 'pm-1',
        code: 'stripe',
        name: 'Stripe',
        providerKey: 'stripe',
        providerSettings: {
          applicationFeePercent: 2.9,
        },
      })
      expect(row.shippingMethodSnapshot).toEqual({
        id: 'sm-1',
        code: 'flat',
        name: 'Flat Rate',
        providerKey: 'flat-rate',
        providerSettings: {
          applyBaseRate: true,
        },
      })
      expect(JSON.stringify(row)).not.toContain(FAKE_SECRET_KEY)
      expect(JSON.stringify(row)).not.toContain(FAKE_WEBHOOK_SECRET)
      expect(JSON.stringify(row)).not.toContain(FAKE_SHIPPING_TOKEN)
    }
  })

  it('order-adjustments and quote-adjustments GET transformItem redact provider adjustment metadata', () => {
    for (const entityKey of ['sales:sales_order_adjustment', 'sales:sales_quote_adjustment']) {
      const transform = capturedConfigs[entityKey].list.transformItem
      const providerAdj = transform({
        id: 'adj-1',
        calculator_key: 'payment-provider:stripe',
        metadata: {
          secretKey: FAKE_SECRET_KEY,
          webhookSecret: FAKE_WEBHOOK_SECRET,
          applicationFeePercent: 2.9,
        },
      })
      expect(providerAdj.metadata).toEqual({ applicationFeePercent: 2.9 })
      expect(JSON.stringify(providerAdj)).not.toContain(FAKE_SECRET_KEY)

      const customAdj = transform({
        id: 'adj-2',
        calculator_key: null,
        metadata: { couponToken: 'KEEP_NON_PROVIDER' },
      })
      expect(customAdj.metadata).toEqual({ couponToken: 'KEEP_NON_PROVIDER' })
    }
  })

  it('orders and quotes afterList redacts raw snake_case snapshots used by full exports (#14637)', async () => {
    for (const entityKey of ['sales:sales_order', 'sales:sales_quote']) {
      const afterList = capturedConfigs[entityKey].hooks.afterList
      const payload: { items: Array<Record<string, unknown>> } = {
        items: [
          {
            id: '11111111-1111-4111-8111-111111111111',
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
            id: '22222222-2222-4222-8222-222222222222',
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
          {
            id: '33333333-3333-4333-8333-333333333333',
            payment_method_snapshot: null,
            shipping_method_snapshot: null,
          },
          {
            id: '44444444-4444-4444-8444-444444444444',
            order_number: 'ORD-NO-SNAPSHOT-COLS',
          },
        ],
      }

      await afterList(payload, {
        auth: { sub: 'user-1', tenantId: null, orgId: null },
        container: { resolve: () => undefined },
        query: { format: 'json', exportScope: 'full' },
        exportFormat: 'json',
      })

      expect(payload.items[0].payment_method_snapshot).toEqual({
        id: 'pm-1',
        code: 'stripe',
        name: 'Stripe',
        providerKey: 'stripe',
        providerSettings: {
          applicationFeePercent: 2.9,
        },
      })
      expect(payload.items[0].shipping_method_snapshot).toEqual({
        id: 'sm-1',
        code: 'flat',
        name: 'Flat Rate',
        providerKey: 'flat-rate',
        providerSettings: {
          applyBaseRate: true,
        },
      })
      expect(payload.items[1].payment_method_snapshot).toEqual({
        id: 'pm-2',
        code: 'stripe',
        name: 'Stripe',
        providerKey: 'stripe',
        providerSettings: {
          applicationFeePercent: 2.9,
        },
      })
      expect(payload.items[1].shipping_method_snapshot).toEqual({
        id: 'sm-2',
        code: 'flat',
        name: 'Flat Rate',
        providerKey: 'flat-rate',
        providerSettings: {
          applyBaseRate: true,
        },
      })
      expect(payload.items[2].payment_method_snapshot).toBeNull()
      expect(payload.items[2].shipping_method_snapshot).toBeNull()
      expect('payment_method_snapshot' in payload.items[3]).toBe(false)
      expect('shipping_method_snapshot' in payload.items[3]).toBe(false)
      expect(JSON.stringify(payload)).not.toContain(FAKE_SECRET_KEY)
      expect(JSON.stringify(payload)).not.toContain(FAKE_WEBHOOK_SECRET)
      expect(JSON.stringify(payload)).not.toContain(FAKE_SHIPPING_TOKEN)
    }
  })

  it('orders and quotes afterList redacts camelCase snapshots if present (ORM fallback defense-in-depth)', async () => {
    for (const entityKey of ['sales:sales_order', 'sales:sales_quote']) {
      const afterList = capturedConfigs[entityKey].hooks.afterList
      const payload: { items: Array<Record<string, unknown>> } = {
        items: [
          {
            id: '55555555-5555-4555-8555-555555555555',
            paymentMethodSnapshot: {
              id: 'pm-3',
              code: 'stripe',
              providerKey: 'stripe',
              metadata: {
                providerSettings: {
                  secretKey: FAKE_SECRET_KEY,
                  applicationFeePercent: 2.9,
                },
              },
            },
            shippingMethodSnapshot: {
              id: 'sm-3',
              code: 'flat',
              providerKey: 'flat-rate',
              metadata: {
                providerSettings: {
                  apiToken: FAKE_SHIPPING_TOKEN,
                  applyBaseRate: true,
                },
              },
            },
          },
        ],
      }

      await afterList(payload, {
        auth: { sub: 'user-1', tenantId: null, orgId: null },
        container: { resolve: () => undefined },
        query: { format: 'json', exportScope: 'full' },
        exportFormat: 'json',
      })

      expect(payload.items[0].paymentMethodSnapshot).toEqual({
        id: 'pm-3',
        code: 'stripe',
        providerKey: 'stripe',
        providerSettings: {
          applicationFeePercent: 2.9,
        },
      })
      expect(payload.items[0].shippingMethodSnapshot).toEqual({
        id: 'sm-3',
        code: 'flat',
        providerKey: 'flat-rate',
        providerSettings: {
          applyBaseRate: true,
        },
      })
      expect(JSON.stringify(payload)).not.toContain(FAKE_SECRET_KEY)
      expect(JSON.stringify(payload)).not.toContain(FAKE_SHIPPING_TOKEN)
    }
  })
})
