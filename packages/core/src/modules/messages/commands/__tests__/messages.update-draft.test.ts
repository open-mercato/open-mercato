import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { Message, MessageExternalParticipant, MessageRecipient } from '@open-mercato/core/modules/messages/data/entities'
import { linkAttachmentsToMessage } from '@open-mercato/core/modules/messages/lib/attachments'

type RegisteredCommand = {
  id: string
  prepare: (input: unknown, ctx: unknown) => Promise<{ before?: unknown }>
  execute: (input: unknown, ctx: unknown) => Promise<unknown>
  undo: (context: { logEntry: unknown; ctx: unknown }) => Promise<void>
}

const mockRegisteredCommands = new Map<string, RegisteredCommand>()
const mockRegisterCommand = jest.fn((command: RegisteredCommand) => {
  mockRegisteredCommands.set(command.id, command)
})
const emitMessagesEventMock = jest.fn(async () => {})
const findOneWithDecryptionMock = jest.fn()
const findWithDecryptionMock = jest.fn()
const deleteMessageAttachmentRowsMock = jest.fn()
const enqueueMessageAttachmentSectionCleanupMock = jest.fn()
const assertExternalEmailBudgetMock = jest.fn(async () => {})
const handOffMessageToSenderMock = jest.fn()

jest.mock('@open-mercato/shared/lib/commands', () => ({
  registerCommand: (command: RegisteredCommand) => mockRegisterCommand(command),
}))

