const mockCreateForFeature = jest.fn(async (..._args: unknown[]) => [])
const mockReportTelemetryError = jest.fn()
const mockEnabledModules = new Set(['notifications', 'customers'])

jest.mock('@open-mercato/shared/security/enabledModulesRegistry', () => ({
  isModuleEnabled: (moduleId: string) => mockEnabledModules.has(moduleId),
}))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => mockReportTelemetryError(...args),
}))

import { notifyMerchantDecidersOfApprovalRequested } from '../approvalNotifications'

const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
const input = {
  approvalId: 'approval-1',
  customerId: 'company-1',
  amountGross: { amount: '179.9982', currencyCode: 'EUR', currencyDecimalPlaces: 2 },
}

function makeContainer(registered = true) {
  return {
    resolve: (name: string) => {
      if (registered && name === 'notificationService') return { createForFeature: mockCreateForFeature }
      const error = new Error(`Could not resolve '${name}'.`)
      error.name = 'AwilixResolutionError'
      throw error
    },
  }
}

describe('notifyMerchantDecidersOfApprovalRequested', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockEnabledModules.clear()
    mockEnabledModules.add('notifications')
    mockEnabledModules.add('customers')
  })

  it('fans out to the organization’s staff deciders with the exact amount, a group key and the company link', async () => {
    await notifyMerchantDecidersOfApprovalRequested(makeContainer(), scope, input)

    expect(mockCreateForFeature).toHaveBeenCalledTimes(1)
    expect(mockCreateForFeature).toHaveBeenCalledWith(expect.objectContaining({
      type: 'customer_groups.approval.requested',
      requiredFeature: 'customer_groups.approvals.decide',
      restrictRecipientsToOrganization: true,
      titleKey: 'customer_groups.notifications.approvalRequested.title',
      bodyKey: 'customer_groups.notifications.approvalRequested.body',
      bodyVariables: { amount: '179.9982', currencyCode: 'EUR' },
      sourceEntityType: 'customer_groups:customer_purchase_approval',
      sourceEntityId: 'approval-1',
      groupKey: 'customer_groups.approval.requested:approval-1',
      linkHref: '/backend/customers/companies-v2/company-1',
      expiresAt: expect.any(String),
    }), scope)
  })

  it('sends no link when the customers module is disabled', async () => {
    mockEnabledModules.delete('customers')
    await notifyMerchantDecidersOfApprovalRequested(makeContainer(), scope, input)
    const [payload] = mockCreateForFeature.mock.calls[0] as [Record<string, unknown>]
    expect(payload.linkHref).toBeUndefined()
  })

  it('does nothing when notifications are disabled or the service is not registered', async () => {
    await notifyMerchantDecidersOfApprovalRequested(makeContainer(false), scope, input)
    mockEnabledModules.delete('notifications')
    await notifyMerchantDecidersOfApprovalRequested(makeContainer(), scope, input)
    expect(mockCreateForFeature).not.toHaveBeenCalled()
  })

  it('reports and rethrows a failed fan-out', async () => {
    mockCreateForFeature.mockRejectedValueOnce(new Error('fan-out failed'))
    await expect(notifyMerchantDecidersOfApprovalRequested(makeContainer(), scope, input)).rejects.toThrow('fan-out failed')
    expect(mockReportTelemetryError).toHaveBeenCalledWith(expect.any(Error), {
      module: 'customer_groups',
      code: 'customer_groups.approval_notification_failed',
      attributes: { tenantId: 'tenant-1', organizationId: 'org-1', approvalId: 'approval-1', kind: 'requested' },
    })
  })
})
