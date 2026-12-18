import type { UpgradeActionContext } from '@open-mercato/shared/modules/upgrade-actions'
import action from '../0.11.0-purge-terminal-system-email-errors'
import { upgradeActions } from '../../upgrades'
import { SystemEmailDelivery } from '../../data/entities'

describe('historical terminal system email diagnostic cleanup', () => {
  it('is discoverable as an explicit tenant-wide action without an inverse', () => {
    expect(upgradeActions).toContain(action)
    expect(action.scope).toBe('tenant')
    expect(action.down).toBeUndefined()
  })

  it('atomically targets only terminal diagnostics in the selected tenant', async () => {
    const nativeUpdate = jest.fn().mockResolvedValue(3)
    await action.run({
      tenantId: 'selected-tenant',
      organizationId: 'selected-organization',
      em: { nativeUpdate },
    } as unknown as UpgradeActionContext)
    expect(nativeUpdate).toHaveBeenCalledTimes(1)
    expect(nativeUpdate).toHaveBeenCalledWith(SystemEmailDelivery, {
      tenantId: 'selected-tenant',
      status: { $in: ['sent', 'failed'] },
      lastError: { $ne: null },
    }, { lastError: null })
  })

  it('propagates failure so the runner cannot mark an incomplete cleanup as done', async () => {
    const failure = new Error('[internal] fixture update failed')
    await expect(action.run({
      tenantId: 'selected-tenant',
      em: { nativeUpdate: jest.fn().mockRejectedValue(failure) },
    } as unknown as UpgradeActionContext)).rejects.toBe(failure)
  })
})
