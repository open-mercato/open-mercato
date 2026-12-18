import { validatePrivacyDeclaration } from '@open-mercato/shared/modules/privacy'
import { lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import {
  Message,
  MessageAccessToken,
  MessageConfirmation,
  MessageObject,
  MessageRecipient,
  MessageChannelInboxState,
} from '../data/entities'
import { createMessagesPrivacyHandler, createMessagesPrivacyService } from '../lib/privacy'
import privacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const PERSON_ID = '44444444-4444-4444-8444-444444444444'
const MSG_SENT_ID = '55555555-5555-4555-8555-555555555551'
const MSG_INBOUND_ID = '55555555-5555-4555-8555-555555555552'
const MSG_OUTBOUND_ID = '55555555-5555-4555-8555-555555555553'
const SOURCE_ID = '66666666-6666-4666-8666-666666666666'

describe('messages privacy', () => {
  it('refuses to erase after an unreadable email scan', async () => {
    const encryptedEmail = 'AAAAAAAAAAAAAAAA:AAAA:AAAAAAAAAAAAAAAAAAAAAA==:v1'
    const em = {
      find: jest.fn(async (_entity: unknown, where: Record<string, unknown>) => {
        if (where.externalEmailHash === null) {
          return [{ id: 'opaque-row', externalEmail: encryptedEmail }]
        }
        return []
      }),
      nativeDelete: jest.fn(),
      flush: jest.fn(),
    }
    const handler = createMessagesPrivacyHandler(em as never)
    const request = { scope: { tenantId: TENANT_ID, organizationId: ORG_ID }, lookup: { emails: ['jan@example.com'] } }
    await expect(handler.eraseSubject!(request, { dryRun: true, mode: 'hard_delete' }))
      .rejects.toThrow('privacy scan did not complete')
    expect(em.nativeDelete).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('validates privacy declaration', () => {
    const validated = validatePrivacyDeclaration('messages', privacy)
    expect(validated.dataClasses[0]?.id).toBe('messages.messages')
    expect(validated.dataClasses[0]?.identifierKinds).toEqual([
      'user_id',
      'person_id',
      'portal_user_id',
      'email',
    ])
  })

  it('erases staff recipient rows, tokens, confirmations while preserving sent messages', async () => {
    const sentMsg = Object.assign(new Message(), {
      id: MSG_SENT_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      senderUserId: USER_ID,
      subject: 'Internal update',
      body: 'Hello team',
    })
    const state = Object.assign(new MessageChannelInboxState(), {
      id: '77777777-7777-4777-8777-777777777774',
      tenantId: TENANT_ID, organizationId: ORG_ID, recipientUserId: USER_ID, messageId: MSG_SENT_ID,
    })
    const recipient = Object.assign(new MessageRecipient(), {
      id: '77777777-7777-4777-8777-777777777771',
      messageId: MSG_SENT_ID,
      recipientUserId: USER_ID,
    })
    const token = Object.assign(new MessageAccessToken(), {
      id: '77777777-7777-4777-8777-777777777772',
      messageId: MSG_SENT_ID,
      recipientUserId: USER_ID,
      token: 'secret-token',
      expiresAt: new Date(),
    })
    const confirmation = Object.assign(new MessageConfirmation(), {
      id: '77777777-7777-4777-8777-777777777773',
      messageId: MSG_SENT_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      confirmedByUserId: USER_ID,
    })

    const em = {
      find: jest.fn(async (entity: unknown) => {
        if (entity === Message) return [sentMsg]
        if (entity === MessageRecipient) return [recipient]
        if (entity === MessageChannelInboxState) return [state]
        if (entity === MessageAccessToken) return [token]
        if (entity === MessageConfirmation) return [confirmation]
        if (entity === MessageObject) return []
        return []
      }),
      nativeDelete: jest.fn(async () => 1),
      flush: jest.fn(async () => undefined),
    }

    const handler = createMessagesPrivacyHandler(em as never)
    const result = await handler.eraseSubject!(
      {
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        subject: { kind: 'auth:user', id: USER_ID },
        lookup: {},
      },
      { dryRun: false, mode: 'anonymize' },
    )

    expect(result.deleted).toBe(4)
    expect(sentMsg.subject).toBe('Internal update')
    expect(sentMsg.senderUserId).toBe(USER_ID)
    expect(em.nativeDelete).toHaveBeenCalledTimes(4)
    expect(em.nativeDelete).toHaveBeenCalledWith(MessageChannelInboxState, {
      tenantId: TENANT_ID, $or: [{ organizationId: ORG_ID }, { organizationId: null }],
      recipientUserId: USER_ID, id: { $in: [state.id] },
    })
  })

  it('accounts for sent-only records in preview and apply', async () => {
    const sent = Object.assign(new Message(), {
      id: MSG_SENT_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      senderUserId: USER_ID,
      body: 'Shared conversation',
    })
    const em = {
      find: jest.fn(async (entity: unknown) => entity === Message ? [sent] : []),
      nativeDelete: jest.fn(),
      flush: jest.fn(),
    }
    const handler = createMessagesPrivacyHandler(em as never)
    const subject = { kind: 'auth:user', id: USER_ID }
    const request = { scope: { tenantId: TENANT_ID, organizationId: ORG_ID }, subject, lookup: {} }

    const preview = await handler.eraseSubject!(request, { dryRun: true, mode: 'hard_delete' })
    expect(preview.blockers).toEqual([expect.objectContaining({ table: 'messages', count: 1, requiresRootRef: subject })])
    const result = await handler.eraseSubject!(request, { dryRun: false, mode: 'hard_delete', fallbackToAnonymize: true })
    expect(result.blockers).toEqual([])
    expect(result.retained).toEqual([expect.objectContaining({ table: 'messages', count: 1, requiresRootRef: subject })])
    expect(result.tableBreakdown).toContainEqual({ table: 'messages', action: 'retain', count: 1, reason: 'other_party' })
    expect(sent.senderUserId).toBe(USER_ID)
    expect(sent.body).toBe('Shared conversation')
    expect(em.nativeDelete).not.toHaveBeenCalled()
  })

  it('clears external party fields, inbound subject/body, and message_objects snapshots', async () => {
    const email = 'jan@example.com'
    const [hash] = lookupHashCandidates(email)
    const inbound = Object.assign(new Message(), {
      id: MSG_INBOUND_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      senderUserId: USER_ID,
      subject: 'My personal question',
      body: 'Private text from Jan',
      sendViaEmail: false,
      externalEmail: email,
      externalEmailHash: hash,
      externalName: 'Jan Kowalski',
      externalEmailError: 'bounce',
    })
    const outbound = Object.assign(new Message(), {
      id: MSG_OUTBOUND_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      senderUserId: USER_ID,
      subject: 'Staff reply',
      body: 'Thanks for reaching out',
      sendViaEmail: true,
      externalEmailSentAt: new Date(),
      externalEmail: email,
      externalEmailHash: hash,
      externalName: 'Jan Kowalski',
    })
    const obj = Object.assign(new MessageObject(), {
      id: '77777777-7777-4777-8777-777777777774',
      messageId: MSG_INBOUND_ID,
      entityModule: 'customers',
      entityType: 'person',
      entityId: PERSON_ID,
      entitySnapshot: { name: 'Jan Kowalski' },
    })

    const em = {
      find: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === Message) {
          if (where.externalEmailHash === null) return []
          return [inbound, outbound]
        }
        if (entity === MessageObject) return [obj]
        return []
      }),
      nativeDelete: jest.fn(async () => 0),
      flush: jest.fn(async () => undefined),
    }

    const handler = createMessagesPrivacyHandler(em as never)
    const result = await handler.eraseSubject!(
      {
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        subject: { kind: 'customers:person', id: PERSON_ID },
        lookup: { emails: [email] },
      },
      { dryRun: false, mode: 'anonymize' },
    )

    expect(result.anonymized).toBe(3)
    expect(inbound.externalEmail).toBeNull()
    expect(inbound.externalName).toBeNull()
    expect(inbound.externalEmailHash).toBeNull()
    expect(inbound.externalEmailError).toBeNull()
    expect(inbound.subject).toBe('')
    expect(inbound.body).toBe('')
    expect(outbound.externalEmail).toBeNull()
    expect(outbound.subject).toBe('Staff reply')
    expect(outbound.body).toBe('Thanks for reaching out')
    expect(obj.entitySnapshot).toBeNull()
  })

  it('clearBySource scrubs messages linked to an external source entity', async () => {
    const msg = Object.assign(new Message(), {
      id: MSG_INBOUND_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      sourceEntityType: 'inbox_ops:inbox_email',
      sourceEntityId: SOURCE_ID,
      subject: 'Order issue',
      body: 'Body text',
      externalEmail: 'jan@example.com',
      externalName: 'Jan',
    })
    const em = {
      find: jest.fn(async (entity: unknown) => (entity === Message ? [msg] : [])),
      flush: jest.fn(async () => undefined),
    }

    const service = createMessagesPrivacyService(em as never)
    const touched = await service.clearBySource(
      { tenantId: TENANT_ID, organizationId: ORG_ID },
      'inbox_ops:inbox_email',
      [SOURCE_ID],
    )

    expect(touched).toEqual([
      { entityType: 'messages:message', recordId: MSG_INBOUND_ID, organizationId: ORG_ID },
    ])
    expect(msg.subject).toBe('')
    expect(msg.body).toBe('')
    expect(msg.externalEmail).toBeNull()
    expect(em.flush).toHaveBeenCalledTimes(1)
  })
})
