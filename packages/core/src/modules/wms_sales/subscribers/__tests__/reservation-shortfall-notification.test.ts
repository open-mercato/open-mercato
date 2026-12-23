import type { CreateFeatureNotificationServiceInput } from '@open-mercato/core/modules/notifications/lib/notificationService'
import handle from '../reservation-shortfall-notification'

type CreateForFeatureInput = Pick<CreateFeatureNotificationServiceInput, 'groupKey' | 'sourceEntityId' | 'bodyVariables'>

const createForFeatureMock = jest.fn(async (_input: CreateForFeatureInput, _ctx: unknown) => [])

jest.mock('@open-mercato/core/modules/notifications/lib/notificationService', () => ({
  resolveNotificationService: () => ({ createForFeature: createForFeatureMock }),
}))

describe('wms_sales reservation-shortfall-notification subscriber', () => {
  const queryEngine = { query: jest.fn(async () => ({ items: [{ id: 'variant-1', sku: 'SKU-1' }] })) }
  const ctx = {
    resolve: <T = unknown>(name: string): T => {
      if (name === 'queryEngine') return queryEngine as T
      throw new Error(`[internal] unexpected resolve: ${name}`)
    },
  }

  const buildPayload = (orderId: string, shortfallQuantity: number) => ({
    orderId,
    orderNumber: `SO-${orderId}`,
    shortfalls: [
      { catalogVariantId: 'variant-1', requiredQuantity: 5, reservedQuantity: 5 - shortfallQuantity, shortfallQuantity },
    ],
    tenantId: 'tenant-1',
    organizationId: 'org-1',
  })

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('groups repeated shortfalls for the same order under one notification key', async () => {
    await handle(buildPayload('order-1', 5), ctx)
    await handle(buildPayload('order-1', 3), ctx)

    expect(createForFeatureMock).toHaveBeenCalledTimes(2)
    const [first, second] = createForFeatureMock.mock.calls.map(([input]) => input)
    expect(first.groupKey).toBe('wms.inventory.reservation_shortfall:order-1')
    expect(second.groupKey).toBe(first.groupKey)
    expect(second.bodyVariables?.shortfallQuantity).toBe('3')
    expect(createForFeatureMock.mock.calls[1][1]).toEqual({ tenantId: 'tenant-1', organizationId: 'org-1' })
  })

  it('keeps shortfall notifications for different orders apart', async () => {
    await handle(buildPayload('order-1', 5), ctx)
    await handle(buildPayload('order-2', 5), ctx)

    const [first, second] = createForFeatureMock.mock.calls.map(([input]) => input)
    expect(first.groupKey).toBe('wms.inventory.reservation_shortfall:order-1')
    expect(second.groupKey).toBe('wms.inventory.reservation_shortfall:order-2')
  })
})
