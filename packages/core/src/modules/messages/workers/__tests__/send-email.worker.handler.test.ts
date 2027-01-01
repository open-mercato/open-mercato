import handle from '../send-email.worker'
import { Message, MessageRecipient } from '../../data/entities'
import { User } from '../../../auth/data/entities'

const findOneWithDecryptionMock = jest.fn()
const getMessageEmailAttachmentsMock = jest.fn()
const sendMessageEmailToRecipientMock = jest.fn(async () => {})
const sendMessageEmailToExternalMock = jest.fn(async () => {})
const reportTelemetryErrorMock = jest.fn()
const enqueueMock = jest.fn()

jest.mock('@open-mercato/queue', () => ({
  createQueue: () => ({ enqueue: enqueueMock }),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: reportTelemetryErrorMock }),
  reportTelemetryError: (...args: unknown[]) => reportTelemetryErrorMock(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
}))

jest.mock('../../lib/attachments', () => ({
  getMessageEmailAttachments: (...args: unknown[]) => getMessageEmailAttachmentsMock(...args),
}))

jest.mock('../../lib/email-sender', () => ({
  sendMessageEmailToRecipient: (...args: unknown[]) => sendMessageEmailToRecipientMock(...args),
  sendMessageEmailToExternal: (...args: unknown[]) => sendMessageEmailToExternalMock(...args),
}))

