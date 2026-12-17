import { validatePrivacyDeclaration } from '@open-mercato/shared/modules/privacy'
import {
  CommunicationChannel,
  ExternalConversation,
  ExternalMessage,
  MessageChannelLink,
  MessageReaction,
} from '../data/entities'
import { createCommunicationChannelsPrivacyHandler } from '../lib/privacy'
import { createCredentialsService } from '../../integrations/lib/credentials-service'
import { IntegrationCredentials } from '../../integrations/data/entities'
import privacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const PERSON_ID = '44444444-4444-4444-8444-444444444444'
const CHANNEL_ID = '55555555-5555-4555-8555-555555555551'
const CONV_ID = '55555555-5555-4555-8555-555555555552'
const EXT_MSG_ID = '55555555-5555-4555-8555-555555555553'
const LINK_IN_ID = '55555555-5555-4555-8555-555555555554'
const LINK_OUT_ID = '55555555-5555-4555-8555-555555555555'
const REACT_ID = '55555555-5555-4555-8555-555555555556'

describe('communication_channels privacy', () => {
  it('reports an expired subject-resolution scan', async () => {
    const em = { find: jest.fn(async () => []) }
    const handler = createCommunicationChannelsPrivacyHandler(em as never)
    const markScanIncomplete = jest.fn()
    await expect(handler.findSubjects!(
      { tenantId: TENANT_ID, organizationId: ORG_ID },
      { emails: ['jan@example.com'] },
      { deadlineMs: 0, markScanIncomplete },
    )).resolves.toEqual([])
    expect(markScanIncomplete).toHaveBeenCalled()
    expect(em.find).not.toHaveBeenCalled()
  })

  it.each([true, false])('fails closed on unreadable lookup ciphertext when dryRun is %s', async (dryRun) => {
    const em = {
      find: jest.fn(async (entity: unknown) => entity === ExternalMessage
        ? [{ id: 'opaque-row', senderIdentifier: 'AAAAAAAAAAAAAAAA:AAAA:AAAAAAAAAAAAAAAAAAAAAA==:v1' }]
        : []),
      nativeDelete: jest.fn(),
      flush: jest.fn(),
    }
    const handler = createCommunicationChannelsPrivacyHandler(em as never)
    const request = { scope: { tenantId: TENANT_ID, organizationId: ORG_ID }, lookup: { emails: ['jan@example.com'] } }

    await expect(handler.eraseSubject!(request, { dryRun, mode: 'hard_delete' }))
      .rejects.toThrow('Communication channel privacy scan did not complete')
    expect(em.flush).not.toHaveBeenCalled()
    expect(em.nativeDelete).not.toHaveBeenCalled()
  })

  it('validates privacy declaration', () => {
    const validated = validatePrivacyDeclaration('communication_channels', privacy)
    expect(validated.dataClasses[0]?.id).toBe('communication_channels.conversations')
    expect(validated.dataClasses[0]?.identifierKinds).toEqual(['user_id', 'person_id', 'email', 'phone'])
  })

  it('disconnects user-owned channels, deletes credentials and reactions for auth:user', async () => {
    const channel = Object.assign(new CommunicationChannel(), {
      id: CHANNEL_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      providerKey: 'gmail',
      channelType: 'email',
      displayName: 'Staff Gmail',
      externalIdentifier: 'staff@acme.com',
      credentialsRef: '66666666-6666-4666-8666-666666666666',
      inboundSources: ['Clients/Jane Doe'],
      inboundSourcesUpdatedAt: new Date('2026-11-01T00:00:00.000Z'),
      status: 'connected',
      isActive: true,
      isPrimary: true,
    })
    const reaction = Object.assign(new MessageReaction(), {
      id: REACT_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      messageId: '77777777-7777-4777-8777-777777777777',
      emoji: '👍',
      reactedByUserId: USER_ID,
    })

    const em = {
      find: jest.fn(async (entity: unknown) => {
        if (entity === CommunicationChannel) return [channel]
        if (entity === MessageReaction) return [reaction]
        return []
      }),
      nativeDelete: jest.fn(async () => 1),
      flush: jest.fn(async () => undefined),
    }
    const deleteForUser = jest.fn(async () => 1)
    const handler = createCommunicationChannelsPrivacyHandler(em as never, { deleteForUser })

    const result = await handler.eraseSubject!(
      {
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        subject: { kind: 'auth:user', id: USER_ID },
        lookup: {},
      },
      { dryRun: false, mode: 'anonymize' },
    )

    expect(result.anonymized).toBe(1)
    expect(result.deleted).toBe(1)
    expect(channel.status).toBe('disconnected')
    expect(channel.isActive).toBe(false)
    expect(channel.credentialsRef).toBeNull()
    expect(channel.externalIdentifier).toBeNull()
    expect(channel.inboundSources).toBeNull()
    expect(channel.inboundSourcesUpdatedAt?.getTime()).toBeGreaterThan(new Date('2026-11-01T00:00:00.000Z').getTime())
    expect(deleteForUser).toHaveBeenCalledWith({ tenantId: TENANT_ID, userId: USER_ID, organizationId: ORG_ID })
    expect(em.nativeDelete).toHaveBeenCalledWith(MessageReaction, { id: { $in: [REACT_ID] } })
  })

  it('omits organizationId when erasing tenant-wide and trims organizationId in credentialsService.deleteForUser', async () => {
    const em = {
      find: jest.fn(async () => []),
      nativeDelete: jest.fn(async () => 2),
      flush: jest.fn(async () => undefined),
    }
    const deleteForUser = jest.fn(async () => 1)
    const handler = createCommunicationChannelsPrivacyHandler(em as never, { deleteForUser })

    await handler.eraseSubject!(
      {
        scope: { tenantId: TENANT_ID },
        subject: { kind: 'auth:user', id: USER_ID },
        lookup: {},
      },
      { dryRun: false, mode: 'anonymize' },
    )
    expect(deleteForUser).toHaveBeenCalledWith({ tenantId: TENANT_ID, userId: USER_ID })

    const credentialsService = createCredentialsService(em as never)
    await credentialsService.deleteForUser({
      tenantId: ` ${TENANT_ID} `,
      userId: ` ${USER_ID} `,
      organizationId: ` ${ORG_ID} `,
    })
    expect(em.nativeDelete).toHaveBeenCalledWith(IntegrationCredentials, {
      tenantId: TENANT_ID,
      userId: USER_ID,
      organizationId: ORG_ID,
    })

    await credentialsService.deleteForUser({
      tenantId: TENANT_ID,
      userId: USER_ID,
      organizationId: '   ',
    })
    expect(em.nativeDelete).toHaveBeenLastCalledWith(IntegrationCredentials, {
      tenantId: TENANT_ID,
      userId: USER_ID,
    })
  })

  it('clears external conversation, message sender, inbound link payload/metadata, and external reactions for person', async () => {
    const conv = Object.assign(new ExternalConversation(), {
      id: CONV_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      channelId: CHANNEL_ID,
      externalConversationId: 'ext-conv-1',
      subject: 'Order inquiry from Jan',
      contactPersonId: PERSON_ID,
    })
    const extMsg = Object.assign(new ExternalMessage(), {
      id: EXT_MSG_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      channelId: CHANNEL_ID,
      conversationId: CONV_ID,
      externalMessageId: 'ext-msg-1',
      direction: 'inbound',
      senderIdentifier: 'jan@example.com',
      senderDisplayName: 'Jan Kowalski',
    })
    const linkIn = Object.assign(new MessageChannelLink(), {
      id: LINK_IN_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      messageId: '77777777-7777-4777-8777-777777777771',
      externalConversationId: CONV_ID,
      externalMessageId: EXT_MSG_ID,
      providerKey: 'gmail',
      channelType: 'email',
      direction: 'inbound',
      channelPayload: { rawBody: 'secret' },
      channelMetadata: { from: 'jan@example.com' },
    })
    const linkOut = Object.assign(new MessageChannelLink(), {
      id: LINK_OUT_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      messageId: '77777777-7777-4777-8777-777777777772',
      externalConversationId: CONV_ID,
      providerKey: 'gmail',
      channelType: 'email',
      direction: 'outbound',
      channelPayload: { text: 'staff reply' },
      channelMetadata: { info: 'keep' },
    })
    const extReact = Object.assign(new MessageReaction(), {
      id: REACT_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      messageId: linkIn.messageId,
      emoji: '❤️',
      reactedByExternalId: 'jan@example.com',
      reactedByDisplayName: 'Jan',
    })

    const em = {
      find: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === ExternalConversation) return [conv]
        if (entity === ExternalMessage) return where.id ? [] : [extMsg]
        if (entity === MessageChannelLink) return [linkIn, linkOut]
        if (entity === MessageReaction) return where.id ? [] : [extReact]
        return []
      }),
      nativeDelete: jest.fn(async () => 1),
      flush: jest.fn(async () => undefined),
    }

    const handler = createCommunicationChannelsPrivacyHandler(em as never)
    const result = await handler.eraseSubject!(
      {
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        subject: { kind: 'customers:person', id: PERSON_ID },
        lookup: { emails: ['jan@example.com'] },
      },
      { dryRun: false, mode: 'anonymize' },
    )

    expect(result.anonymized).toBe(3) // conv + extMsg + inbound link
    expect(result.deleted).toBe(1) // reaction
    expect(conv.subject).toBeNull()
    expect(conv.contactPersonId).toBeNull()
    expect(extMsg.senderIdentifier).toBeNull()
    expect(extMsg.senderDisplayName).toBeNull()
    expect(linkIn.channelPayload).toBeNull()
    expect(linkIn.channelMetadata).toBeNull()
    expect(linkOut.channelPayload).toEqual({ text: 'staff reply' })
  })
})
