import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { Message, MessageExternalParticipant } from '../../data/entities'
import { createMessageDeliveryReader } from '../messageDeliveryReader'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(), findWithDecryption: jest.fn(),
}))

const em = {} as EntityManager
const scope = { tenantId: 'tenant', organizationId: 'organization' }
const input = { messageId: 'message', senderUserId: 'sender', userChannelId: 'mailbox' }
const reader = createMessageDeliveryReader(em)

beforeEach(() => jest.clearAllMocks())

it('confines the joint send to its sender and mailbox and fetches only enough participants to establish uniqueness', async () => {
  jest.mocked(findOneWithDecryption).mockResolvedValueOnce({
    id: input.messageId, senderUserId: input.senderUserId, sourceEntityId: input.userChannelId, threadId: 'thread', body: 'private',
  })
  const participant = { role: 'to', email: 'person@example.test', deliveryStatus: 'failed' }
  jest.mocked(findWithDecryption).mockResolvedValueOnce([{ ...participant, deliveryError: 'private' }])
  await expect(reader.readJointEmail(scope, input)).resolves.toEqual({
    senderUserId: input.senderUserId, sourceEntityId: input.userChannelId, threadId: 'thread', parentMessageId: null,
    participants: [{ ...participant, sentAt: null, nextAttemptAt: null }],
  })
  expect(findOneWithDecryption).toHaveBeenCalledWith(em, Message, {
    ...scope, id: input.messageId, senderUserId: input.senderUserId, sourceEntityId: input.userChannelId, deletedAt: null,
    sourceEntityType: 'communication_channels.send_as_user', visibility: 'public', isDraft: false, emailSendSeparately: false,
  }, expect.objectContaining({ disableIdentityMap: true }), scope)
  expect(findWithDecryption).toHaveBeenCalledWith(em, MessageExternalParticipant, { ...scope, messageId: input.messageId }, {
    fields: ['role', 'email', 'deliveryStatus', 'sentAt', 'nextAttemptAt'], limit: 2, disableIdentityMap: true,
  }, scope)
})

it('skips the participant lookup when the actor or scope cannot establish a matching send', async () => {
  await expect(reader.readJointEmail({ ...scope, organizationId: '' }, input)).resolves.toBeNull()
  await expect(reader.readJointEmail(scope, { ...input, senderUserId: '' })).resolves.toBeNull()
  expect(findOneWithDecryption).not.toHaveBeenCalled()
  jest.mocked(findOneWithDecryption).mockResolvedValueOnce(null)
  await expect(reader.readJointEmail(scope, input)).resolves.toBeNull()
  expect(findWithDecryption).not.toHaveBeenCalled()
})
