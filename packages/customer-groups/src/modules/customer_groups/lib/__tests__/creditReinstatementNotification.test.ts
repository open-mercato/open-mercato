import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { notifyCreditReinstatementRefused } from '../creditReinstatementNotification'

const mockCreateBatch = jest.fn()
const mockCreateForFeature = jest.fn()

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
    container.resolve.mockReturnValue({ createBatch: mockCreateBatch, createForFeature: mockCreateForFeature })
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

  test('falls back to credit managers when the account manager is not a live user of the organization', async () => {
    const em = { execute: jest.fn().mockResolvedValue([{ user_id: 'manager' }]) } as unknown as EntityManager
    mockCreateBatch.mockRejectedValueOnce(new CrudHttpError(404, { error: 'Notification recipient not found' }))

    await notifyCreditReinstatementRefused(container, em, scope, 'order', 'customer')
    expect(mockCreateBatch).toHaveBeenCalledTimes(1)
    expect(mockCreateForFeature).toHaveBeenCalledWith(
      expect.objectContaining({
        ...orderNotification,
        requiredFeature: 'customer_groups.credit.manage',
        restrictRecipientsToOrganization: true,
      }),
      scope,
    )
  })

  test('does not query recipients when the optional service is unregistered', async () => {
    container.resolve.mockReturnValue(undefined)
    const execute = jest.fn()

    await notifyCreditReinstatementRefused(container, { execute } as unknown as EntityManager, scope, 'order', 'customer')

    expect(container.resolve).toHaveBeenCalledWith('notificationService', { allowUnregistered: true })
    expect(execute).not.toHaveBeenCalled()
    expect(mockCreateBatch).not.toHaveBeenCalled()
    expect(mockCreateForFeature).not.toHaveBeenCalled()
  })

  test('propagates failure to construct the registered service', async () => {
    const failure = new Error('[internal] notification service construction failed')
    container.resolve.mockImplementationOnce(() => { throw failure })
    const execute = jest.fn()

    await expect(notifyCreditReinstatementRefused(container, { execute } as unknown as EntityManager, scope, 'order', 'customer')).rejects.toThrow(failure)

    expect(execute).not.toHaveBeenCalled()
  })

})
