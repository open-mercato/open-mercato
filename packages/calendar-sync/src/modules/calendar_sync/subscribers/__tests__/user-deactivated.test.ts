import { User } from '@open-mercato/core/modules/auth/data/entities'
import { CalendarConnection } from '../../data/entities'
import handle, { metadata } from '../user-deactivated'
import { enqueueLifecycleReconcile } from '../../lib/queues'

jest.mock('../../lib/queues', () => ({
  enqueueLifecycleReconcile: jest.fn(async () => undefined),
}))

function makeCtx(em: { findOne: jest.Mock; find: jest.Mock }) {
  return {
    resolve: <T>(name: string): T => {
      if (name === 'em') return { fork: () => em } as unknown as T
      return null as unknown as T
    },
  }
}

describe('calendar_sync:user-deactivated subscriber', () => {
  beforeEach(() => jest.clearAllMocks())

  it('subscribes persistently to auth.user.updated', () => {
    expect(metadata).toEqual({
      event: 'auth.user.updated',
      persistent: true,
      id: 'calendar_sync:user-deactivated',
    })
  })

  it('no-ops when payload is incomplete or user is still active', async () => {
    const findOne = jest.fn(async () => ({ id: 'u-1', isConfirmed: true }))
    const find = jest.fn()
    await handle({ id: 'u-1' }, makeCtx({ findOne, find }))
    await handle({ id: 'u-1', tenantId: 't-1' }, makeCtx({ findOne, find }))
    expect(find).not.toHaveBeenCalled()
    expect(enqueueLifecycleReconcile).not.toHaveBeenCalled()
  })

  it('enqueues lifecycle reconcile for each non-paused connection owned by a deactivated user', async () => {
    const findOne = jest.fn(async () => ({ id: 'u-1', isConfirmed: false }))
    const find = jest.fn(async () => [
      { id: 'conn-1', channelId: 'ch-1', tenantId: 't-1', organizationId: 'o-1', status: 'active' },
      { id: 'conn-2', channelId: 'ch-1', tenantId: 't-1', organizationId: 'o-1', status: 'error' },
      { id: 'conn-3', channelId: 'ch-2', tenantId: 't-1', organizationId: 'o-2', status: 'active' },
    ])

    await handle({ id: 'u-1', tenantId: 't-1', organizationId: 'o-1' }, makeCtx({ findOne, find }))

    expect(findOne).toHaveBeenCalledWith(
      User,
      { id: 'u-1', tenantId: 't-1', deletedAt: null },
      { fields: ['id', 'isConfirmed'] },
    )
    expect(find).toHaveBeenCalledWith(CalendarConnection, {
      userId: 'u-1',
      tenantId: 't-1',
      deletedAt: null,
      status: { $ne: 'paused' },
    })
    expect(enqueueLifecycleReconcile).toHaveBeenCalledTimes(2)
    expect(enqueueLifecycleReconcile).toHaveBeenCalledWith({
      channelId: 'ch-1',
      tenantId: 't-1',
      organizationId: 'o-1',
    })
    expect(enqueueLifecycleReconcile).toHaveBeenCalledWith({
      channelId: 'ch-2',
      tenantId: 't-1',
      organizationId: 'o-2',
    })
  })
})
