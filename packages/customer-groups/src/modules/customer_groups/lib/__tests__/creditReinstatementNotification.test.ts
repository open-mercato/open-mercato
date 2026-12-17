import type { EntityManager } from '@mikro-orm/postgresql'
import { notifyCreditReinstatementRefused } from '../creditReinstatementNotification'

const mockCreateBatch = jest.fn()
const mockCreateForFeature = jest.fn()

jest.mock('@open-mercato/core/modules/notifications/lib/notificationService', () => ({
  resolveNotificationService: () => ({ createBatch: mockCreateBatch, createForFeature: mockCreateForFeature }),
}))

jest.mock('@open-mercato/shared/security/enabledModulesRegistry', () => ({
  isModuleEnabled: () => true,
}))

const scope = { tenantId: 'tenant', organizationId: 'organization' }
const container = { resolve: jest.fn() }
const orderNotification = {
  sourceEntityId: 'order',
  type: 'customer_groups.credit.reinstatement_refused',
  linkHref: '/backend/sales/orders/order',
  groupKey: 'customer_groups.credit.reinstatement_refused:order',
}

describe('credit reinstatement refusal notifications', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  test('uses the account manager assignment in the order scope', async () => {
    const execute = jest.fn().mockResolvedValue([{ user_id: 'manager' }])
    const em = { execute } as unknown as EntityManager

    await notifyCreditReinstatementRefused(container, em, scope, 'order', 'customer')
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining('tenant_id = ? and organization_id = ?'),
      [scope.tenantId, scope.organizationId, 'customer'],
    )
    expect(mockCreateBatch).toHaveBeenCalledWith(
      expect.objectContaining({ ...orderNotification, recipientUserIds: ['manager'] }),
      scope,
      { skipExistingGroup: true },
    )
    expect(mockCreateForFeature).not.toHaveBeenCalled()
  })

  test('falls back to credit managers in the organization', async () => {
    const em = { execute: jest.fn().mockResolvedValue([]) } as unknown as EntityManager

    await notifyCreditReinstatementRefused(container, em, scope, 'order', 'customer')
    expect(mockCreateForFeature).toHaveBeenCalledWith(
      expect.objectContaining({
        ...orderNotification,
        requiredFeature: 'customer_groups.credit.manage',
        restrictRecipientsToOrganization: true,
      }),
      scope,
    )
    expect(mockCreateBatch).not.toHaveBeenCalled()
  })
})
