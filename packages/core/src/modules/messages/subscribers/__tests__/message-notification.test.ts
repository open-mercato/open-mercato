import handle from '../message-notification'

const enqueueMock = jest.fn(async () => 'job-1')
const createQueueMock = jest.fn(() => ({ enqueue: enqueueMock }))
const createMock = jest.fn(async () => ({}))
const createBatchMock = jest.fn(async () => [])
const resolveNotificationServiceMock = jest.fn(() => ({ create: createMock, createBatch: createBatchMock }))
const buildBatchNotificationFromTypeMock = jest.fn((_typeDef: unknown, options: { recipientUserIds: string[]; groupKey?: string }) => ({
  type: 'messages.new',
  recipientUserIds: options.recipientUserIds,
  ...(options.groupKey ? { groupKey: options.groupKey } : {}),
}))
const findOneWithDecryptionMock = jest.fn()

jest.mock('@open-mercato/queue', () => ({
  createQueue: (...args: unknown[]) => createQueueMock(...args),
}))
jest.mock('@open-mercato/core/modules/notifications/lib/notificationService', () => ({
  resolveNotificationService: (...args: unknown[]) => resolveNotificationServiceMock(...args),
}))
jest.mock('@open-mercato/core/modules/notifications/lib/notificationBuilder', () => ({
  buildBatchNotificationFromType: (...args: unknown[]) => buildBatchNotificationFromTypeMock(...args),
}))
jest.mock('@open-mercato/core/modules/messages/notifications', () => ({
  notificationTypes: [{ type: 'messages.new', module: 'messages', titleKey: 'messages.notifications.new.title' }],
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
}))