describe('messages send-email worker handler', () => {
  const baseMessage = {
    id: 'message-1',
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    senderUserId: 'sender-1',
    subject: 'Subject',
    body: 'Body',
  }

  beforeEach(() => {
    jest.clearAllMocks()
    getMessageEmailAttachmentsMock.mockResolvedValue([])
    findOneWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown, where: { id?: string }) => {
      if (entity === Message) return baseMessage
      if (entity === User && where.id === 'sender-1') return { id: 'sender-1', name: 'Sender', email: 'sender@example.com' }
      if (entity === User && where.id === 'recipient-1') return { id: 'recipient-1', email: 'recipient@example.com' }
      return null
    })
  })

  function createWorkerContext(overrides: Partial<{
    recipient: unknown
    nativeUpdateResults: number[]
    hasEmail: boolean
    attachmentService: unknown
  }> = {}) {
    const nativeUpdateResults = [...(overrides.nativeUpdateResults ?? [1])]
    const attachmentService = overrides.attachmentService === undefined
      ? { readScoped: jest.fn() }
      : overrides.attachmentService

    const emFork = {
      findOne: jest.fn(async (entity: unknown) => {
        if (entity === MessageRecipient) {
          if (overrides.recipient !== undefined) return overrides.recipient
          return {
            messageId: 'message-1',
            recipientUserId: 'recipient-1',
            emailSentAt: null,
          }
        }

        return null
      }),
      find: jest.fn(async () => []),
      nativeUpdate: jest.fn(async (_entity: unknown, _where: unknown, _data: unknown) => nativeUpdateResults.shift() ?? 0),
      fork: jest.fn(),
    }

    emFork.fork.mockReturnValue(emFork)

    const ctx = {
      jobId: 'job-1',
      attemptNumber: 1,
      queueName: 'messages-email',
      resolve: (name: string) => {
        if (name === 'em') return emFork
        if (name === 'rbacService') return { userHasAllFeatures: async () => overrides.hasEmail !== false }
        if (name === 'attachmentService') return attachmentService
        return null
      },
    }

    return { emFork, ctx, attachmentService }
  }

  const recipientPayload = {
    type: 'recipient' as const,
    messageId: 'message-1',
    recipientUserId: 'recipient-1',
    tenantId: 'tenant-1',
    organizationId: 'org-1',
  }

  it('releases the claim after a failed recipient lookup and confirms only the successful retry', async () => {
    const { ctx, emFork } = createWorkerContext({ nativeUpdateResults: [1, 1, 1, 1] })
    findOneWithDecryptionMock
      .mockResolvedValueOnce(baseMessage)
      .mockResolvedValueOnce({ id: 'sender-1', email: 'sender@example.com' })
      .mockRejectedValueOnce(new Error('lookup unavailable'))

    const job = { payload: recipientPayload } as never
    await expect(handle(job, ctx as never)).rejects.toThrow('lookup unavailable')
    expect(sendMessageEmailToRecipientMock).not.toHaveBeenCalled()
    expect(emFork.nativeUpdate).toHaveBeenNthCalledWith(
      1, MessageRecipient, expect.anything(),
      expect.objectContaining({ emailClaimedAt: expect.any(Date) }),
    )
    expect(emFork.nativeUpdate.mock.calls[0][2]).not.toHaveProperty('emailSentAt')
    expect(emFork.nativeUpdate).toHaveBeenLastCalledWith(
      MessageRecipient,
      expect.objectContaining({ emailClaimedAt: expect.any(Date), emailSentAt: null }),
      expect.objectContaining({ emailClaimedAt: null, emailSentAt: null }),
    )

    await handle(job, ctx as never)
    expect(sendMessageEmailToRecipientMock).toHaveBeenCalledTimes(1)
    expect(emFork.nativeUpdate).toHaveBeenLastCalledWith(
      MessageRecipient,
      expect.objectContaining({ emailClaimedAt: expect.any(Date), emailSentAt: null }),
      { emailClaimedAt: null, emailSentAt: expect.any(Date) },
    )
    expect(emFork.nativeUpdate.mock.invocationCallOrder[3]).toBeGreaterThan(sendMessageEmailToRecipientMock.mock.invocationCallOrder[0])
  })

  it('delays early redelivery until an abandoned claim expires and lets only one worker reacquire it', async () => {
    jest.useFakeTimers()
    try {
      const emailClaimedAt = new Date()
      const { ctx, emFork } = createWorkerContext({
        recipient: { ...recipientPayload, emailSentAt: null, emailClaimedAt },
        nativeUpdateResults: [0, 1, 0, 1],
      })
      const job = { payload: recipientPayload } as never
      await handle(job, ctx as never)
      expect(enqueueMock).toHaveBeenCalledWith(recipientPayload, { delayMs: 15 * 60_000 + 1000 })
      expect(sendMessageEmailToRecipientMock).not.toHaveBeenCalled()

      jest.advanceTimersByTime(15 * 60_000)
      await Promise.all([handle(job, ctx as never), handle(job, ctx as never)])
      expect(emFork.nativeUpdate).toHaveBeenNthCalledWith(
        2, MessageRecipient,
        expect.objectContaining({
          emailSentAt: null,
          $or: [{ emailClaimedAt: null }, { emailClaimedAt: { $lte: emailClaimedAt } }],
        }),
        expect.objectContaining({ emailClaimedAt: new Date() }),
      )
      expect(sendMessageEmailToRecipientMock).toHaveBeenCalledTimes(1)
    } finally {
      jest.useRealTimers()
    }
  })

  it('skips when message does not exist', async () => {
    findOneWithDecryptionMock.mockResolvedValue(null)
    const { ctx } = createWorkerContext()

    await handle(
      {
        payload: {
          type: 'recipient',
          messageId: 'missing',
          recipientUserId: 'recipient-1',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
        },
      } as never,
      ctx as never,
    )

    expect(sendMessageEmailToRecipientMock).not.toHaveBeenCalled()
    expect(sendMessageEmailToExternalMock).not.toHaveBeenCalled()
  })

  it('skips draft messages without claiming or sending', async () => {
    findOneWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown) => (
      entity === Message ? { ...baseMessage, isDraft: true } : null
    ))
    const { emFork, ctx } = createWorkerContext()

    await handle(
      {
        payload: {
          type: 'external',
          messageId: 'message-1',
          email: 'outside@example.com',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
        },
      } as never,
      ctx as never,
    )

    expect(emFork.nativeUpdate).not.toHaveBeenCalled()
    expect(sendMessageEmailToExternalMock).not.toHaveBeenCalled()
    expect(sendMessageEmailToRecipientMock).not.toHaveBeenCalled()
  })

  it('rejects external delivery when the sender has lost messages.email and releases the delivery claim', async () => {
    const { ctx, emFork } = createWorkerContext({ hasEmail: false, nativeUpdateResults: [1, 1] })

    await handle(
      {
        payload: {
          type: 'external',
          messageId: 'message-1',
          email: 'outside@example.com',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
        },
      } as never,
      ctx as never,
    )

    expect(sendMessageEmailToExternalMock).not.toHaveBeenCalled()
    expect(sendMessageEmailToRecipientMock).not.toHaveBeenCalled()
    expect(emFork.nativeUpdate).toHaveBeenLastCalledWith(
      Message,
      expect.any(Object),
      expect.objectContaining({ externalEmailSentAt: null, externalEmailError: expect.any(String) }),
    )
    expect(reportTelemetryErrorMock).toHaveBeenCalledWith(
      expect.any(Error),
      { module: 'messages', code: 'messages.external_email_failed' },
    )
  })

  it('rejects recipient delivery when the sender has lost messages.email or no longer exists', async () => {
    findOneWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown, where: { id?: string }) => {
      if (entity === Message) return baseMessage
      if (entity === User && where.id === 'sender-1') return null
      if (entity === User && where.id === 'recipient-1') return { id: 'recipient-1', email: 'recipient@example.com' }
      return null
    })
    const { ctx, emFork } = createWorkerContext({ hasEmail: true, nativeUpdateResults: [1, 1] })

    await handle(
      {
        payload: {
          type: 'recipient',
          messageId: 'message-1',
          recipientUserId: 'recipient-1',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
        },
      } as never,
      ctx as never,
    )

    expect(sendMessageEmailToRecipientMock).not.toHaveBeenCalled()
    expect(emFork.nativeUpdate).toHaveBeenLastCalledWith(
      MessageRecipient,
      expect.any(Object),
      expect.objectContaining({ emailSentAt: null, emailError: expect.any(String) }),
    )
    expect(reportTelemetryErrorMock).toHaveBeenCalledWith(
      expect.any(Error),
      { module: 'messages', code: 'messages.recipient_email_failed' },
    )
  })

  it('passes sender attachmentAccess to sendMessageEmailToRecipient when attachmentService is registered', async () => {
    const { ctx, attachmentService } = createWorkerContext({ nativeUpdateResults: [1] })

    await handle(
      {
        payload: {
          type: 'recipient',
          messageId: 'message-1',
          recipientUserId: 'recipient-1',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
        },
      } as never,
      ctx as never,
    )

    expect(sendMessageEmailToRecipientMock).toHaveBeenCalledWith(
      expect.objectContaining({
        attachmentAccess: {
          auth: { sub: 'sender-1', tenantId: 'tenant-1', orgId: 'org-1' },
          service: attachmentService,
        },
      }),
    )
  })

  it('sends recipient email when claim succeeds and recipient email exists', async () => {
    const { ctx } = createWorkerContext({ nativeUpdateResults: [1] })

    await handle(
      {
        payload: {
          type: 'recipient',
          messageId: 'message-1',
          recipientUserId: 'recipient-1',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
        },
      } as never,
      ctx as never,
    )

    expect(sendMessageEmailToRecipientMock).toHaveBeenCalledTimes(1)
    expect(sendMessageEmailToExternalMock).not.toHaveBeenCalled()
  })

  it('only claims delivery for an active recipient and skips work when that claim is lost', async () => {
    const { ctx, emFork } = createWorkerContext({ nativeUpdateResults: [0] })
    const payload = {
      type: 'recipient',
      messageId: 'message-1',
      recipientUserId: 'recipient-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    }

    await handle({ payload } as never, ctx as never)

    expect(emFork.findOne).toHaveBeenCalledWith(
      MessageRecipient,
      expect.objectContaining({ deletedAt: null }),
    )
    expect(emFork.nativeUpdate).toHaveBeenCalledWith(
      MessageRecipient,
      expect.objectContaining({ deletedAt: null, emailSentAt: null }),
      expect.any(Object),
    )
    expect(sendMessageEmailToRecipientMock).not.toHaveBeenCalled()
  })

  it('skips recipient delivery when emailSentAt is already set (idempotency guard)', async () => {
    const { ctx } = createWorkerContext({
      recipient: {
        messageId: 'message-1',
        recipientUserId: 'recipient-1',
        emailSentAt: new Date('2026-01-01T00:00:00.000Z'),
      },
    })

    await handle(
      {
        payload: {
          type: 'recipient',
          messageId: 'message-1',
          recipientUserId: 'recipient-1',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
        },
      } as never,
      ctx as never,
    )

    expect(sendMessageEmailToRecipientMock).not.toHaveBeenCalled()
  })

  it('releases claim when recipient has no email', async () => {
    findOneWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown, where: { id?: string }) => {
      if (entity === Message) return baseMessage
      if (entity === User && where.id === 'sender-1') return { id: 'sender-1', name: 'Sender', email: 'sender@example.com' }
      if (entity === User && where.id === 'recipient-1') return { id: 'recipient-1', email: null }
      return null
    })

    const { emFork, ctx } = createWorkerContext({ nativeUpdateResults: [1, 1] })

    await handle(
      {
        payload: {
          type: 'recipient',
          messageId: 'message-1',
          recipientUserId: 'recipient-1',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
        },
      } as never,
      ctx as never,
    )

    expect(sendMessageEmailToRecipientMock).not.toHaveBeenCalled()
    expect(emFork.nativeUpdate).toHaveBeenCalledTimes(2)
  })

  it('sends external email when external claim succeeds', async () => {
    const { ctx } = createWorkerContext({ nativeUpdateResults: [1] })

    await handle(
      {
        payload: {
          type: 'external',
          messageId: 'message-1',
          email: 'external@example.com',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
        },
      } as never,
      ctx as never,
    )

    expect(sendMessageEmailToExternalMock).toHaveBeenCalledTimes(1)
    expect(sendMessageEmailToRecipientMock).not.toHaveBeenCalled()
  })

  it('queries an active sender (isConfirmed: true) and refuses external delivery for a deactivated sender', async () => {
    findOneWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown, where: { id?: string; isConfirmed?: boolean }) => {
      if (entity === Message) return baseMessage
      if (entity === User && where.id === 'sender-1') {
        return where.isConfirmed === true ? null : { id: 'sender-1', name: 'Sender', email: 'sender@example.com', isConfirmed: false }
      }
      return null
    })
    const { ctx, emFork } = createWorkerContext({ hasEmail: true, nativeUpdateResults: [1, 1] })

    await handle(
      {
        payload: {
          type: 'external',
          messageId: 'message-1',
          email: 'outside@example.com',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
        },
      } as never,
      ctx as never,
    )

    expect(findOneWithDecryptionMock).toHaveBeenCalledWith(
      emFork,
      User,
      { id: 'sender-1', tenantId: 'tenant-1', deletedAt: null, isConfirmed: true },
      undefined,
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
    expect(sendMessageEmailToExternalMock).not.toHaveBeenCalled()
    expect(emFork.nativeUpdate).toHaveBeenLastCalledWith(
      Message,
      expect.any(Object),
      expect.objectContaining({ externalEmailSentAt: null, externalEmailError: expect.any(String) }),
    )
    expect(reportTelemetryErrorMock).toHaveBeenCalledWith(
      expect.any(Error),
      { module: 'messages', code: 'messages.external_email_failed' },
    )
  })

  it('refuses recipient delivery when the sender is deactivated (isConfirmed: false)', async () => {
    findOneWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown, where: { id?: string }) => {
      if (entity === Message) return baseMessage
      if (entity === User && where.id === 'sender-1') {
        return { id: 'sender-1', name: 'Sender', email: 'sender@example.com', isConfirmed: false }
      }
      if (entity === User && where.id === 'recipient-1') return { id: 'recipient-1', email: 'recipient@example.com' }
      return null
    })
    const { ctx, emFork } = createWorkerContext({ hasEmail: true, nativeUpdateResults: [1, 1] })

    await handle(
      {
        payload: {
          type: 'recipient',
          messageId: 'message-1',
          recipientUserId: 'recipient-1',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
        },
      } as never,
      ctx as never,
    )

    expect(sendMessageEmailToRecipientMock).not.toHaveBeenCalled()
    expect(emFork.nativeUpdate).toHaveBeenLastCalledWith(
      MessageRecipient,
      expect.any(Object),
      expect.objectContaining({ emailSentAt: null, emailError: expect.any(String) }),
    )
    expect(reportTelemetryErrorMock).toHaveBeenCalledWith(
      expect.any(Error),
      { module: 'messages', code: 'messages.recipient_email_failed' },
    )
  })

  it('skips external delivery when claim cannot be obtained', async () => {
    const { ctx } = createWorkerContext({ nativeUpdateResults: [0] })

    await handle(
      {
        payload: {
          type: 'external',
          messageId: 'message-1',
          email: 'external@example.com',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
        },
      } as never,
      ctx as never,
    )

    expect(sendMessageEmailToExternalMock).not.toHaveBeenCalled()
  })

  it('sends only to active recipients and skips deactivated and deleted staff accounts (#14968)', async () => {
    const usersById: Record<string, { id: string; email: string; deletedAt: Date | null; isConfirmed: boolean }> = {
      'sender-1': { id: 'sender-1', email: 'sender@example.com', deletedAt: null, isConfirmed: true },
      'active-1': { id: 'active-1', email: 'active@example.com', deletedAt: null, isConfirmed: true },
      'deactivated-1': { id: 'deactivated-1', email: 'former@example.com', deletedAt: null, isConfirmed: false },
      'deleted-1': { id: 'deleted-1', email: 'deleted@example.com', deletedAt: new Date('2026-01-01T00:00:00Z'), isConfirmed: true },
    }
    findOneWithDecryptionMock.mockImplementation(
      async (_em: unknown, entity: unknown, where: { id?: string; deletedAt?: null; isConfirmed?: boolean }) => {
        if (entity === Message) return baseMessage
        if (entity === User && where.id) {
          const user = usersById[where.id]
          if (!user) return null
          if (where.deletedAt === null && user.deletedAt !== null) return null
          if (where.isConfirmed === true && user.isConfirmed !== true) return null
          return user
        }
        return null
      },
    )

    for (const recipientUserId of ['active-1', 'deactivated-1', 'deleted-1']) {
      const { ctx, emFork } = createWorkerContext({
        recipient: { messageId: 'message-1', recipientUserId, emailSentAt: null },
        nativeUpdateResults: [1, 1],
      })
      await handle(
        {
          payload: {
            type: 'recipient',
            messageId: 'message-1',
            recipientUserId,
            tenantId: 'tenant-1',
            organizationId: 'org-1',
          },
        } as never,
        ctx as never,
      )
      if (recipientUserId !== 'active-1') {
        expect(emFork.nativeUpdate).toHaveBeenLastCalledWith(
          MessageRecipient,
          expect.objectContaining({ recipientUserId, emailSentAt: null }),
          expect.objectContaining({
            emailSentAt: null,
            emailClaimedAt: null,
            emailFailedAt: expect.any(Date),
            emailError: 'Recipient account is inactive or deleted',
          }),
        )
      }
    }

    expect(sendMessageEmailToRecipientMock).toHaveBeenCalledTimes(1)
    expect(sendMessageEmailToRecipientMock).toHaveBeenCalledWith(
      expect.objectContaining({
        recipientUserId: 'active-1',
        recipientEmail: 'active@example.com',
      }),
    )
    expect(findOneWithDecryptionMock).toHaveBeenCalledWith(
      expect.anything(),
      User,
      expect.objectContaining({
        id: 'deactivated-1',
        tenantId: 'tenant-1',
        deletedAt: null,
        isConfirmed: true,
      }),
      undefined,
      expect.anything(),
    )
  })

  it('defensively refuses delivery if a user lookup returns isConfirmed: false (#14968)', async () => {
    findOneWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown, where: { id?: string }) => {
      if (entity === Message) return baseMessage
      if (entity === User && where.id === 'sender-1') return { id: 'sender-1', email: 'sender@example.com', isConfirmed: true }
      if (entity === User && where.id === 'recipient-1') return { id: 'recipient-1', email: 'former@example.com', isConfirmed: false }
      return null
    })
    const { ctx, emFork } = createWorkerContext({ nativeUpdateResults: [1, 1] })

    await handle({ payload: recipientPayload } as never, ctx as never)

    expect(sendMessageEmailToRecipientMock).not.toHaveBeenCalled()
    expect(emFork.nativeUpdate).toHaveBeenLastCalledWith(
      MessageRecipient,
      expect.objectContaining({ recipientUserId: 'recipient-1', emailSentAt: null }),
      expect.objectContaining({
        emailSentAt: null,
        emailError: 'Recipient account is inactive or deleted',
      }),
    )
  })
})
