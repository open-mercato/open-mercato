import { hashForLookup, legacyHashForLookup, lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import { validatePrivacyDeclaration } from '@open-mercato/shared/modules/privacy'
import {
  CommunicationChannel,
  ExternalConversation,
  ExternalMessage,
  MessageChannelLink,
  MessageReaction,
} from '../data/entities'
import { createCommunicationChannelsPrivacyHandler, findExternalMessagesByLookup } from '../lib/privacy'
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
      senderIdentifierHash: 'v2:seeded-hash',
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
    expect(extMsg.senderIdentifierHash).toBeNull()
    expect(extMsg.senderDisplayName).toBeNull()
    expect(linkIn.channelPayload).toBeNull()
    expect(linkIn.channelMetadata).toBeNull()
    expect(linkOut.channelPayload).toEqual({ text: 'staff reply' })
  })

  it('matches external_messages via lookupHashCandidates (current, old pepper, legacy) with decrypted verification and paged null-hash fallback', async () => {
    const prevPepper = process.env.LOOKUP_HASH_PEPPER
    const prevOldPepper = process.env.LOOKUP_HASH_OLD_PEPPER
    const prevKey = process.env.TENANT_DATA_ENCRYPTION_KEY
    const prevFallback = process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
    try {
      delete process.env.TENANT_DATA_ENCRYPTION_KEY
      delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
      process.env.LOOKUP_HASH_PEPPER = 'old-pepper-v1'
      const oldPepperHash = hashForLookup('jan@example.com')
      process.env.LOOKUP_HASH_PEPPER = 'current-pepper-v2'
      process.env.LOOKUP_HASH_OLD_PEPPER = 'old-pepper-v1'
      const currentPepperHash = hashForLookup('jan@example.com')
      const legacyHash = legacyHashForLookup('jan@example.com')

      const expectedCandidates = lookupHashCandidates('jan@example.com')
      expect(expectedCandidates).toEqual([currentPepperHash, oldPepperHash, legacyHash])

      const msgCurrent = Object.assign(new ExternalMessage(), {
        id: '00000000-0000-4000-8000-000000000001',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        senderIdentifier: ' Jan@Example.com ',
        senderIdentifierHash: currentPepperHash,
      })
      const msgOldPepper = Object.assign(new ExternalMessage(), {
        id: '00000000-0000-4000-8000-000000000002',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        senderIdentifier: 'jan@example.com',
        senderIdentifierHash: oldPepperHash,
      })
      const msgLegacy = Object.assign(new ExternalMessage(), {
        id: '00000000-0000-4000-8000-000000000003',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        senderIdentifier: 'JAN@EXAMPLE.COM',
        senderIdentifierHash: legacyHash,
      })
      // Simulated hash collision: hash matches candidate, decrypted sender does NOT match
      const msgCollision = Object.assign(new ExternalMessage(), {
        id: '00000000-0000-4000-8000-000000000004',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        senderIdentifier: 'other@example.com',
        senderIdentifierHash: currentPepperHash,
      })

      // 501 null-hash rows across two pages so fallback exercises keyset pagination
      const nullHashRows: ExternalMessage[] = Array.from({ length: 501 }, (_, idx) =>
        Object.assign(new ExternalMessage(), {
          id: `10000000-0000-4000-8000-${String(idx).padStart(12, '0')}`,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          senderIdentifier: idx === 500 ? 'jan@example.com' : `unrelated-${idx}@example.com`,
          senderIdentifierHash: null,
        }),
      )

      const indexedRows = [msgCurrent, msgOldPepper, msgLegacy, msgCollision]
      const em = {
        find: jest.fn(async (_entity: unknown, where: Record<string, unknown>, opts?: { limit?: number }) => {
          const afterId = (where.id as { $gt?: string } | undefined)?.$gt
          const limit = opts?.limit ?? 500
          const hashFilter = where.senderIdentifierHash
          if (hashFilter && typeof hashFilter === 'object' && '$in' in hashFilter) {
            const set = new Set((hashFilter as { $in: string[] }).$in)
            return indexedRows
              .filter((row) => row.senderIdentifierHash != null && set.has(row.senderIdentifierHash))
              .filter((row) => !afterId || row.id > afterId)
              .slice(0, limit)
          }
          if (hashFilter === null) {
            return nullHashRows
              .filter((row) => !afterId || row.id > afterId)
              .slice(0, limit)
          }
          return []
        }),
      }

      const { messages, stats } = await findExternalMessagesByLookup(
        em as never,
        { tenantId: TENANT_ID, organizationId: ORG_ID },
        { emails: ['jan@example.com'], phones: [] },
      )

      expect(messages.map((message) => message.id)).toEqual([
        msgCurrent.id,
        msgOldPepper.id,
        msgLegacy.id,
        nullHashRows[500].id,
      ])
      expect(stats).toEqual({
        hashScanned: 4,
        hashMatched: 3,
        fallbackScanned: 501,
        fallbackMatched: 1,
        incomplete: false,
      })
      // 1 indexed query + 2 fallback pages (500 + 1)
      expect(em.find).toHaveBeenCalledTimes(3)
    } finally {
      if (prevPepper === undefined) delete process.env.LOOKUP_HASH_PEPPER
      else process.env.LOOKUP_HASH_PEPPER = prevPepper
      if (prevOldPepper === undefined) delete process.env.LOOKUP_HASH_OLD_PEPPER
      else process.env.LOOKUP_HASH_OLD_PEPPER = prevOldPepper
      if (prevKey === undefined) delete process.env.TENANT_DATA_ENCRYPTION_KEY
      else process.env.TENANT_DATA_ENCRYPTION_KEY = prevKey
      if (prevFallback === undefined) delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
      else process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = prevFallback
    }
  })

  it('scans hashed rows during phone lookups so formatted phone variants are never missed', async () => {
    const formattedPhoneMsg = Object.assign(new ExternalMessage(), {
      id: '20000000-0000-4000-8000-000000000001',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      senderIdentifier: '+48 123-456-789',
      senderIdentifierHash: 'v2:different-format-hash',
    })
    const em = {
      find: jest.fn(async (_entity: unknown, where: Record<string, unknown>) => {
        if (where.senderIdentifierHash && typeof where.senderIdentifierHash === 'object') {
          return []
        }
        // Fallback for phone lookups must NOT filter `senderIdentifierHash: null`
        expect(where).not.toHaveProperty('senderIdentifierHash')
        return [formattedPhoneMsg]
      }),
    }

    const { messages, stats } = await findExternalMessagesByLookup(
      em as never,
      { tenantId: TENANT_ID, organizationId: ORG_ID },
      { emails: [], phones: ['+48123456789'] },
    )

    expect(messages.map((message) => message.id)).toEqual([formattedPhoneMsg.id])
    expect(stats).toEqual({
      hashScanned: 0,
      hashMatched: 0,
      fallbackScanned: 1,
      fallbackMatched: 1,
      incomplete: false,
    })
  })
})
