import '@open-mercato/core/modules/messages/commands/messages'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { Message, MessageObject, MessageRecipient } from '@open-mercato/core/modules/messages/data/entities'
import { SYSTEM_SENDER_USER_ID } from '@open-mercato/core/modules/messages/lib/constants'

const emitMessagesEventMock = jest.fn(async () => {})
const claimDueScheduledMessagesMock = jest.fn()

jest.mock('@open-mercato/core/modules/messages/lib/scheduledRelease', () => ({
  claimDueScheduledMessages: (...args: unknown[]) => claimDueScheduledMessagesMock(...args),
}))

jest.mock('@open-mercato/core/modules/notifications/lib/notificationService', () => ({
  resolveNotificationService: () => ({ createBatch: jest.fn(async () => []) }),
}))

jest.mock('@open-mercato/core/modules/messages/events', () => ({
  emitMessagesEvent: (...args: unknown[]) => emitMessagesEventMock(...args),
}))

jest.mock('@open-mercato/core/modules/messages/lib/attachments', () => ({
  linkAttachmentsToMessage: jest.fn(),
  linkLibraryAttachmentsToMessage: jest.fn(),
  copyAttachmentsForForwardMessages: jest.fn(),
  deleteMessageAttachmentRows: jest.fn(),
  enqueueMessageAttachmentSectionCleanup: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/messages/lib/forwarding', () => ({
  buildForwardThreadSlice: jest.fn(async () => []),
  buildForwardPreviewFromThreadSlice: jest.fn(async () => ({ subject: 'Fwd: Test', body: 'Preview body' })),
  buildForwardBodyFromLegacyInput: jest.fn((body: string) => body),
}))

