import { User } from '@open-mercato/core/modules/auth/data/entities'
import { Message } from '../../data/entities'

const findOneWithDecryptionMock = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
}))

import handler, { metadata } from '../cancel-scheduled-on-user-deactivated'

const tenantId = '22222222-2222-4222-8222-222222222222'
const organizationId = '33333333-3333-4333-8333-333333333333'
const userId = '44444444-4444-4444-8444-444444444444'

function createCtx() {
  const em = { nativeUpdate: jest.fn(async () => 2) }
  return { em, ctx: { resolve: jest.fn(() => ({ fork: () => em })) as never } }
}

describe('messages:cancel-scheduled-on-user-deactivated', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('subscribes persistently to auth.user.updated', () => {
    expect(metadata).toEqual({
      event: 'auth.user.updated',
      persistent: true,
      id: 'messages:cancel-scheduled-on-user-deactivated',
    })
  })

  it('turns a deactivated author\'s scheduled messages into drafts within the tenant', async () => {
    findOneWithDecryptionMock.mockResolvedValueOnce({ id: userId, isConfirmed: false })
    const { em, ctx } = createCtx()

    await handler({ id: userId, tenantId, organizationId }, ctx)

    expect(findOneWithDecryptionMock).toHaveBeenCalledWith(
      em,
      User,
      { id: userId, tenantId, deletedAt: null },
      { fields: ['id', 'isConfirmed'] },
      { tenantId, organizationId },
    )
    expect(em.nativeUpdate).toHaveBeenCalledWith(
      Message,
      { senderUserId: userId, tenantId, status: 'scheduled', deletedAt: null },
      { status: 'draft', isDraft: true, scheduledAt: null, updatedAt: expect.any(Date) },
    )
  })

  it('cancels scheduled messages across all organizations in the tenant without pinning organizationId', async () => {
    findOneWithDecryptionMock.mockResolvedValueOnce({ id: userId, isConfirmed: false })
    const { em, ctx } = createCtx()

    await handler({ id: userId, tenantId, organizationId }, ctx)

    const [, where] = em.nativeUpdate.mock.calls[0] as [unknown, Record<string, unknown>, unknown]
    expect(where).toEqual({ senderUserId: userId, tenantId, status: 'scheduled', deletedAt: null })
    expect(where).not.toHaveProperty('organizationId')
  })

  it('accepts the userId alias in the event payload', async () => {
    findOneWithDecryptionMock.mockResolvedValueOnce({ id: userId, isConfirmed: false })
    const { em, ctx } = createCtx()

    await handler({ userId, tenantId }, ctx)

    expect(em.nativeUpdate).toHaveBeenCalledWith(
      Message,
      { senderUserId: userId, tenantId, status: 'scheduled', deletedAt: null },
      { status: 'draft', isDraft: true, scheduledAt: null, updatedAt: expect.any(Date) },
    )
  })

  it('does nothing for an active user profile update', async () => {
    findOneWithDecryptionMock.mockResolvedValueOnce({ id: userId, isConfirmed: true })
    const { em, ctx } = createCtx()

    await handler({ id: userId, tenantId, organizationId }, ctx)

    expect(em.nativeUpdate).not.toHaveBeenCalled()
  })

  it('does nothing when the user is missing or already deleted', async () => {
    findOneWithDecryptionMock.mockResolvedValueOnce(null)
    const { em, ctx } = createCtx()

    await handler({ id: userId, tenantId, organizationId }, ctx)

    expect(em.nativeUpdate).not.toHaveBeenCalled()
  })

  it('does nothing without a tenant or user id', async () => {
    const { em, ctx } = createCtx()

    await handler({ id: userId }, ctx)
    await handler({ tenantId }, ctx)
    await handler({ id: '   ', tenantId }, ctx)

    expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
    expect(em.nativeUpdate).not.toHaveBeenCalled()
  })
})
