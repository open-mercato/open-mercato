/** @jest-environment node */

import '@open-mercato/core/modules/messages/commands/messages'
import '@open-mercato/core/modules/messages/commands/conversation'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { Message, MessageRecipient } from '../../data/entities'
import { User } from '../../../auth/data/entities'
import { EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE } from '../composeSourceChannelType'
import { SYSTEM_SENDER_USER_ID } from '../constants'
import { resolveMessageReadAccess } from '../routeHelpers'
import {
  hasStaticTechnicalSender,
  isNonHumanSenderUser,
  isTechnicalSenderMessage,
  resolveTechnicalSenderMessageIds,
} from '../technicalSender'

jest.mock('../../events', () => ({
  emitMessagesEvent: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: jest.fn(),
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const ATTACKER_ID = '33333333-3333-4333-8333-333333333333'
const OWNER_ID = '44444444-4444-4444-8444-444444444444'
const SERVICE_BOT_ID = '55555555-5555-4555-8555-555555555555'
const COLLEAGUE_ID = '66666666-6666-4666-8666-666666666666'
const MSG_ID = '77777777-7777-4777-8777-777777777777'

describe('technicalSender helpers (#13873)', () => {
  const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }

  it('classifies sentinel sender and cc:-keyed external messages statically', () => {
    expect(hasStaticTechnicalSender({
      senderUserId: SYSTEM_SENDER_USER_ID,
      sourceEntityType: null,
      idempotencyKey: null,
    })).toBe(true)

    expect(hasStaticTechnicalSender({
      senderUserId: ATTACKER_ID,
      sourceEntityType: EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE,
      idempotencyKey: 'cc:chan-1:ext-msg-1',
    })).toBe(true)

    expect(hasStaticTechnicalSender({
      senderUserId: OWNER_ID,
      sourceEntityType: EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE,
      idempotencyKey: null,
    })).toBe(false)

    expect(hasStaticTechnicalSender({
      senderUserId: OWNER_ID,
      sourceEntityType: null,
      idempotencyKey: null,
    })).toBe(false)
  })

  it('uses DI inbound-link lookup for legacy external messages without idempotencyKey', async () => {
    const isInbound = jest.fn(async () => new Set([MSG_ID]))
    const container = {
      resolve: (name: string) => (name === 'communicationChannelsIsInboundMessage' ? isInbound : undefined),
    }

    const legacyInbound = {
      id: MSG_ID,
      senderUserId: ATTACKER_ID,
      sourceEntityType: EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE,
      idempotencyKey: null,
    }
    expect(await isTechnicalSenderMessage(container, {} as never, scope, legacyInbound)).toBe(true)
    expect(isInbound).toHaveBeenCalledWith(expect.anything(), scope, [MSG_ID])
  })

  it('does not classify an operator outbound reply on a channel thread as technical sender', async () => {
    const isInbound = jest.fn(async () => new Set<string>())
    const container = {
      resolve: (name: string) => (name === 'communicationChannelsIsInboundMessage' ? isInbound : undefined),
    }

    const operatorReply = {
      id: MSG_ID,
      senderUserId: OWNER_ID,
      sourceEntityType: EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE,
      idempotencyKey: null,
    }
    expect(await isTechnicalSenderMessage(container, {} as never, scope, operatorReply)).toBe(false)
  })

  it('fails closed when the DI inbound lookup throws', async () => {
    const container = {
      resolve: (name: string) => (
        name === 'communicationChannelsIsInboundMessage'
          ? jest.fn(async () => { throw new Error('db error') })
          : undefined
      ),
    }

    const ids = await resolveTechnicalSenderMessageIds(container, {} as never, scope, [{
      id: MSG_ID,
      senderUserId: ATTACKER_ID,
      sourceEntityType: EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE,
      idempotencyKey: null,
    }])
    expect(ids.has(MSG_ID)).toBe(true)
  })

  it('fails closed when resolving communicationChannelsIsInboundMessage throws a broken-peer DI error', async () => {
    const container = {
      resolve: (name: string) => {
        if (name === 'communicationChannelsIsInboundMessage') {
          throw new Error('broken factory dependency')
        }
        return undefined
      },
    }

    const ids = await resolveTechnicalSenderMessageIds(container, {} as never, scope, [{
      id: MSG_ID,
      senderUserId: ATTACKER_ID,
      sourceEntityType: EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE,
      idempotencyKey: null,
    }])
    expect(ids.has(MSG_ID)).toBe(true)
  })

  it('identifies non-human service and agent users via isNonHumanSenderUser', async () => {
    const makeEm = (kind: string | null) => ({
      findOne: jest.fn(async () => (kind ? { id: SERVICE_BOT_ID, kind } : null)),
    })

    expect(await isNonHumanSenderUser(makeEm(null) as never, TENANT_ID, SYSTEM_SENDER_USER_ID)).toBe(true)
    expect(await isNonHumanSenderUser(makeEm('service') as never, TENANT_ID, SERVICE_BOT_ID)).toBe(true)
    expect(await isNonHumanSenderUser(makeEm('agent') as never, TENANT_ID, SERVICE_BOT_ID)).toBe(true)
    expect(await isNonHumanSenderUser(makeEm('human') as never, TENANT_ID, OWNER_ID)).toBe(false)
  })
})

describe('messages access, delete, conversation-delete, and reply isolation for technical senders (#13873)', () => {
  const replyHandler = commandRegistry.get('messages.messages.reply') as CommandHandler<any, any>
  const deleteHandler = commandRegistry.get('messages.messages.delete_for_actor') as CommandHandler<any, any>
  const deleteConversationHandler = commandRegistry.get('messages.conversation.delete_for_actor') as CommandHandler<any, any>

  function makeInboundMessage(overrides: Partial<Message> = {}): Message {
    return {
      id: MSG_ID,
      threadId: MSG_ID,
      parentMessageId: null,
      type: 'channel.gmail',
      visibility: 'public',
      sourceEntityType: EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE,
      sourceEntityId: '88888888-8888-4888-8888-888888888888',
      idempotencyKey: 'cc:chan-1:ext-1',
      externalEmail: 'customer@example.com',
      externalName: 'Customer',
      senderUserId: ATTACKER_ID,
      subject: 'Private colleague email',
      body: 'Confidential content',
      bodyFormat: 'text',
      priority: 'normal',
      status: 'sent',
      isDraft: false,
      sentAt: new Date('2026-06-01T10:00:00.000Z'),
      createdAt: new Date('2026-06-01T10:00:00.000Z'),
      updatedAt: new Date('2026-06-01T10:00:00.000Z'),
      deletedAt: null,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      ...overrides,
    } as Message
  }

  function makeRuntimeContext(options: {
    message: Message
    recipients?: Array<{ id?: string; messageId: string; recipientUserId: string; status?: string; deletedAt?: Date | null }>
    users?: Array<{ id: string; kind: string }>
    inboundIds?: Set<string>
  }) {
    const createdRecipients: Array<Record<string, unknown>> = []
    const createdMessages: Array<Record<string, unknown>> = []
    const recipients = options.recipients ?? []
    const users = options.users ?? []

    const em: any = {
      fork: () => em,
      transactional: async <T>(cb: (trx: any) => Promise<T>) => cb(em),
      findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === Message) {
          if (where.id === options.message.id && options.message.deletedAt == null) return options.message
          return null
        }
        if (entity === MessageRecipient) {
          return recipients.find((r) =>
            r.messageId === where.messageId
            && r.recipientUserId === where.recipientUserId
            && (where.deletedAt === null ? r.deletedAt == null : true),
          ) ?? null
        }
        if (entity === User) {
          return users.find((u) => u.id === where.id) ?? null
        }
        return null
      }),
      find: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === Message) {
          if (where.threadId === (options.message.threadId ?? options.message.id)) return [options.message]
          return []
        }
        if (entity === MessageRecipient) {
          return recipients.filter((r) => {
            if (where.messageId && typeof where.messageId === 'string' && r.messageId !== where.messageId) return false
            if (where.messageId && typeof where.messageId === 'object' && '$in' in where.messageId) {
              const ids = (where.messageId as { $in: string[] }).$in
              if (!ids.includes(r.messageId)) return false
            }
            if (where.recipientUserId && r.recipientUserId !== where.recipientUserId) return false
            if (where.deletedAt === null && r.deletedAt != null) return false
            return true
          })
        }
        if (entity === User) {
          const ids = (where.id as { $in?: string[] } | undefined)?.$in
          return users.filter((u) => (!ids || ids.includes(u.id)))
        }
        return []
      }),
      create: jest.fn((entity: unknown, data: Record<string, unknown>) => {
        const row = { id: '99999999-9999-4999-8999-999999999999', ...data }
        if (entity === Message) createdMessages.push(row)
        if (entity === MessageRecipient) createdRecipients.push(row)
        return row
      }),
      persist: jest.fn(() => em),
      flush: jest.fn(async () => undefined),
      nativeUpdate: jest.fn(async (entity: unknown, where: Record<string, unknown>, data: Record<string, unknown>) => {
        if (entity === MessageRecipient) {
          let updated = 0
          for (const recipient of recipients) {
            if (where.id && recipient.id !== where.id) continue
            if (where.messageId && recipient.messageId !== where.messageId) continue
            if (where.recipientUserId && recipient.recipientUserId !== where.recipientUserId) continue
            if (where.deletedAt === null && recipient.deletedAt != null) continue
            if (where.status && recipient.status !== where.status) continue
            if ('status' in data && typeof data.status === 'string') recipient.status = data.status
            if ('deletedAt' in data) recipient.deletedAt = (data.deletedAt as Date | null) ?? null
            updated += 1
          }
          return updated
        }
        return 0
      }),
    }

    const container = {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'rbacService') return { userHasAllFeatures: jest.fn(async () => false) }
        if (name === 'communicationChannelsIsInboundMessage' && options.inboundIds) {
          return jest.fn(async () => options.inboundIds)
        }
        return undefined
      },
    }

    const ctx = {
      container,
      auth: { sub: ATTACKER_ID, tenantId: TENANT_ID, orgId: ORG_ID },
    } as unknown as CommandRuntimeContext

    return { em, container, ctx, createdMessages, createdRecipients }
  }

  it('denies read access to the technical sender of an inbound channel message', async () => {
    const message = makeInboundMessage({ senderUserId: ATTACKER_ID })
    const { container } = makeRuntimeContext({
      message,
      recipients: [{ id: 'rec-1', messageId: MSG_ID, recipientUserId: OWNER_ID, status: 'unread', deletedAt: null }],
    })

    const access = await resolveMessageReadAccess(
      { container },
      { tenantId: TENANT_ID, organizationId: ORG_ID, userId: ATTACKER_ID },
      message,
    )

    expect(access.isSender).toBe(false)
    expect(access.canRead).toBe(false)
  })

  it('denies read access for a legacy inbound message without idempotencyKey via inbound link lookup', async () => {
    const message = makeInboundMessage({ senderUserId: ATTACKER_ID, idempotencyKey: null })
    const { container } = makeRuntimeContext({
      message,
      inboundIds: new Set([MSG_ID]),
    })

    const access = await resolveMessageReadAccess(
      { container },
      { tenantId: TENANT_ID, organizationId: ORG_ID, userId: ATTACKER_ID },
      message,
    )

    expect(access.isSender).toBe(false)
    expect(access.canRead).toBe(false)
  })

  it('preserves read access for an operator own outbound reply on a channel thread', async () => {
    const operatorReply = makeInboundMessage({
      senderUserId: OWNER_ID,
      idempotencyKey: null,
    })
    const { container } = makeRuntimeContext({
      message: operatorReply,
      inboundIds: new Set(),
    })

    const access = await resolveMessageReadAccess(
      { container },
      { tenantId: TENANT_ID, organizationId: ORG_ID, userId: OWNER_ID },
      operatorReply,
    )

    expect(access.isSender).toBe(true)
    expect(access.canRead).toBe(true)
  })

  it('denies global delete on an inbound channel message for the technical sender', async () => {
    const message = makeInboundMessage({ senderUserId: ATTACKER_ID })
    const { ctx } = makeRuntimeContext({
      message,
      recipients: [{ id: 'rec-1', messageId: MSG_ID, recipientUserId: OWNER_ID, status: 'unread', deletedAt: null }],
    })

    await expect(deleteHandler.execute({
      messageId: MSG_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      userId: ATTACKER_ID,
    }, ctx)).rejects.toThrow('Access denied')
    expect(message.deletedAt).toBeNull()
  })

  it('denies conversation delete on an inbound channel message for the technical sender', async () => {
    const message = makeInboundMessage({ senderUserId: ATTACKER_ID })
    const { ctx } = makeRuntimeContext({
      message,
      recipients: [{ id: 'rec-1', messageId: MSG_ID, recipientUserId: OWNER_ID, status: 'unread', deletedAt: null }],
    })

    await expect(deleteConversationHandler.execute({
      anchorMessageId: MSG_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      userId: ATTACKER_ID,
    }, ctx)).rejects.toThrow('Access denied')
    expect(message.deletedAt).toBeNull()
  })

  it('refuses a former assignee second DELETE after recipient delete even when legacy senderUserId matches (#13992)', async () => {
    const message = makeInboundMessage({ senderUserId: ATTACKER_ID, idempotencyKey: null })
    const recipient = {
      id: 'rec-former',
      messageId: MSG_ID,
      recipientUserId: ATTACKER_ID,
      status: 'unread',
      deletedAt: null as Date | null,
    }
    const { ctx } = makeRuntimeContext({
      message,
      recipients: [recipient],
      inboundIds: new Set([MSG_ID]),
    })

    const firstDelete = await deleteHandler.execute({
      messageId: MSG_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      userId: ATTACKER_ID,
    }, ctx)
    expect(firstDelete.ok).toBe(true)
    expect(firstDelete.executed.recipientId).toBe('rec-former')
    expect(recipient.deletedAt).not.toBeNull()
    expect(message.deletedAt).toBeNull()

    await expect(deleteHandler.execute({
      messageId: MSG_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      userId: ATTACKER_ID,
    }, ctx)).rejects.toThrow('Access denied')
    expect(message.deletedAt).toBeNull()
  })

  it('refuses former assignee conversation delete from globally deleting inbound channel mail (#13992)', async () => {
    const message = makeInboundMessage({ senderUserId: ATTACKER_ID, idempotencyKey: null })
    const recipient = {
      id: 'rec-former-conv',
      messageId: MSG_ID,
      recipientUserId: ATTACKER_ID,
      status: 'unread',
      deletedAt: null as Date | null,
    }
    const { ctx } = makeRuntimeContext({
      message,
      recipients: [recipient],
      inboundIds: new Set([MSG_ID]),
    })

    const firstDelete = await deleteConversationHandler.execute({
      anchorMessageId: MSG_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      userId: ATTACKER_ID,
    }, ctx)
    expect(firstDelete).toEqual({ ok: true, affectedCount: 1 })
    expect(recipient.deletedAt).not.toBeNull()
    expect(message.deletedAt).toBeNull()

    await expect(deleteConversationHandler.execute({
      anchorMessageId: MSG_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      userId: ATTACKER_ID,
    }, ctx)).rejects.toThrow('Access denied')
    expect(message.deletedAt).toBeNull()
  })

  it('never adds the technical sender as a reply recipient (single reply or replyAll) and succeeds with 0 internal recipients', async () => {
    const message = makeInboundMessage({ senderUserId: ATTACKER_ID })
    const { ctx, createdRecipients } = makeRuntimeContext({
      message,
      recipients: [{ id: 'rec-1', messageId: MSG_ID, recipientUserId: OWNER_ID, status: 'read', deletedAt: null }],
    })

    const result = await replyHandler.execute({
      messageId: MSG_ID,
      body: 'Confidential answer to customer',
      bodyFormat: 'text',
      replyAll: true,
      sendViaEmail: false,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      userId: OWNER_ID,
    }, ctx)

    expect(result.recipientUserIds).toEqual([])
    expect(createdRecipients).toHaveLength(0)
  })

  it('allows replying to an inbound channel message sent by a per-tenant service user without adding the service user as recipient', async () => {
    const message = makeInboundMessage({ senderUserId: SERVICE_BOT_ID, idempotencyKey: null })
    const { ctx, createdRecipients } = makeRuntimeContext({
      message,
      recipients: [{ id: 'rec-1', messageId: MSG_ID, recipientUserId: OWNER_ID, status: 'read', deletedAt: null }],
      users: [{ id: SERVICE_BOT_ID, kind: 'service' }],
      inboundIds: new Set(),
    })

    const result = await replyHandler.execute({
      messageId: MSG_ID,
      body: 'Thanks for reaching out',
      bodyFormat: 'text',
      replyAll: false,
      sendViaEmail: false,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      userId: OWNER_ID,
    }, ctx)

    expect(result.recipientUserIds).toEqual([])
    expect(createdRecipients).toHaveLength(0)
  })

  it('keeps normal staff-to-staff reply recipient attribution intact', async () => {
    const staffMessage = makeInboundMessage({
      type: 'default',
      visibility: 'internal',
      sourceEntityType: null,
      sourceEntityId: null,
      idempotencyKey: null,
      externalEmail: null,
      externalName: null,
      senderUserId: COLLEAGUE_ID,
    })
    const { ctx } = makeRuntimeContext({
      message: staffMessage,
      recipients: [{ id: 'rec-1', messageId: MSG_ID, recipientUserId: OWNER_ID, status: 'read', deletedAt: null }],
      users: [{ id: COLLEAGUE_ID, kind: 'human' }],
    })

    const result = await replyHandler.execute({
      messageId: MSG_ID,
      body: 'Got it, thanks!',
      bodyFormat: 'text',
      replyAll: false,
      sendViaEmail: false,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      userId: OWNER_ID,
    }, ctx)

    expect(result.recipientUserIds).toEqual([COLLEAGUE_ID])
  })
})
