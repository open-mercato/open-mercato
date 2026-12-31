const mockCreateForFeature = jest.fn()
jest.mock('@open-mercato/core/modules/notifications/lib/notificationService', () => ({
  resolveNotificationService: () => ({ createForFeature: (...args: unknown[]) => mockCreateForFeature(...args) }),
}))
const mockReport = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => mockReport(...args),
}))

const mockSalesEnabled = { registry: false, sales: true }
jest.mock('@open-mercato/shared/security/enabledModulesRegistry', () => ({
  hasEnabledModulesRegistry: () => mockSalesEnabled.registry,
  isModuleEnabled: (moduleId: string) => moduleId !== 'sales' || mockSalesEnabled.sales,
}))

import { notifyCheckoutAttentionRequired } from '../opsNotification'

const container = { resolve: jest.fn() }
const input = {
  tenantId: 'tenant-1',
  organizationId: 'org-1',
  sessionId: 'session-1',
  attempt: 2,
  failureCode: 'totals_mismatch',
  salesOrderId: 'order-1',
  orderNumber: 'SO-0001',
}

describe('notifyCheckoutAttentionRequired (§10.1)', () => {
  beforeEach(() => {
    mockCreateForFeature.mockReset()
    mockReport.mockReset()
  })

  it('notifies staff with checkout.sessions.view, deduped per session, attempt and failure code, with no PII', async () => {
    await notifyCheckoutAttentionRequired(container, input)
    const [notification, ctx] = mockCreateForFeature.mock.calls[0]
    expect(ctx).toEqual({ tenantId: 'tenant-1', organizationId: 'org-1' })
    expect(notification).toEqual(expect.objectContaining({
      type: 'checkout.session.attentionRequired',
      requiredFeature: 'checkout.sessions.view',
      severity: 'warning',
      groupKey: 'session-1:2:totals_mismatch',
      linkHref: '/backend/sales/orders/order-1',
      sourceEntityId: 'session-1',
    }))
    expect(notification.bodyVariables).toEqual({ sessionId: 'session-1', attempt: '2', failureCode: 'totals_mismatch', orderNumber: 'SO-0001' })
  })

  it('has no order link when the sales module is disabled', async () => {
    Object.assign(mockSalesEnabled, { registry: true, sales: false })
    try {
      await notifyCheckoutAttentionRequired(container, input)
    } finally {
      Object.assign(mockSalesEnabled, { registry: false, sales: true })
    }
    const [notification] = mockCreateForFeature.mock.calls[0]
    expect(notification.linkHref).toBeUndefined()
  })

  it('has no link before an order exists', async () => {
    await notifyCheckoutAttentionRequired(container, { ...input, salesOrderId: null, orderNumber: null, failureCode: 'status_entry_missing' })
    const [notification] = mockCreateForFeature.mock.calls[0]
    expect(notification.linkHref).toBeUndefined()
    expect(notification.groupKey).toBe('session-1:2:status_entry_missing')
  })

  it('reports a failed notify and never throws', async () => {
    mockCreateForFeature.mockRejectedValueOnce(new Error('db down'))
    await expect(notifyCheckoutAttentionRequired(container, input)).resolves.toBeUndefined()
    expect(mockReport).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ code: 'checkout.attention_notification_failed' }))
  })
})
