import { Message } from '../../data/entities'

const emitMessagesEventMock = jest.fn(async () => {})
const withAdvisoryXactLockMock = jest.fn(async (em: unknown, _key: string, fn: (tx: unknown) => Promise<unknown>) => fn(em))

jest.mock('../../events', () => ({
  emitMessagesEvent: (...args: unknown[]) => emitMessagesEventMock(...args),
}))

jest.mock('@open-mercato/shared/lib/db/advisoryLock', () => ({
  withAdvisoryXactLock: (...args: unknown[]) => withAdvisoryXactLockMock(...args),
}))

import { settleExternalParticipants } from '../externalParticipants'

describe('settleExternalParticipants — delivery_finished author scoping (#13961)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('scopes messages.message.delivery_finished to the message author via recipientUserId', async () => {
    const em = {
      nativeUpdate: jest.fn(async () => 1),
      count: jest.fn(async (_entity: unknown, where: { deliveryStatus?: string }) => {
        if (where.deliveryStatus === 'pending') return 0
        if (where.deliveryStatus === 'sent') return 2
        return 0
      }),
      findOne: jest.fn(async (entity: unknown) => {
        if (entity === Message) return { senderUserId: 'author-1' }
        return null
      }),
    }

    const result = await settleExternalParticipants(
      em as never,
      { messageId: 'msg-1', tenantId: 'tenant-1', organizationId: 'org-1' },
      { sent: ['p-1'] },
    )

    expect(result).toEqual({ finished: true })
    expect(emitMessagesEventMock).toHaveBeenCalledWith(
      'messages.message.delivery_finished',
      {
        messageId: 'msg-1',
        sentCount: 2,
        failedCount: 0,
        recipientUserId: 'author-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      },
      { persistent: true, tenantId: 'tenant-1', organizationId: 'org-1' },
    )
  })
})
