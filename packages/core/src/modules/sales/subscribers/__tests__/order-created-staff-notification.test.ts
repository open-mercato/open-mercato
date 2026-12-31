/** @jest-environment node */

const createForFeatureMock = jest.fn(async (..._args: unknown[]) => [])
const reportTelemetryErrorMock = jest.fn()

jest.mock('../../../notifications/lib/notificationService', () => ({
  resolveNotificationService: () => ({ createForFeature: createForFeatureMock }),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: (...args: unknown[]) => reportTelemetryErrorMock(...args),
}))

import handle, { metadata } from '../order-created-staff-notification'
import type { OrderCreatedStaffNotificationPayload } from '../../lib/orderLifecycleEvents'

const ORDER_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ORG_ID = '33333333-3333-4333-8333-333333333333'

const basePayload: OrderCreatedStaffNotificationPayload = {
  orderId: ORDER_ID,
  orderNumber: 'SO-42',
  grandTotalGrossAmount: '149.50',
  currencyCode: 'EUR',
  tenantId: TENANT_ID,
  organizationId: ORG_ID,
}

describe('sales:order-created-staff-notification subscriber', () => {
  beforeEach(() => {
    createForFeatureMock.mockReset()
    createForFeatureMock.mockResolvedValue([])
    reportTelemetryErrorMock.mockReset()
  })

  it('declares persistent subscriber metadata for sales.order.staff_notification.requested', () => {
    expect(metadata).toEqual({
      event: 'sales.order.staff_notification.requested',
      persistent: true,
      id: 'sales:order-created-staff-notification',
    })
  })

  it('invokes createForFeature with the sales.order.created payload and scope', async () => {
    await handle(basePayload, {
      resolve: jest.fn(),
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })

    expect(createForFeatureMock).toHaveBeenCalledTimes(1)
    expect(createForFeatureMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'sales.order.created',
        requiredFeature: 'sales.orders.manage',
        bodyVariables: {
          orderNumber: 'SO-42',
          total: ' (149.50 EUR)',
          totalAmount: '149.50 EUR',
        },
        sourceEntityType: 'sales:order',
        sourceEntityId: ORDER_ID,
        linkHref: `/backend/sales/orders/${ORDER_ID}`,
      }),
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
  })

  it('prefers trusted subscriber context scope over payload scope', async () => {
    const trustedTenantId = '44444444-4444-4444-8444-444444444444'
    const trustedOrgId = '55555555-5555-4555-8555-555555555555'

    await handle(basePayload, {
      resolve: jest.fn(),
      tenantId: trustedTenantId,
      organizationId: trustedOrgId,
    })

    expect(createForFeatureMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'sales.order.created', sourceEntityId: ORDER_ID }),
      { tenantId: trustedTenantId, organizationId: trustedOrgId },
    )
  })

  it('falls back to payload scope when subscriber context omits trusted scope', async () => {
    await handle(basePayload, { resolve: jest.fn() })

    expect(createForFeatureMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'sales.order.created', sourceEntityId: ORDER_ID }),
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
  })

  it('formats empty total variables when amount or currency is missing', async () => {
    await handle(
      { ...basePayload, grandTotalGrossAmount: null, currencyCode: null },
      { resolve: jest.fn(), tenantId: TENANT_ID, organizationId: null },
    )

    expect(createForFeatureMock).toHaveBeenCalledWith(
      expect.objectContaining({
        bodyVariables: {
          orderNumber: 'SO-42',
          total: '',
          totalAmount: '',
        },
      }),
      { tenantId: TENANT_ID, organizationId: null },
    )
  })

  it('skips invalid payloads without orderId or tenantId', async () => {
    await handle({ ...basePayload, orderId: '' }, { resolve: jest.fn(), tenantId: TENANT_ID, organizationId: ORG_ID })
    await handle({ ...basePayload, tenantId: '' }, { resolve: jest.fn() })

    expect(createForFeatureMock).not.toHaveBeenCalled()
  })

  it('logs and reports telemetry errors when createForFeature rejects', async () => {
    const failure = new Error('[internal] notifications down')
    createForFeatureMock.mockRejectedValueOnce(failure)

    await expect(
      handle(basePayload, { resolve: jest.fn(), tenantId: TENANT_ID, organizationId: ORG_ID }),
    ).resolves.toBeUndefined()

    expect(reportTelemetryErrorMock).toHaveBeenCalledWith(failure, {
      module: 'sales',
      code: 'sales.order_created_notification_failed',
      attributes: { orderId: ORDER_ID },
    })
  })
})
