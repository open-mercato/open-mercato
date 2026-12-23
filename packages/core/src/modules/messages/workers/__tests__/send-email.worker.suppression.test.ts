import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { emitMessagesEvent } from '../../events'
import { sendMessageEmailToExternal, sendMessageEmailToRecipient } from '../../lib/email-sender'
import { getMessageEmailAttachments } from '../../lib/attachments'
import { registerOutboundPolicy, unregisterOutboundPolicy } from '../../lib/outboundPolicy'
import handle from '../send-email.worker'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
}))

jest.mock('../../events', () => ({
  emitMessagesEvent: jest.fn(),
}))

jest.mock('../../lib/email-sender', () => ({
  sendMessageEmailToExternal: jest.fn(),
  sendMessageEmailToRecipient: jest.fn(),
}))

jest.mock('../../lib/attachments', () => ({
  getMessageEmailAttachments: jest.fn(async () => []),
}))

const findOneWithDecryptionMock = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>
const emitMessagesEventMock = emitMessagesEvent as jest.MockedFunction<typeof emitMessagesEvent>
const sendExternalMock = sendMessageEmailToExternal as jest.MockedFunction<typeof sendMessageEmailToExternal>
const sendRecipientMock = sendMessageEmailToRecipient as jest.MockedFunction<typeof sendMessageEmailToRecipient>
const getAttachmentsMock = getMessageEmailAttachments as jest.MockedFunction<typeof getMessageEmailAttachments>

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const MESSAGE_ID = '33333333-3333-4333-8333-333333333333'
const SENDER_ID = '44444444-4444-4444-8444-444444444444'
const RECIPIENT_USER_ID = '55555555-5555-4555-8555-555555555555'

describe('messages send-email worker outbound suppression enforcement', () => {
  const policyId = 'test.send_email_suppression'

  beforeEach(() => {
    jest.clearAllMocks()
    getAttachmentsMock.mockResolvedValue([])
  })

  afterEach(() => {
    unregisterOutboundPolicy(policyId)
  })

  it('blocks external delivery before sendMessageEmailToExternal when suppressed after enqueue', async () => {
    registerOutboundPolicy({
      id: policyId,
      evaluate: async () => ({
        allowed: false,
        reasonCode: 'SUPPRESSED_CHANNEL',
        evaluatedAt: new Date().toISOString(),
        decisionRefs: [],
        errorMessage: 'Recipient is marked Do Not Email; email outreach is suppressed.',
      }),
    })

    const nativeUpdate = jest.fn(async () => 1)
    const em = {
      fork() {
        return this
      },
      find: jest.fn(async () => []),
      findOne: jest.fn(async () => null),
      nativeUpdate,
    }
    const eventBus = { emit: jest.fn() }

    findOneWithDecryptionMock
      .mockResolvedValueOnce({
        id: MESSAGE_ID,
        senderUserId: SENDER_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        subject: 'Outreach',
        body: 'Hello',
      } as never)
      .mockResolvedValueOnce({
        id: SENDER_ID,
        name: 'Staff Sender',
        email: 'staff@acme.test',
      } as never)

    await handle(
      {
        id: 'job-1',
        payload: {
          type: 'external',
          messageId: MESSAGE_ID,
          email: 'suppressed@example.com',
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
        },
        createdAt: new Date().toISOString(),
      },
      {
        jobId: 'job-1',
        attemptNumber: 1,
        queueName: 'messages-email',
        resolve: <T = unknown>(name: string): T => {
          if (name === 'em') return em as T
          if (name === 'eventBus') return eventBus as T
          if (name === 'rbacService') return { userHasAllFeatures: async () => true } as T
          if (name === 'attachmentService') return undefined as T
          throw new Error(`Unexpected resolve: ${name}`)
        },
      },
    )

    expect(sendExternalMock).not.toHaveBeenCalled()
    expect(nativeUpdate).toHaveBeenCalledTimes(2)
    expect(emitMessagesEventMock).toHaveBeenCalledWith(
      'messages.message.email_failed',
      expect.objectContaining({
        messageId: MESSAGE_ID,
        target: 'external',
        email: 'suppressed@example.com',
        error: expect.stringContaining('Do Not Email'),
      }),
      { persistent: true, tenantId: TENANT_ID, organizationId: ORG_ID },
    )
  })

  it('keeps internal staff recipient emails operational even when CRM outreach policy would deny', async () => {
    const evaluate = jest.fn(async () => ({
      allowed: false,
      reasonCode: 'SUPPRESSED_GLOBAL' as const,
      evaluatedAt: new Date().toISOString(),
      decisionRefs: [],
    }))
    registerOutboundPolicy({ id: policyId, evaluate })

    const em = {
      fork() {
        return this
      },
      find: jest.fn(async () => []),
      findOne: jest.fn(async () => ({
        messageId: MESSAGE_ID,
        recipientUserId: RECIPIENT_USER_ID,
        emailSentAt: null,
      })),
      nativeUpdate: jest.fn(async () => 1),
    }
    const eventBus = { emit: jest.fn() }

    findOneWithDecryptionMock
      .mockResolvedValueOnce({
        id: MESSAGE_ID,
        senderUserId: SENDER_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        subject: 'Internal Notice',
        body: 'Staff only',
      } as never)
      .mockResolvedValueOnce({ id: SENDER_ID, name: 'Sender', email: 'sender@acme.test' } as never)
      .mockResolvedValueOnce({ id: RECIPIENT_USER_ID, name: 'Colleague', email: 'colleague@acme.test' } as never)

    await handle(
      {
        id: 'job-2',
        payload: {
          type: 'recipient',
          messageId: MESSAGE_ID,
          recipientUserId: RECIPIENT_USER_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
        },
        createdAt: new Date().toISOString(),
      },
      {
        jobId: 'job-2',
        attemptNumber: 1,
        queueName: 'messages-email',
        resolve: <T = unknown>(name: string): T => {
          if (name === 'em') return em as T
          if (name === 'eventBus') return eventBus as T
          if (name === 'rbacService') return { userHasAllFeatures: async () => true } as T
          if (name === 'attachmentService') return undefined as T
          throw new Error(`Unexpected resolve: ${name}`)
        },
      },
    )

    expect(evaluate).not.toHaveBeenCalled()
    expect(sendRecipientMock).toHaveBeenCalledTimes(1)
  })
})