describe('messages sent subscriber', () => {
  const queueStrategy = process.env.QUEUE_STRATEGY
  const ctx = { resolve: jest.fn(() => ({ fork: () => ({}) })) }

  beforeEach(() => {
    jest.clearAllMocks()
    delete process.env.QUEUE_STRATEGY
    findOneWithDecryptionMock
      .mockResolvedValueOnce({ subject: 'Subject line' })
      .mockResolvedValueOnce({ name: 'Sender User', email: 'sender@example.com' })
  })

  afterAll(() => {
    process.env.QUEUE_STRATEGY = queueStrategy
  })

  it('skips enqueue when sendViaEmail is false', async () => {
    await handle({
      messageId: 'message-1',
      senderUserId: 'sender-1',
      recipientUserIds: ['u1'],
      sendViaEmail: false,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    }, ctx)

    expect(createQueueMock).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
    expect(resolveNotificationServiceMock).toHaveBeenCalledTimes(1)
    expect(createBatchMock).toHaveBeenCalledTimes(1)
  })

  it('queues deduplicated recipient jobs and one external job', async () => {
    process.env.QUEUE_STRATEGY = 'async'

    await handle({
      messageId: 'message-1',
      senderUserId: 'sender-1',
      recipientUserIds: ['u1', 'u1', 'u2'],
      sendViaEmail: true,
      externalEmail: ' ext@example.com ',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    }, ctx)

    expect(createQueueMock).toHaveBeenCalledWith('messages-email', 'async')
    expect(enqueueMock).toHaveBeenCalledTimes(3)
    expect(resolveNotificationServiceMock).toHaveBeenCalledTimes(1)
    expect(buildBatchNotificationFromTypeMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'messages.new' }),
      expect.objectContaining({
        recipientUserIds: ['u1', 'u2'],
        sourceEntityId: 'message-1',
        titleVariables: { title: 'Subject line', from: 'Sender User' },
        bodyVariables: { title: 'Subject line', from: 'Sender User' },
      }),
    )
    expect(createBatchMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'messages.new' }),
      expect.objectContaining({ tenantId: 'tenant-1', organizationId: 'org-1' }),
    )

    expect(enqueueMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ type: 'recipient', recipientUserId: 'u1' }),
    )
    expect(enqueueMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ type: 'recipient', recipientUserId: 'u2' }),
    )
    expect(enqueueMock).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ type: 'external', email: 'ext@example.com' }),
    )
  })

  it('skips the external job for a send_as_user sourced message but still notifies internal recipients', async () => {
    findOneWithDecryptionMock.mockResolvedValueOnce({ sourceEntityType: 'communication_channels.send_as_user' })

    await handle({
      messageId: 'message-1',
      senderUserId: 'sender-1',
      recipientUserIds: ['u1'],
      sendViaEmail: true,
      externalEmail: 'ext@example.com',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    }, ctx)

    expect(enqueueMock).toHaveBeenCalledTimes(1)
    expect(enqueueMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'recipient', recipientUserId: 'u1' }),
    )
    expect(enqueueMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'external' }),
    )
  })

  it('skips the external job for an external_conversation sourced message', async () => {
    findOneWithDecryptionMock.mockResolvedValueOnce({ sourceEntityType: 'communication_channels.external_conversation' })

    await handle({
      messageId: 'message-1',
      senderUserId: 'sender-1',
      recipientUserIds: ['u1'],
      sendViaEmail: true,
      externalEmail: 'ext@example.com',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    }, ctx)

    expect(enqueueMock).toHaveBeenCalledTimes(1)
    expect(enqueueMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'recipient', recipientUserId: 'u1' }),
    )
    expect(enqueueMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'external' }),
    )
  })

  it('names the external correspondent, not the system user, for a channel-ingested message (#6093)', async () => {
    findOneWithDecryptionMock.mockReset()
    findOneWithDecryptionMock
      .mockResolvedValueOnce({
        subject: 'Re: Quote #123',
        externalName: 'Alice Customer',
        externalEmail: 'alice@example.com',
      })
      .mockResolvedValueOnce({ name: 'Outlook', email: 'system@example.com' })

    await handle({
      messageId: 'message-1',
      senderUserId: 'system-user',
      recipientUserIds: ['assignee-1'],
      sendViaEmail: false,
      inboundFromChannel: true,
      externalEmail: 'alice@example.com',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    }, ctx)

    expect(buildBatchNotificationFromTypeMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'messages.new' }),
      expect.objectContaining({
        recipientUserIds: ['assignee-1'],
        titleVariables: { title: 'Re: Quote #123', from: 'Alice Customer' },
      }),
    )
    // Ingest passes sendViaEmail=false: no email job for the assignee, no echo.
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('falls back to the external address when the correspondent has no display name', async () => {
    findOneWithDecryptionMock.mockReset()
    findOneWithDecryptionMock
      .mockResolvedValueOnce({ subject: 'Hi', externalName: null, externalEmail: 'alice@example.com' })
      .mockResolvedValueOnce({ name: 'Outlook', email: 'system@example.com' })

    await handle({
      messageId: 'message-1',
      senderUserId: 'system-user',
      recipientUserIds: ['assignee-1'],
      sendViaEmail: false,
      inboundFromChannel: true,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    }, ctx)

    expect(buildBatchNotificationFromTypeMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ titleVariables: { title: 'Hi', from: 'alice@example.com' } }),
    )
  })

  it('uses local strategy by default', async () => {
    await handle({
      messageId: 'message-1',
      senderUserId: 'sender-1',
      recipientUserIds: ['u1'],
      sendViaEmail: true,
      tenantId: 'tenant-1',
      organizationId: null,
    }, ctx)

    expect(createQueueMock).toHaveBeenCalledWith('messages-email', 'local')
  })

  it('notifies each BCC recipient in an isolated deduplicated batch so batch_created SSE never leaks BCC IDs (#13961)', async () => {
    const emFind = jest.fn(async () => [
      { messageId: 'message-1', recipientUserId: 'u-bcc-1', recipientType: 'bcc', deletedAt: null },
      { messageId: 'message-1', recipientUserId: 'u-bcc-2', recipientType: 'bcc', deletedAt: null },
    ])
    const ctxWithEmFind = {
      resolve: jest.fn(() => ({ fork: () => ({ find: emFind }) })),
    }

    await handle({
      messageId: 'message-1',
      senderUserId: 'sender-1',
      recipientUserIds: ['u-to'],
      sendViaEmail: true,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    }, ctxWithEmFind)

    expect(emFind).toHaveBeenCalledWith(expect.anything(), {
      messageId: 'message-1',
      recipientType: 'bcc',
      deletedAt: null,
    })
    expect(buildBatchNotificationFromTypeMock).toHaveBeenCalledTimes(3)
    expect(buildBatchNotificationFromTypeMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ type: 'messages.new' }),
      expect.objectContaining({ recipientUserIds: ['u-to'], groupKey: 'messages.new:message-1' }),
    )
    expect(buildBatchNotificationFromTypeMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ type: 'messages.new' }),
      expect.objectContaining({ recipientUserIds: ['u-bcc-1'], groupKey: 'messages.new:message-1' }),
    )
    expect(buildBatchNotificationFromTypeMock).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ type: 'messages.new' }),
      expect.objectContaining({ recipientUserIds: ['u-bcc-2'], groupKey: 'messages.new:message-1' }),
    )
    expect(createBatchMock).toHaveBeenCalledTimes(3)
    for (const [callIndex, recipientIds] of [[1, ['u-to']], [2, ['u-bcc-1']], [3, ['u-bcc-2']]] as const) {
      expect(createBatchMock).toHaveBeenNthCalledWith(
        callIndex,
        expect.objectContaining({ type: 'messages.new', recipientUserIds: recipientIds, groupKey: 'messages.new:message-1' }),
        expect.objectContaining({ tenantId: 'tenant-1', organizationId: 'org-1' }),
        { skipExistingGroup: true },
      )
    }
    expect(createMock).not.toHaveBeenCalled()
    expect(enqueueMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'recipient', recipientUserId: 'u-to' }),
    )
    expect(enqueueMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'recipient', recipientUserId: 'u-bcc-1' }),
    )
    expect(enqueueMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'recipient', recipientUserId: 'u-bcc-2' }),
    )
  })

  it('notifies BCC-only messages in isolated single-recipient batches without combining recipients (#13961)', async () => {
    const emFind = jest.fn(async () => [
      { messageId: 'message-1', recipientUserId: 'u-bcc-only', recipientType: 'bcc', deletedAt: null },
    ])
    const ctxWithEmFind = {
      resolve: jest.fn(() => ({ fork: () => ({ find: emFind }) })),
    }

    await handle({
      messageId: 'message-1',
      senderUserId: 'sender-1',
      recipientUserIds: [],
      sendViaEmail: false,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    }, ctxWithEmFind)

    expect(buildBatchNotificationFromTypeMock).toHaveBeenCalledTimes(1)
    expect(buildBatchNotificationFromTypeMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'messages.new' }),
      expect.objectContaining({ recipientUserIds: ['u-bcc-only'], groupKey: 'messages.new:message-1' }),
    )
    expect(createBatchMock).toHaveBeenCalledTimes(1)
    expect(createBatchMock).toHaveBeenCalledWith(
      expect.objectContaining({ recipientUserIds: ['u-bcc-only'], groupKey: 'messages.new:message-1' }),
      expect.objectContaining({ tenantId: 'tenant-1', organizationId: 'org-1' }),
      { skipExistingGroup: true },
    )
    expect(createMock).not.toHaveBeenCalled()
  })

  it('demotes BCC recipients present in legacy payloads and continues on per-BCC notification errors (#13961)', async () => {
    const emFind = jest.fn(async () => [
      { messageId: 'message-1', recipientUserId: 'u-bcc-1', recipientType: 'bcc', deletedAt: null },
      { messageId: 'message-1', recipientUserId: 'u-bcc-2', recipientType: 'bcc', deletedAt: null },
    ])
    const ctxWithEmFind = {
      resolve: jest.fn(() => ({ fork: () => ({ find: emFind }) })),
    }
    createBatchMock
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('recipient out of scope'))
      .mockResolvedValueOnce([])

    await handle({
      messageId: 'message-1',
      senderUserId: 'sender-1',
      recipientUserIds: ['u-to', 'u-bcc-1'],
      sendViaEmail: true,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    }, ctxWithEmFind)

    expect(buildBatchNotificationFromTypeMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ type: 'messages.new' }),
      expect.objectContaining({ recipientUserIds: ['u-to'], groupKey: 'messages.new:message-1' }),
    )
    expect(buildBatchNotificationFromTypeMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ type: 'messages.new' }),
      expect.objectContaining({ recipientUserIds: ['u-bcc-1'], groupKey: 'messages.new:message-1' }),
    )
    expect(buildBatchNotificationFromTypeMock).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ type: 'messages.new' }),
      expect.objectContaining({ recipientUserIds: ['u-bcc-2'], groupKey: 'messages.new:message-1' }),
    )
    expect(createBatchMock).toHaveBeenCalledTimes(3)
    expect(enqueueMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'recipient', recipientUserId: 'u-to' }))
    expect(enqueueMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'recipient', recipientUserId: 'u-bcc-1' }))
    expect(enqueueMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'recipient', recipientUserId: 'u-bcc-2' }))
  })
})