jest.mock('@open-mercato/core/modules/messages/events', () => ({
  emitMessagesEvent: (...args: unknown[]) => emitMessagesEventMock(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
}))

jest.mock('@open-mercato/core/modules/messages/lib/externalEmailBudget', () => ({
  assertExternalEmailBudget: (...args: unknown[]) => assertExternalEmailBudgetMock(...args),
}))

jest.mock('@open-mercato/core/modules/messages/lib/composeSenderDelegation', () => ({
  handOffMessageToSender: (...args: unknown[]) => handOffMessageToSenderMock(...args),
}))

jest.mock('@open-mercato/core/modules/messages/lib/attachments', () => ({
  linkAttachmentsToMessage: jest.fn(),
  linkLibraryAttachmentsToMessage: jest.fn(),
  copyAttachmentsForForwardMessages: jest.fn(),
  deleteMessageAttachmentRows: (...args: unknown[]) => deleteMessageAttachmentRowsMock(...args),
  enqueueMessageAttachmentSectionCleanup: (...args: unknown[]) => enqueueMessageAttachmentSectionCleanupMock(...args),
}))

const messageId = '11111111-1111-4111-8111-111111111111'
const tenantId = '22222222-2222-4222-8222-222222222222'
const organizationId = '33333333-3333-4333-8333-333333333333'
const senderUserId = '44444444-4444-4444-8444-444444444444'
const recipientUserId = '55555555-5555-4555-8555-555555555555'
const keptAttachmentId = '66666666-6666-4666-8666-666666666666'
const mailboxId = '77777777-7777-4777-8777-777777777777'

function createDraftMessage(overrides: Partial<Message> = {}) {
  return {
    id: messageId,
    threadId: null,
    senderUserId,
    type: 'default',
    visibility: 'internal',
    externalEmail: null,
    subject: 'Draft subject',
    body: 'Draft body',
    bodyFormat: 'text',
    priority: 'normal',
    status: 'draft',
    isDraft: true,
    sentAt: null,
    updatedAt: new Date('2026-11-21T10:00:00Z'),
    sendViaEmail: false,
    tenantId,
    organizationId,
    deletedAt: null,
    ...overrides,
  } as Message
}

function createHarness(
  messageOverrides: Partial<Message> = {},
  recipients: Array<Partial<MessageRecipient>> = [],
  options: {
    userHasAllFeatures?: jest.Mock
    resolveChannelThreadAccess?: jest.Mock
  } = {},
) {
  const draft = createDraftMessage(messageOverrides)
  const eventBus = {
    emitEvent: jest.fn(async () => {}),
  }
  const userHasAllFeatures = options.userHasAllFeatures ?? jest.fn(async () => true)
  const emFork = {
    flush: jest.fn(async () => {}),
    find: jest.fn(async (entity: unknown, where?: Record<string, unknown>) => {
      if (entity === User) {
        const ids = (where?.id as { $in?: string[] } | undefined)?.$in ?? []
        return ids.map((id) => ({ id, tenantId }))
      }
      return []
    }),
    findOne: jest.fn(async (): Promise<Message | null> => null),
    nativeDelete: jest.fn(async () => {}),
    nativeUpdate: jest.fn(async () => 0),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
    persist: jest.fn(),
    begin: jest.fn(async () => {}),
    commit: jest.fn(async () => {}),
    rollback: jest.fn(async () => {}),
    fork: () => emFork,
    transactional: async (work: (trx: unknown) => Promise<unknown>) => work(emFork),
  }
  const container = {
    resolve: jest.fn((name: string) => {
      if (name === 'em') return { fork: () => emFork }
      if (name === 'eventBus') return eventBus
      if (name === 'rbacService') return { userHasAllFeatures }
      if (name === 'communicationChannelsResolveChannelThreadAccess') return options.resolveChannelThreadAccess
      throw new Error(`Unknown dependency: ${name}`)
    }),
  }
  const ctx = {
    container: container as never,
    auth: { sub: senderUserId, tenantId } as never,
    organizationScope: null,
    selectedOrganizationId: organizationId,
    organizationIds: [organizationId],
  }

  findOneWithDecryptionMock.mockResolvedValue(draft)
  findWithDecryptionMock.mockResolvedValue(recipients)

  const command = mockRegisteredCommands.get('messages.messages.update_draft')
  expect(command).toBeTruthy()

  return {
    command: command!,
    draft,
    emFork,
    eventBus,
    userHasAllFeatures,
    ctx,
  }
}

function updateInput(overrides: Record<string, unknown> = {}) {
  return {
    messageId,
    isDraft: false,
    tenantId,
    organizationId,
    userId: senderUserId,
    ...overrides,
  }
}

describe('messages.messages.update_draft command send transition', () => {
  beforeAll(() => {
    require('@open-mercato/core/modules/messages/commands/messages')
  })

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('keeps an older draft editable until its unavailable action link is replaced', async () => {
    const action = { id: 'details', label: 'View details', href: 'https://example.test/details' }
    const { command, draft, emFork, ctx } = createHarness(
      { actionData: { actions: [action] } },
      [{ recipientUserId, recipientType: 'to', deletedAt: null }],
    )

    await expect(command.execute(updateInput(), ctx)).rejects.toMatchObject({ status: 409 })
    expect(draft.isDraft).toBe(true)
    expect(draft.actionData).toEqual({ actions: [action] })
    expect(emFork.flush).not.toHaveBeenCalled()
    expect(emitMessagesEventMock).not.toHaveBeenCalled()

    const correctedAction = { ...action, href: '/backend/messages' }
    await expect(command.execute(updateInput({ actionData: { actions: [correctedAction] } }), ctx))
      .resolves.toEqual({ ok: true, id: messageId })
    expect(draft.isDraft).toBe(false)
    expect(draft.actionData).toEqual({ actions: [correctedAction] })
    expect(emitMessagesEventMock).toHaveBeenCalledWith(
      'messages.message.sent',
      expect.objectContaining({ messageId }),
      { persistent: true, tenantId, organizationId },
    )
  })

  it('keeps an older draft editable until a stored action commandId is removed (#13916)', async () => {
    const action = { id: 'ok', label: 'Got it', commandId: 'staff.leave-requests.accept', isTerminal: true }
    const { command, draft, emFork, ctx } = createHarness(
      { actionData: { actions: [action] } },
      [{ recipientUserId, recipientType: 'to', deletedAt: null }],
    )

    await expect(command.execute(updateInput(), ctx)).rejects.toMatchObject({ status: 409 })
    expect(draft.isDraft).toBe(true)
    expect(draft.actionData).toEqual({ actions: [action] })
    expect(emFork.flush).not.toHaveBeenCalled()
    expect(emitMessagesEventMock).not.toHaveBeenCalled()

    const linkOnlyAction = { id: 'ok', label: 'Got it', href: '/backend/messages', isTerminal: true }
    await expect(command.execute(updateInput({ actionData: { actions: [linkOnlyAction] } }), ctx))
      .resolves.toEqual({ ok: true, id: messageId })
    expect(draft.isDraft).toBe(false)
    expect(draft.actionData).toEqual({ actions: [linkOnlyAction] })
  })

  it('hands the sent draft to the mailbox after the flip', async () => {
    const { command, draft, ctx } = createHarness({
      visibility: 'public',
      externalEmail: 'customer@example.com',
      bodyFormat: 'markdown',
      sendViaEmail: true,
    })
    handOffMessageToSenderMock.mockResolvedValueOnce({ ok: true })

    await expect(command.execute(updateInput({ senderChannelId: mailboxId }), ctx))
      .resolves.toEqual({ ok: true, id: messageId })

    expect(handOffMessageToSenderMock).toHaveBeenCalledWith(
      ctx.container,
      expect.objectContaining({ userId: senderUserId, tenantId, organizationId }),
      { senderChannelId: mailboxId, messageId },
    )
    expect(draft).toMatchObject({ isDraft: false, status: 'sent', threadId: messageId })
    expect(emitMessagesEventMock).toHaveBeenCalledWith(
      'messages.message.sent',
      expect.objectContaining({ messageId }),
      { persistent: true, tenantId, organizationId },
    )
  })

  it('rejects a stale mailbox draft before handing it off', async () => {
    const { command, draft, emFork, ctx } = createHarness({
      visibility: 'public',
      externalEmail: 'customer@example.com',
      updatedAt: new Date('2026-11-01T11:00:00.000Z'),
    })
    const request = new Request('https://example.com/api/messages/' + messageId, {
      method: 'PATCH',
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: '2026-11-01T10:00:00.000Z' },
    })

    await expect(command.execute(updateInput({ senderChannelId: mailboxId }), { ...ctx, request }))
      .rejects.toMatchObject({ status: 409 })
    expect(draft.isDraft).toBe(true)
    expect(emFork.rollback).toHaveBeenCalledTimes(1)
    expect(handOffMessageToSenderMock).not.toHaveBeenCalled()
    expect(emitMessagesEventMock).not.toHaveBeenCalled()
  })

  it('puts the draft back when the selected mailbox refuses the hand-off', async () => {
    const { command, emFork, ctx } = createHarness({ visibility: 'public', externalEmail: 'customer@example.com' })
    const fieldErrors = { senderChannelId: 'Mailbox disconnected' }
    handOffMessageToSenderMock.mockResolvedValueOnce({ ok: false, status: 422, error: 'Mailbox disconnected', fieldErrors })

    await expect(command.execute(updateInput({ senderChannelId: mailboxId, subject: 'Unsent edit' }), ctx))
      .rejects.toMatchObject({ status: 422, body: { fieldErrors } })
    expect(emFork.nativeUpdate).toHaveBeenCalledWith(
      Message,
      expect.objectContaining({ id: messageId }),
      expect.objectContaining({ isDraft: true, status: 'draft', sentAt: null }),
    )
    expect(emitMessagesEventMock).not.toHaveBeenCalled()
  })

  it('restores all delivery addresses, sending mode and mailbox atomically when undoing a scheduled edit', async () => {
    const scheduledAt = new Date(Date.now() + 3_600_000)
    const { command, draft, emFork, ctx } = createHarness({
      visibility: 'public',
      status: 'scheduled',
      scheduledAt,
      externalEmail: 'original@example.com',
      senderChannelId: mailboxId,
    })
    const audience = [
      { id: 'to-id', email: 'original@example.com', role: 'to', name: 'Original' },
      { id: 'cc-id', email: 'copy@example.com', role: 'cc', name: 'Copy' },
      { id: 'bcc-id', email: 'blind@example.com', role: 'bcc', name: null },
    ]
    findWithDecryptionMock.mockImplementation(async (_manager: unknown, entity: unknown) =>
      entity === MessageExternalParticipant ? audience : [],
    )
    const edit = updateInput({
      isDraft: undefined,
      externalEmails: ['edited@example.com'],
      sendSeparately: true,
      senderChannelId: null,
    })
    const { before } = await command.prepare(edit, ctx)
    await command.execute(edit, ctx)
    expect(draft).toMatchObject({ externalEmail: 'edited@example.com', emailSendSeparately: true, senderChannelId: null })
    emFork.create.mockClear()
    emFork.commit.mockClear()

    await command.undo({ ctx, logEntry: { payload: { undo: { before } } } })

    expect(draft).toMatchObject({
      externalEmail: 'original@example.com',
      emailSendSeparately: false,
      senderChannelId: mailboxId,
      scheduledAt,
      status: 'scheduled',
    })
    expect(emFork.nativeDelete).toHaveBeenLastCalledWith(MessageExternalParticipant, { messageId, tenantId, organizationId })
    const restored = emFork.create.mock.calls.filter(([entity]) => entity === MessageExternalParticipant).map(([, row]) => row)
    expect(restored).toMatchObject(audience.map((recipient) => ({
      ...recipient, messageId, tenantId, organizationId, deliveryStatus: null,
    })))
    expect(emFork.commit).toHaveBeenCalledTimes(1)
    expect(emFork.create.mock.invocationCallOrder[2]).toBeLessThan(emFork.commit.mock.invocationCallOrder[0])
    expect(emitMessagesEventMock).not.toHaveBeenCalled()
  })

  it('leaves the edited scheduled message intact when an older snapshot omits the original audience', async () => {
    const { command, draft, emFork, ctx } = createHarness({
      visibility: 'public',
      status: 'scheduled',
      externalEmail: 'edited@example.com',
    })
    const before = { message: { ...draft, externalEmail: 'original@example.com' }, recipients: [], objects: [], attachmentIds: [] }
    await expect(command.undo({ ctx, logEntry: { payload: { undo: { before } } } })).rejects.toMatchObject({ status: 409 })
    expect(draft.externalEmail).toBe('edited@example.com')
    expect(emFork.nativeDelete).not.toHaveBeenCalled()
    expect(emFork.rollback).toHaveBeenCalledTimes(1)
  })

  it('clears a stored mailbox on save and sends the reopened draft through the platform', async () => {
    const { command, draft, ctx } = createHarness({
      visibility: 'public',
      externalEmail: 'original@example.com',
      sourceEntityType: 'communication_channels.send_as_user',
      sourceEntityId: mailboxId,
      senderChannelId: mailboxId,
    })

    await command.execute(updateInput({ isDraft: undefined, senderChannelId: null }), ctx)
    expect(draft).toMatchObject({ senderChannelId: null, sourceEntityType: null, sourceEntityId: null, isDraft: true })
    await command.execute(updateInput(), ctx)

    expect(draft).toMatchObject({ emailDeliveryRoute: 'system', isDraft: false })
    expect(handOffMessageToSenderMock).not.toHaveBeenCalled()
    expect(assertExternalEmailBudgetMock).toHaveBeenCalledTimes(1)
  })

  const rescheduledAt = new Date(Date.now() + 7_200_000)
  rescheduledAt.setUTCSeconds(0, 0)
  it.each([
    ['send', { isDraft: false, externalEmails: [] }, 'sent'],
    ['reschedule', { isDraft: undefined, scheduledAt: rescheduledAt, externalEmails: [] }, 'scheduled'],
    ['edit', { isDraft: undefined }, 'scheduled'],
    ['save draft', { isDraft: undefined, scheduledAt: null }, 'draft'],
  ] as const)('drops every external addressee and mailbox on public to internal %s', async (_operation, patch, status) => {
    const { command, draft, emFork, ctx } = createHarness({
      visibility: 'public',
      status: 'scheduled',
      scheduledAt: new Date(Date.now() + 3_600_000),
      externalEmail: 'original@example.com',
      externalName: 'Original',
      emailSendSeparately: true,
      senderChannelId: mailboxId,
      sourceEntityType: 'communication_channels.send_as_user',
      sourceEntityId: mailboxId,
    })

    await command.execute(updateInput({
      ...patch,
      visibility: 'internal',
      recipients: [{ userId: recipientUserId, type: 'to' }],
      sendViaEmail: true,
    }), ctx)

    expect(draft).toMatchObject({
      status, visibility: 'internal', externalEmail: null, externalName: null, externalEmailHash: null,
      emailSendSeparately: false, senderChannelId: null, sourceEntityType: null, sourceEntityId: null,
    })
    expect(emFork.nativeDelete).toHaveBeenCalledWith(MessageExternalParticipant, { messageId, tenantId, organizationId })
    expect(emFork.create).not.toHaveBeenCalledWith(MessageExternalParticipant, expect.anything())
    expect(emFork.nativeUpdate).not.toHaveBeenCalledWith(MessageExternalParticipant, expect.anything(), expect.anything())
    expect(assertExternalEmailBudgetMock).not.toHaveBeenCalled()
    expect(handOffMessageToSenderMock).not.toHaveBeenCalled()
    if (status === 'sent') {
      expect(draft.emailDeliveryRoute).toBeNull()
      expect(emitMessagesEventMock).toHaveBeenCalledWith(
        'messages.message.sent',
        expect.objectContaining({ recipientUserIds: [recipientUserId], sendViaEmail: true, externalEmail: null }),
        expect.anything(),
      )
    }
  })

  it('keeps an empty address list and body only after cancelling the schedule', async () => {
    const { command, draft, emFork, ctx } = createHarness({
      visibility: 'public',
      status: 'scheduled',
      scheduledAt: new Date(Date.now() + 3_600_000),
      externalEmail: 'original@example.com',
      externalName: 'Original',
    })

    await expect(command.execute(updateInput({ isDraft: undefined, externalEmails: [] }), ctx)).rejects.toMatchObject({ status: 422 })
    await expect(command.execute(updateInput({ isDraft: undefined, body: '' }), ctx)).rejects.toThrow('body is required')
    expect(emFork.flush).not.toHaveBeenCalled()
    await command.execute(updateInput({ isDraft: undefined, externalEmails: [], body: '', scheduledAt: null }), ctx)

    expect(draft).toMatchObject({
      isDraft: true, status: 'draft', body: '', scheduledAt: null, externalEmail: null, externalName: null, externalEmailHash: null,
    })
    expect(emFork.nativeDelete).toHaveBeenCalledWith(MessageExternalParticipant, { messageId, tenantId, organizationId, role: 'to' })
    expect(emFork.create).not.toHaveBeenCalled()
    expect(emitMessagesEventMock).not.toHaveBeenCalled()
    await expect(command.execute(updateInput({ body: 'Restored' }), ctx)).rejects.toMatchObject({ status: 422 })
  })

  it('refuses to reopen a mailbox send by undoing an older draft edit', async () => {
    const { command, draft, emFork, ctx } = createHarness({ visibility: 'public', externalEmail: 'customer@example.com' })
    emFork.findOne.mockResolvedValueOnce(draft)
    const { before } = await command.prepare(updateInput({ isDraft: undefined, subject: 'Updated draft' }), ctx)
    await command.execute(updateInput({ isDraft: undefined, subject: 'Updated draft' }), ctx)
    handOffMessageToSenderMock.mockImplementationOnce(async () => {
      Object.assign(draft, { sourceEntityType: 'communication_channels.send_as_user', sourceEntityId: mailboxId })
      return { ok: true }
    })
    await command.execute(updateInput({ senderChannelId: mailboxId }), ctx)

    await expect(command.undo({ ctx, logEntry: { payload: { undo: { before } } } }))
      .rejects.toThrow('Undo cannot reopen a draft sent through a mailbox')
    expect(draft).toMatchObject({ isDraft: false, subject: 'Updated draft', sourceEntityId: mailboxId })
  })

  it('rejects sending an internal draft without input or preloaded recipients', async () => {
    const { command, emFork, ctx } = createHarness({}, [])

    await expect(command.execute(updateInput(), ctx)).rejects.toThrow('at least one recipient is required')

    expect(emFork.flush).not.toHaveBeenCalled()
    expect(emitMessagesEventMock).not.toHaveBeenCalled()
    expect(findWithDecryptionMock).toHaveBeenCalledWith(
      emFork,
      MessageRecipient,
      { messageId, deletedAt: null },
      undefined,
      { tenantId, organizationId },
    )
  })

  it.each([
    ['subject', { subject: '   ' }, 'subject is required'],
    ['body', { body: '   ' }, 'body is required'],
  ])('rejects sending a draft with blank final %s', async (_field, messageOverrides, expectedError) => {
    const { command, emFork, ctx } = createHarness(messageOverrides, [
      { recipientUserId, recipientType: 'to', deletedAt: null },
    ])

    await expect(command.execute(updateInput(), ctx)).rejects.toThrow(expectedError)

    expect(emFork.flush).not.toHaveBeenCalled()
    expect(emitMessagesEventMock).not.toHaveBeenCalled()
  })

  it('marks the draft sent, indexes it, and emits the sent event after flush', async () => {
    const { command, draft, emFork, eventBus, ctx } = createHarness({}, [
      { recipientUserId, recipientType: 'to', deletedAt: null },
    ])

    await expect(command.execute(updateInput(), ctx)).resolves.toEqual({ ok: true, id: messageId })

    expect(draft.isDraft).toBe(false)
    expect(draft.status).toBe('sent')
    expect(draft.sentAt).toBeInstanceOf(Date)
    expect(draft.threadId).toBe(messageId)
    // withAtomicFlush flushes per phase (SPEC-018): phase 1 (scalars) + phase 2
    // (recipients/attachments/send-status) → two boundary flushes.
    expect(emFork.flush).toHaveBeenCalledTimes(2)
    expect(eventBus.emitEvent).toHaveBeenCalledWith(
      'query_index.upsert_one',
      expect.objectContaining({
        entityType: 'messages:message',
        recordId: messageId,
        tenantId,
        organizationId,
      }),
      { tenantId, organizationId },
    )
    expect(emitMessagesEventMock).toHaveBeenCalledWith(
      'messages.message.sent',
      expect.objectContaining({
        messageId,
        senderUserId,
        recipientUserIds: [recipientUserId],
        sendViaEmail: false,
        externalEmail: null,
        tenantId,
        organizationId,
      }),
      { persistent: true, tenantId, organizationId },
    )
    expect(emFork.flush.mock.invocationCallOrder[0]).toBeLessThan(
      emitMessagesEventMock.mock.invocationCallOrder[0],
    )
    expect(emFork.begin).toHaveBeenCalledTimes(1)
    expect(emFork.commit).toHaveBeenCalledTimes(1)
    expect(emFork.rollback).not.toHaveBeenCalled()
    expect(emFork.begin.mock.invocationCallOrder[0]).toBeLessThan(
      emFork.flush.mock.invocationCallOrder[0],
    )
    expect(emFork.flush.mock.invocationCallOrder[0]).toBeLessThan(
      emFork.commit.mock.invocationCallOrder[0],
    )
  })

  it('links attachments with the acting principal so owner access policies apply', async () => {
    const { command, ctx } = createHarness({}, [
      { recipientUserId, recipientType: 'to', deletedAt: null },
    ])
    const attachmentId = '66666666-6666-4666-8666-666666666666'

    await command.execute(updateInput({ attachmentIds: [attachmentId] }), ctx)

    expect(linkAttachmentsToMessage).toHaveBeenCalledWith(
      expect.anything(), messageId, [attachmentId], organizationId, tenantId, { auth: ctx.auth, container: ctx.container },
    )
  })

  it('rejects an external draft send before mutation when the budget rejects it', async () => {
    const { command, emFork, ctx } = createHarness({
      visibility: 'public',
      externalEmail: 'recipient@example.com',
      sendViaEmail: true,
    }, [
      { recipientUserId, recipientType: 'to', deletedAt: null },
    ])
    const rejection = new Error('budget exceeded')
    assertExternalEmailBudgetMock.mockRejectedValueOnce(rejection)

    await expect(command.execute(updateInput(), ctx)).rejects.toBe(rejection)

    expect(assertExternalEmailBudgetMock).toHaveBeenCalledWith(
      ctx.container,
      { tenantId, userId: senderUserId },
      'recipient@example.com',
    )
    expect(emFork.flush).not.toHaveBeenCalled()
    expect(emitMessagesEventMock).not.toHaveBeenCalled()
  })

  it('rolls back the transaction and emits no events when the atomic flush fails', async () => {
    const { command, emFork, eventBus, ctx } = createHarness({}, [
      { recipientUserId, recipientType: 'to', deletedAt: null },
    ])
    const flushError = new Error('[internal] flush failed')
    emFork.flush.mockRejectedValueOnce(flushError)

    await expect(command.execute(updateInput(), ctx)).rejects.toThrow(flushError)

    expect(emFork.begin).toHaveBeenCalledTimes(1)
    expect(emFork.rollback).toHaveBeenCalledTimes(1)
    expect(emFork.commit).not.toHaveBeenCalled()
    expect(eventBus.emitEvent).not.toHaveBeenCalled()
    expect(emitMessagesEventMock).not.toHaveBeenCalled()
  })

  it('replaces the draft "to" participants and keeps copies when the addressees change', async () => {
    const { command, draft, emFork, ctx } = createHarness({ visibility: 'public' })

    await command.execute(
      updateInput({ isDraft: undefined, externalEmails: ['a@example.com', 'b@example.com'], sendSeparately: true }),
      ctx,
    )

    expect(draft.externalEmail).toBe('a@example.com')
    expect(draft.emailSendSeparately).toBe(true)
    expect(emFork.nativeDelete).toHaveBeenCalledWith(MessageExternalParticipant, { messageId, tenantId, organizationId, role: 'to' })
    expect(emFork.nativeDelete).not.toHaveBeenCalledWith(MessageExternalParticipant, { messageId, tenantId, organizationId })
    const created = emFork.create.mock.calls
      .filter(([entity]) => entity === MessageExternalParticipant)
      .map(([, data]) => data)
    expect(created).toEqual([
      expect.objectContaining({ messageId, role: 'to', email: 'a@example.com', deliveryStatus: null }),
      expect.objectContaining({ messageId, role: 'to', email: 'b@example.com', deliveryStatus: null }),
    ])
    expect(emFork.nativeUpdate).not.toHaveBeenCalled()
    expect(emFork.nativeDelete.mock.invocationCallOrder[0]).toBeLessThan(emFork.create.mock.invocationCallOrder[0])
  })

  it('keeps the participant set when the addressees are not part of the update', async () => {
    const { command, emFork, ctx } = createHarness({ visibility: 'public' })

    await command.execute(updateInput({ isDraft: undefined, subject: 'Changed' }), ctx)

    expect(emFork.nativeDelete).not.toHaveBeenCalledWith(MessageExternalParticipant, expect.anything())
  })

  it('marks the draft participants pending when the draft is sent', async () => {
    const { command, emFork, ctx } = createHarness({ visibility: 'public', externalEmail: 'a@example.com' })

    await command.execute(updateInput(), ctx)

    expect(emFork.nativeUpdate).toHaveBeenCalledWith(
      MessageExternalParticipant,
      { messageId, tenantId, organizationId, deliveryStatus: null },
      { deliveryStatus: 'pending' },
    )
  })

  it('purges removed draft attachments inside the transaction and queues search cleanup after commit', async () => {
    const { command, emFork, ctx } = createHarness()
    const deleted = {
      deletedCount: 1,
      purgedSections: [{ scope: { tenantId, organizationId }, sectionIds: ['section-1'] }],
    }
    deleteMessageAttachmentRowsMock.mockResolvedValue(deleted)

    await command.execute(updateInput({ isDraft: undefined, attachmentIds: [keptAttachmentId] }), ctx)

    expect(emFork.nativeDelete).not.toHaveBeenCalled()
    expect(deleteMessageAttachmentRowsMock).toHaveBeenCalledWith(emFork, {
      messageId,
      tenantId,
      organizationId,
      excludeIds: [keptAttachmentId],
      keepCopiesOfExcludedIds: true,
    })
    expect(enqueueMessageAttachmentSectionCleanupMock).toHaveBeenCalledWith(deleted)
    expect(emFork.begin.mock.invocationCallOrder[0]).toBeLessThan(
      deleteMessageAttachmentRowsMock.mock.invocationCallOrder[0],
    )
    expect(emFork.commit.mock.invocationCallOrder[0]).toBeLessThan(
      enqueueMessageAttachmentSectionCleanupMock.mock.invocationCallOrder[0],
    )
  })

  it('queues no search cleanup when the draft transaction rolls back', async () => {
    const { command, emFork, ctx } = createHarness()
    deleteMessageAttachmentRowsMock.mockResolvedValue({ deletedCount: 1, purgedSections: [] })
    emFork.flush.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('[internal] flush failed'))

    await expect(command.execute(updateInput({ isDraft: undefined, attachmentIds: [] }), ctx)).rejects.toThrow('flush failed')

    expect(deleteMessageAttachmentRowsMock).toHaveBeenCalledWith(emFork, expect.objectContaining({ excludeIds: [] }))
    expect(emFork.rollback).toHaveBeenCalledTimes(1)
    expect(enqueueMessageAttachmentSectionCleanupMock).not.toHaveBeenCalled()
  })

  it('denies sending an internal draft with sendViaEmail when caller lacks messages.email (#11494)', async () => {
    const userHasAllFeatures = jest.fn(async () => false)
    const { command, draft, emFork, ctx } = createHarness(
      { visibility: 'internal', sendViaEmail: false },
      [{ recipientUserId, recipientType: 'to', deletedAt: null }],
      { userHasAllFeatures },
    )

    await expect(
      command.execute(updateInput({ sendViaEmail: true, externalEmail: 'external@example.com' }), ctx),
    ).rejects.toThrow('Access denied')

    expect(userHasAllFeatures).toHaveBeenCalledWith(senderUserId, ['messages.email'], {
      tenantId,
      organizationId,
    })
    expect(draft.isDraft).toBe(true)
    expect(assertExternalEmailBudgetMock).not.toHaveBeenCalled()
    expect(emFork.flush).not.toHaveBeenCalled()
    expect(emitMessagesEventMock).not.toHaveBeenCalled()
  })

  it('denies sending a saved internal draft with stored sendViaEmail=true when caller lacks messages.email (#11494)', async () => {
    const userHasAllFeatures = jest.fn(async () => false)
    const { command, draft, emFork, ctx } = createHarness(
      { visibility: 'internal', sendViaEmail: true, externalEmail: 'external@example.com' },
      [{ recipientUserId, recipientType: 'to', deletedAt: null }],
      { userHasAllFeatures },
    )

    await expect(command.execute(updateInput(), ctx)).rejects.toThrow('Access denied')

    expect(userHasAllFeatures).toHaveBeenCalledWith(senderUserId, ['messages.email'], {
      tenantId,
      organizationId,
    })
    expect(draft.isDraft).toBe(true)
    expect(emFork.flush).not.toHaveBeenCalled()
    expect(emitMessagesEventMock).not.toHaveBeenCalled()
  })

  it('allows sending an internal draft with sendViaEmail when caller holds messages.email without requiring channel thread access (#11494)', async () => {
    const userHasAllFeatures = jest.fn(async (_userId: string, features: string[]) => features.includes('messages.email'))
    const resolveChannelThreadAccess = jest.fn(async () => ({ canAccess: false }))
    const { command, draft, ctx } = createHarness(
      { visibility: 'internal', sendViaEmail: false },
      [{ recipientUserId, recipientType: 'to', deletedAt: null }],
      { userHasAllFeatures, resolveChannelThreadAccess },
    )

    await expect(
      command.execute(updateInput({ sendViaEmail: true, externalEmail: 'external@example.com' }), ctx),
    ).resolves.toEqual({ ok: true, id: messageId })

    expect(userHasAllFeatures).toHaveBeenCalledWith(senderUserId, ['messages.email'], {
      tenantId,
      organizationId,
    })
    expect(resolveChannelThreadAccess).not.toHaveBeenCalled()
    expect(draft.isDraft).toBe(false)
    expect(draft.sendViaEmail).toBe(true)
    expect(emitMessagesEventMock).toHaveBeenCalledWith(
      'messages.message.sent',
      expect.objectContaining({
        messageId,
        sendViaEmail: true,
        externalEmail: 'external@example.com',
      }),
      { persistent: true, tenantId, organizationId },
    )
  })

  it('allows sending an internal draft without sendViaEmail when caller lacks messages.email (#11494)', async () => {
    const userHasAllFeatures = jest.fn(async () => false)
    const { command, draft, ctx } = createHarness(
      { visibility: 'internal', sendViaEmail: false },
      [{ recipientUserId, recipientType: 'to', deletedAt: null }],
      { userHasAllFeatures },
    )

    await expect(command.execute(updateInput(), ctx)).resolves.toEqual({ ok: true, id: messageId })

    expect(userHasAllFeatures).not.toHaveBeenCalled()
    expect(draft.isDraft).toBe(false)
    expect(emitMessagesEventMock).toHaveBeenCalledWith(
      'messages.message.sent',
      expect.objectContaining({
        messageId,
        sendViaEmail: false,
      }),
      { persistent: true, tenantId, organizationId },
    )
  })
})
