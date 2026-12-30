jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => 'localized:' + key }),
}))

jest.mock('@open-mercato/shared/modules/events', () => ({
  getDeclaredEvents: jest.fn(() => [
    {
      id: 'customers.person.created',
      module: 'customers',
      entity: 'person',
      label: 'Person Created',
      category: 'crud',
      payloadSchema: {
        fields: [
          { path: 'id', type: 'text' },
          { path: 'organizationId', type: 'text', optional: true },
          { path: 'tenantId', type: 'text', optional: true },
        ],
      },
    },
    {
      id: 'sales.order.placed',
      module: 'sales',
      entity: 'order',
      label: 'Order Placed',
      category: 'crud',
    },
    {
      id: 'catalog.product.created',
      module: 'catalog',
      entity: 'product',
      label: 'Product Created',
      category: 'crud',
      clientBroadcast: true,
      broadcastCoalescing: true,
    },
    {
      id: 'webhooks.delivery.lifecycle',
      module: 'webhooks',
      entity: 'delivery',
      label: 'Delivery Lifecycle',
      category: 'lifecycle',
      excludeFromTriggers: true,
    },
  ]),
}))

import { GET, metadata, openApi } from '../route'

function makeReq(url = 'http://localhost/api/events'): Request {
  return new Request(url)
}

describe('GET /api/events (core events module route)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('restricts the event catalog to authenticated workflow users', () => {
    expect(metadata.path).toBe('/events')
    expect(metadata.GET?.requireAuth).toBe(true)
    expect(metadata.GET?.requireFeatures).toEqual(['workflows.view'])
  })

  it('returns the full registry by default (excludeTriggerExcluded=true)', async () => {
    const res = await GET(makeReq())
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: Array<{ id: string }>; total: number }
    expect(body.total).toBe(3)
    expect(body.data.map((e) => e.id)).toEqual([
      'customers.person.created',
      'sales.order.placed',
      'catalog.product.created',
    ])
  })

  it('respects excludeTriggerExcluded=false and returns trigger-excluded events too', async () => {
    const res = await GET(makeReq('http://localhost/api/events?excludeTriggerExcluded=false'))
    const body = (await res.json()) as { total: number }
    expect(body.total).toBe(4)
  })

  it('filters by category', async () => {
    const res = await GET(makeReq('http://localhost/api/events?category=crud'))
    const body = (await res.json()) as { total: number; data: Array<{ category: string }> }
    expect(body.total).toBe(3)
    expect(body.data.every((e) => e.category === 'crud')).toBe(true)
  })

  it('filters by module', async () => {
    const res = await GET(makeReq('http://localhost/api/events?module=customers'))
    const body = (await res.json()) as { total: number; data: Array<{ module: string }> }
    expect(body.total).toBe(1)
    expect(body.data[0].module).toBe('customers')
  })

  it('exposes payloadSchema for events that declare one and omits it otherwise', async () => {
    const res = await GET(makeReq())
    const body = (await res.json()) as {
      data: Array<{ id: string; payloadSchema?: { fields: Array<{ path: string; type: string; optional?: boolean }> } }>
    }
    const typed = body.data.find((e) => e.id === 'customers.person.created')
    expect(typed?.payloadSchema).toEqual({
      fields: [
        { path: 'id', type: 'text' },
        { path: 'organizationId', type: 'text', optional: true },
        { path: 'tenantId', type: 'text', optional: true },
      ],
    })
    const untyped = body.data.find((e) => e.id === 'sales.order.placed')
    expect(untyped).toBeDefined()
    expect(untyped?.payloadSchema).toBeUndefined()
  })

  it('round-trips broadcastCoalescing for events that declare it and omits it otherwise', async () => {
    const res = await GET(makeReq())
    const body = (await res.json()) as { data: Array<{ id: string; broadcastCoalescing?: boolean }> }
    const coalesced = body.data.find((e) => e.id === 'catalog.product.created')
    expect(coalesced?.broadcastCoalescing).toBe(true)
    const notCoalesced = body.data.find((e) => e.id === 'sales.order.placed')
    expect(notCoalesced).toBeDefined()
    expect(notCoalesced?.broadcastCoalescing).toBeUndefined()
  })

  it('EVT-14: parses excludeTriggerExcluded booleans with parseBooleanWithDefault and rejects invalid category with 400', async () => {
    const zeroRes = await GET(makeReq('http://localhost/api/events?excludeTriggerExcluded=0'))
    expect(zeroRes.status).toBe(200)
    expect(((await zeroRes.json()) as { total: number }).total).toBe(4)

    const upperFalseRes = await GET(makeReq('http://localhost/api/events?excludeTriggerExcluded=FALSE'))
    expect(upperFalseRes.status).toBe(200)
    expect(((await upperFalseRes.json()) as { total: number }).total).toBe(4)

    const invalidCatRes = await GET(makeReq('http://localhost/api/events?category=not-a-category'))
    expect(invalidCatRes.status).toBe(400)
    expect(await invalidCatRes.json()).toMatchObject({ error: 'localized:events.errors.invalidQuery' })

    expect(openApi.methods.GET?.query).toBeDefined()
    expect(openApi.methods.GET?.errors?.map((e) => e.status)).toEqual(expect.arrayContaining([400, 401, 403]))
  })
})
