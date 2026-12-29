import type { UpgradeActionContext } from '@open-mercato/shared/modules/upgrade-actions'
import action, { DISABLED_PERSONAL_SES_CHANNEL_ERROR } from '../0.12.0-disable-personal-ses-channels'
import { upgradeActions } from '../../upgrades'
import { CommunicationChannel } from '../../data/entities'

describe('disable personal SES channels upgrade action', () => {
  it('is discoverable as a tenant-wide forward-only upgrade action for 0.12.0', () => {
    expect(upgradeActions).toContain(action)
    expect(action.id).toBe('communication_channels.disable-personal-ses-channels')
    expect(action.version).toBe('0.12.0')
    expect(action.scope).toBe('tenant')
    expect(action.down).toBeUndefined()
  })

  it('disables only active or non-disconnected personal SES channels in the selected tenant', async () => {
    const nativeUpdate = jest.fn().mockResolvedValue(2)
    await action.run({
      tenantId: 'selected-tenant',
      organizationId: 'selected-organization',
      em: { nativeUpdate },
    } as unknown as UpgradeActionContext)

    expect(nativeUpdate).toHaveBeenCalledTimes(1)
    expect(nativeUpdate).toHaveBeenCalledWith(
      CommunicationChannel,
      {
        tenantId: 'selected-tenant',
        providerKey: 'ses',
        userId: { $ne: null },
        deletedAt: null,
        $or: [
          { isActive: true },
          { isPrimary: true },
          { status: { $ne: 'disconnected' } },
        ],
      },
      {
        isActive: false,
        isPrimary: false,
        status: 'disconnected',
        lastError: DISABLED_PERSONAL_SES_CHANNEL_ERROR,
        updatedAt: expect.any(Date),
      },
    )
  })

  it('propagates failure so the runner cannot mark an incomplete upgrade as completed', async () => {
    const failure = new Error('[internal] fixture update failed')
    await expect(
      action.run({
        tenantId: 'selected-tenant',
        em: { nativeUpdate: jest.fn().mockRejectedValue(failure) },
      } as unknown as UpgradeActionContext),
    ).rejects.toBe(failure)
  })
})