describe('messages commands — tenant-scoped recipient validation (#14638)', () => {
  const tenantId = '11111111-1111-4111-8111-111111111111'
  const foreignTenantId = '22222222-2222-4222-8222-222222222222'
  const organizationId = '33333333-3333-4333-8333-333333333333'
  const senderUserId = '44444444-4444-4444-8444-444444444444'
  const sameTenantUserId = '55555555-5555-4555-8555-555555555555'
  const deletedSameTenantUserId = '66666666-6666-4666-8666-666666666666'
  const deactivatedSameTenantUserId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const foreignUserId = '77777777-7777-4777-8777-777777777777'
  const unknownUserId = '88888888-8888-4888-8888-888888888888'
  const existingMessageId = '99999999-9999-4999-8999-999999999999'
  const createdMessageId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

  const directory = [
    { id: senderUserId, tenantId, deletedAt: null, isConfirmed: true },
    { id: sameTenantUserId, tenantId, deletedAt: null, isConfirmed: true },
    { id: deactivatedSameTenantUserId, tenantId, deletedAt: null, isConfirmed: false },
    { id: deletedSameTenantUserId, tenantId, deletedAt: new Date('2026-01-01T00:00:00Z'), isConfirmed: true },
    { id: foreignUserId, tenantId: foreignTenantId, deletedAt: null, isConfirmed: true },
  ]

  function queryUsers(where: Record<string, unknown>) {
    const ids = (where.id as { $in?: string[] } | undefined)?.$in ?? []
    return directory.filter((user) => {
      if (!ids.includes(user.id)) return false
      if (where.tenantId !== undefined && user.tenantId !== where.tenantId) return false
      if ('deletedAt' in where && where.deletedAt === null && user.deletedAt !== null) return false
      if ('isConfirmed' in where && where.isConfirmed === true && user.isConfirmed !== true) return false
      return true
    })
  }

  function makeHarness(options: {
    storedMessage?: Partial<Message>
    storedRecipients?: Array<{ messageId: string; recipientUserId: string; recipientType: string; deletedAt: null }>
  } = {}) {
    const storedMessage = options.storedMessage
      ? {
          id: existingMessageId,
          threadId: existingMessageId,
          senderUserId,
          type: 'default',
          visibility: 'internal',
          sourceEntityType: null,
          sourceEntityId: null,
          externalEmail: null,
          externalName: null,
          subject: 'Existing subject',
          body: 'Existing body',
          bodyFormat: 'text',
          priority: 'normal',
          status: 'sent',
          isDraft: false,
          sentAt: new Date('2026-02-01T10:00:00Z'),
          updatedAt: new Date('2026-02-01T10:00:00Z'),
          sendViaEmail: false,
          tenantId,
          organizationId,
          deletedAt: null,
          ...options.storedMessage,
        }
      : null
    const storedRecipients = options.storedRecipients ?? []
    const createdRecipients: Array<Record<string, unknown>> = []

    const trx = {
      create: jest.fn((entity: unknown, data: Record<string, unknown>) => {
        if (entity === Message) return { id: createdMessageId, ...data }
        if (entity === MessageRecipient) createdRecipients.push(data)
        return { ...data }
      }),
      persist: jest.fn(function persist(this: unknown) { return this }),
      flush: jest.fn(async () => {}),
    }

    const emFork = {
      fork: () => emFork,
      begin: jest.fn(async () => {}),
      commit: jest.fn(async () => {}),
      rollback: jest.fn(async () => {}),
      flush: jest.fn(async () => {}),
      nativeDelete: jest.fn(async () => 0),
      nativeUpdate: jest.fn(async () => 0),
      create: jest.fn((entity: unknown, data: Record<string, unknown>) => {
        if (entity === MessageRecipient) createdRecipients.push(data)
        return { ...data }
      }),
      persist: jest.fn(),
      findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === User) {
          return directory.find((user) => {
            if (user.id !== where.id) return false
            if (where.tenantId !== undefined && user.tenantId !== where.tenantId) return false
            if ('deletedAt' in where && where.deletedAt === null && user.deletedAt !== null) return false
            if ('isConfirmed' in where && user.isConfirmed !== where.isConfirmed) return false
            return true
          }) ?? null
        }
        if (entity === Message && storedMessage && where.id === storedMessage.id) return storedMessage
        if (entity === MessageRecipient) {
          return storedRecipients.find((r) => r.messageId === where.messageId && r.recipientUserId === where.recipientUserId) ?? null
        }
        return null
      }),
      find: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === User) return queryUsers(where)
        if (entity === MessageRecipient) return storedRecipients
        if (entity === MessageObject) return []
        return []
      }),
      transactional: jest.fn(async (cb: (t: typeof trx) => Promise<unknown>) => cb(trx)),
    }

    const container = {
      resolve: (name: string) => {
        if (name === 'em') return { fork: () => emFork }
        if (name === 'eventBus') return { emitEvent: jest.fn(async () => {}) }
        if (name === 'rbacService') return { userHasAllFeatures: jest.fn(async () => true) }
        return null
      },
    }

    const ctx = {
      container: container as never,
      auth: { sub: senderUserId, tenantId } as never,
      organizationScope: null,
      selectedOrganizationId: organizationId,
      organizationIds: [organizationId],
    }

    return { emFork, trx, ctx, createdRecipients }
  }

  async function expectIdentical400(foreignAction: () => Promise<unknown>, unknownAction: () => Promise<unknown>) {
    let foreignErr: unknown
    let unknownErr: unknown
    try {
      await foreignAction()
    } catch (error) {
      foreignErr = error
    }
    try {
      await unknownAction()
    } catch (error) {
      unknownErr = error
    }
    expect(foreignErr).toBeInstanceOf(CrudHttpError)
    expect(unknownErr).toBeInstanceOf(CrudHttpError)
    expect((foreignErr as CrudHttpError).status).toBe(400)
    expect((unknownErr as CrudHttpError).status).toBe(400)
    expect((foreignErr as CrudHttpError).body).toEqual((unknownErr as CrudHttpError).body)
  }

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('compose rejects foreign-tenant and unknown recipients identically before writing, and allows inboundFromChannel with soft-deleted same-tenant assignee', async () => {
    const compose = commandRegistry.get('messages.messages.compose')!
    const { emFork, ctx } = makeHarness()

    const baseInput = {
      type: 'default',
      visibility: 'internal' as const,
      subject: 'Hello',
      body: 'World',
      bodyFormat: 'text' as const,
      priority: 'normal' as const,
      sendViaEmail: false,
      isDraft: false,
      tenantId,
      organizationId,
      userId: senderUserId,
    }

    await expectIdentical400(
      () => compose.execute({ ...baseInput, recipients: [{ userId: foreignUserId, type: 'to' }] }, ctx),
      () => compose.execute({ ...baseInput, recipients: [{ userId: unknownUserId, type: 'to' }] }, ctx),
    )
    expect(emFork.transactional).not.toHaveBeenCalled()

    // Positive control: same-tenant active recipient succeeds
    const okResult = await compose.execute(
      { ...baseInput, recipients: [{ userId: sameTenantUserId, type: 'to' }] },
      ctx,
    ) as { id: string }
    expect(okResult.id).toBe(createdMessageId)

    // Channel ingest: soft-deleted same-tenant assignee is allowed, foreign-tenant assignee is rejected
    const inboundBase = {
      ...baseInput,
      visibility: 'public' as const,
      externalEmail: 'customer@example.com',
      inboundFromChannel: true,
    }
    await expect(
      compose.execute({ ...inboundBase, recipients: [{ userId: deletedSameTenantUserId, type: 'to' }] }, ctx),
    ).resolves.toMatchObject({ id: createdMessageId })
    await expect(
      compose.execute({ ...inboundBase, recipients: [{ userId: foreignUserId, type: 'to' }] }, ctx),
    ).rejects.toMatchObject({ status: 400 })
  })

  it('update_draft rejects foreign-tenant and unknown recipients identically on edit and blocks sending legacy drafts with foreign recipients', async () => {
    const updateDraft = commandRegistry.get('messages.messages.update_draft')!
    const { emFork, ctx } = makeHarness({
      storedMessage: { isDraft: true, status: 'draft', sentAt: null },
    })

    const baseInput = {
      messageId: existingMessageId,
      tenantId,
      organizationId,
      userId: senderUserId,
    }

    await expectIdentical400(
      () => updateDraft.execute({ ...baseInput, recipients: [{ userId: foreignUserId, type: 'to' }] }, ctx),
      () => updateDraft.execute({ ...baseInput, recipients: [{ userId: unknownUserId, type: 'to' }] }, ctx),
    )
    expect(emFork.begin).not.toHaveBeenCalled()

    // Legacy draft already holding a foreign recipient cannot be sent unchanged (internal OR switched to public)
    const legacyHarness = makeHarness({
      storedMessage: { isDraft: true, status: 'draft', sentAt: null },
      storedRecipients: [
        { messageId: existingMessageId, recipientUserId: foreignUserId, recipientType: 'to', deletedAt: null },
      ],
    })
    await expect(
      updateDraft.execute({ ...baseInput, isDraft: false }, legacyHarness.ctx),
    ).rejects.toMatchObject({ status: 400 })
    await expect(
      updateDraft.execute({ ...baseInput, visibility: 'public', externalEmail: 'client@example.com', isDraft: false }, legacyHarness.ctx),
    ).rejects.toMatchObject({ status: 400 })

    // Sentinel system sender UUID is also rejected on draft update (must never be persisted into message_recipients)
    await expect(
      updateDraft.execute({ ...baseInput, recipients: [{ userId: SYSTEM_SENDER_USER_ID, type: 'to' }] }, ctx),
    ).rejects.toMatchObject({ status: 400 })
  })

  it('reply rejects explicit foreign-tenant and unknown recipients identically and drops legacy foreign recipients on auto-derive', async () => {
    const reply = commandRegistry.get('messages.messages.reply')!
    const { emFork, ctx } = makeHarness({
      storedMessage: { isDraft: false, status: 'sent' },
      storedRecipients: [
        { messageId: existingMessageId, recipientUserId: sameTenantUserId, recipientType: 'to', deletedAt: null },
      ],
    })

    const baseInput = {
      messageId: existingMessageId,
      body: 'Reply body',
      bodyFormat: 'text' as const,
      sendViaEmail: false,
      tenantId,
      organizationId,
      userId: senderUserId,
    }

    await expectIdentical400(
      () => reply.execute({ ...baseInput, recipients: [{ userId: foreignUserId, type: 'to' }] }, ctx),
      () => reply.execute({ ...baseInput, recipients: [{ userId: unknownUserId, type: 'to' }] }, ctx),
    )
    expect(emFork.transactional).not.toHaveBeenCalled()

    // Auto-derived replyAll drops legacy foreign recipient while keeping valid same-tenant recipient
    const legacyHarness = makeHarness({
      storedMessage: { isDraft: false, status: 'sent' },
      storedRecipients: [
        { messageId: existingMessageId, recipientUserId: foreignUserId, recipientType: 'to', deletedAt: null },
        { messageId: existingMessageId, recipientUserId: sameTenantUserId, recipientType: 'cc', deletedAt: null },
      ],
    })
    const autoReply = await reply.execute(
      { ...baseInput, replyAll: true },
      legacyHarness.ctx,
    ) as { recipientUserIds: string[] }
    expect(autoReply.recipientUserIds).toEqual([sameTenantUserId])
    expect(autoReply.recipientUserIds).not.toContain(foreignUserId)

    // Non-replyAll author reply skips leading legacy foreign recipient and picks the next valid same-tenant recipient
    const nonReplyAll = await reply.execute(
      { ...baseInput, replyAll: false },
      legacyHarness.ctx,
    ) as { recipientUserIds: string[] }
    expect(nonReplyAll.recipientUserIds).toEqual([sameTenantUserId])
  })

  it('release_scheduled returns a legacy scheduled message with a foreign-tenant recipient back to draft instead of sending it', async () => {
    const release = commandRegistry.get('messages.messages.release_scheduled')!
    const scheduledAt = new Date('2026-02-01T10:00:00Z')
    const { emFork, ctx } = makeHarness({
      storedMessage: {
        isDraft: true,
        status: 'releasing',
        sentAt: null,
        scheduledAt,
        scheduledReleaseAttempts: 1,
      },
      storedRecipients: [
        { messageId: existingMessageId, recipientUserId: foreignUserId, recipientType: 'to', deletedAt: null },
      ],
    })
    emFork.nativeUpdate.mockResolvedValue(1)
    emFork.transactional.mockImplementation(async (cb: (t: unknown) => Promise<unknown>) => cb(emFork))
    claimDueScheduledMessagesMock.mockResolvedValueOnce([
      { id: existingMessageId, attempts: 1, scheduledAt },
    ])

    const result = await release.execute({ tenantId, organizationId }, ctx)
    expect(result).toEqual({ released: [], reverted: [], returnedToDraft: [existingMessageId] })
    expect(emitMessagesEventMock).not.toHaveBeenCalled()
  })

  it('forward rejects foreign-tenant and unknown recipients identically before persisting', async () => {
    const forward = commandRegistry.get('messages.messages.forward')!
    const { emFork, ctx } = makeHarness({
      storedMessage: { isDraft: false, status: 'sent' },
    })

    const baseInput = {
      messageId: existingMessageId,
      body: 'Forwarded body',
      includeAttachments: false,
      sendViaEmail: false,
      tenantId,
      organizationId,
      userId: senderUserId,
    }

    await expectIdentical400(
      () => forward.execute({ ...baseInput, recipients: [{ userId: foreignUserId, type: 'to' }] }, ctx),
      () => forward.execute({ ...baseInput, recipients: [{ userId: unknownUserId, type: 'to' }] }, ctx),
    )
    expect(emFork.transactional).not.toHaveBeenCalled()

    await expect(
      forward.execute({ ...baseInput, recipients: [{ userId: sameTenantUserId, type: 'to' }] }, ctx),
    ).resolves.toMatchObject({ id: createdMessageId, recipientUserIds: [sameTenantUserId] })
  })

  it('rejects deactivated staff accounts on compose, draft send, explicit reply, forward, and scheduled release, excludes them from replyAll, and still allows inboundFromChannel (#14968)', async () => {
    const compose = commandRegistry.get('messages.messages.compose')!
    const updateDraft = commandRegistry.get('messages.messages.update_draft')!
    const reply = commandRegistry.get('messages.messages.reply')!
    const forward = commandRegistry.get('messages.messages.forward')!
    const release = commandRegistry.get('messages.messages.release_scheduled')!

    const { emFork, ctx } = makeHarness({
      storedMessage: { isDraft: false, status: 'sent' },
      storedRecipients: [
        { messageId: existingMessageId, recipientUserId: sameTenantUserId, recipientType: 'to', deletedAt: null },
        { messageId: existingMessageId, recipientUserId: deactivatedSameTenantUserId, recipientType: 'cc', deletedAt: null },
        { messageId: existingMessageId, recipientUserId: deletedSameTenantUserId, recipientType: 'cc', deletedAt: null },
      ],
    })

    const composeBase = {
      type: 'default',
      visibility: 'internal' as const,
      subject: 'Hello',
      body: 'World',
      bodyFormat: 'text' as const,
      priority: 'normal' as const,
      sendViaEmail: false,
      isDraft: false,
      tenantId,
      organizationId,
      userId: senderUserId,
    }

    await expectIdentical400(
      () => compose.execute({ ...composeBase, recipients: [{ userId: deactivatedSameTenantUserId, type: 'to' }] }, ctx),
      () => compose.execute({ ...composeBase, recipients: [{ userId: unknownUserId, type: 'to' }] }, ctx),
    )

    // Inbound channel ingest still records incoming customer mail for a deactivated same-tenant assignee
    await expect(
      compose.execute({
        ...composeBase,
        visibility: 'public',
        externalEmail: 'customer@example.com',
        inboundFromChannel: true,
        recipients: [{ userId: deactivatedSameTenantUserId, type: 'to' }],
      }, ctx),
    ).resolves.toMatchObject({ id: createdMessageId })

    // Explicit reply and forward reject deactivated user
    await expectIdentical400(
      () => reply.execute({
        messageId: existingMessageId,
        body: 'Reply body',
        bodyFormat: 'text',
        sendViaEmail: false,
        tenantId,
        organizationId,
        userId: senderUserId,
        recipients: [{ userId: deactivatedSameTenantUserId, type: 'to' }],
      }, ctx),
      () => reply.execute({
        messageId: existingMessageId,
        body: 'Reply body',
        bodyFormat: 'text',
        sendViaEmail: false,
        tenantId,
        organizationId,
        userId: senderUserId,
        recipients: [{ userId: unknownUserId, type: 'to' }],
      }, ctx),
    )

    await expectIdentical400(
      () => forward.execute({
        messageId: existingMessageId,
        body: 'Forward body',
        includeAttachments: false,
        sendViaEmail: false,
        tenantId,
        organizationId,
        userId: senderUserId,
        recipients: [{ userId: deactivatedSameTenantUserId, type: 'to' }],
      }, ctx),
      () => forward.execute({
        messageId: existingMessageId,
        body: 'Forward body',
        includeAttachments: false,
        sendViaEmail: false,
        tenantId,
        organizationId,
        userId: senderUserId,
        recipients: [{ userId: unknownUserId, type: 'to' }],
      }, ctx),
    )

    // Reply-all in a thread with active, deactivated, and deleted colleagues delivers only to active
    const replyAllResult = await reply.execute({
      messageId: existingMessageId,
      body: 'Reply all body',
      bodyFormat: 'text',
      sendViaEmail: true,
      replyAll: true,
      tenantId,
      organizationId,
      userId: senderUserId,
    }, ctx) as { recipientUserIds: string[] }
    expect(replyAllResult.recipientUserIds).toEqual([sameTenantUserId])
    expect(replyAllResult.recipientUserIds).not.toContain(deactivatedSameTenantUserId)
    expect(replyAllResult.recipientUserIds).not.toContain(deletedSameTenantUserId)

    // Draft holding a deactivated recipient cannot be sent
    const draftHarness = makeHarness({
      storedMessage: { isDraft: true, status: 'draft', sentAt: null },
      storedRecipients: [
        { messageId: existingMessageId, recipientUserId: deactivatedSameTenantUserId, recipientType: 'to', deletedAt: null },
      ],
    })
    await expect(
      updateDraft.execute({
        messageId: existingMessageId,
        tenantId,
        organizationId,
        userId: senderUserId,
        isDraft: false,
      }, draftHarness.ctx),
    ).rejects.toMatchObject({ status: 400 })

    // Scheduled message whose recipient was deactivated before release returns to draft
    const scheduledAt = new Date('2026-02-01T10:00:00Z')
    const scheduledHarness = makeHarness({
      storedMessage: {
        isDraft: true,
        status: 'releasing',
        sentAt: null,
        scheduledAt,
        scheduledReleaseAttempts: 1,
      },
      storedRecipients: [
        { messageId: existingMessageId, recipientUserId: deactivatedSameTenantUserId, recipientType: 'to', deletedAt: null },
      ],
    })
    scheduledHarness.emFork.nativeUpdate.mockResolvedValue(1)
    scheduledHarness.emFork.transactional.mockImplementation(async (cb: (t: unknown) => Promise<unknown>) => cb(scheduledHarness.emFork))
    claimDueScheduledMessagesMock.mockResolvedValueOnce([
      { id: existingMessageId, attempts: 1, scheduledAt },
    ])
    const releaseResult = await release.execute({ tenantId, organizationId }, scheduledHarness.ctx)
    expect(releaseResult).toEqual({ released: [], reverted: [], returnedToDraft: [existingMessageId] })
    expect(emFork.transactional).toHaveBeenCalledTimes(2)
  })
})
