import { commandRegistry } from '@open-mercato/shared/lib/commands'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { Message, MessageAccessToken, MessageRecipient } from '@open-mercato/core/modules/messages/data/entities'
import { DELETE as deleteMessageRoute, GET as getMessageRoute } from '@open-mercato/core/modules/messages/api/[id]/route'
import { DELETE as markUnreadRoute, PUT as markReadRoute } from '@open-mercato/core/modules/messages/api/[id]/read/route'
import { DELETE as unarchiveRoute, PUT as archiveRoute } from '@open-mercato/core/modules/messages/api/[id]/archive/route'
import '@open-mercato/core/modules/messages/commands/actions'
import '@open-mercato/core/modules/messages/commands/confirmations'
import '@open-mercato/core/modules/messages/commands/conversation'
import '@open-mercato/core/modules/messages/commands/messages'
import '@open-mercato/core/modules/messages/commands/recipients'
import '@open-mercato/core/modules/messages/commands/tokens'

const resolveMessageContextMock = jest.fn()
const emitMessagesEventMock = jest.fn()
const consumeMessageAccessTokenMock = jest.fn()

jest.mock('@open-mercato/core/modules/messages/lib/routeHelpers', () => ({
  ...jest.requireActual('@open-mercato/core/modules/messages/lib/routeHelpers'),
  resolveMessageContext: (...args: unknown[]) => resolveMessageContextMock(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(async () => []),
}))

jest.mock('@open-mercato/core/modules/messages/events', () => ({
  emitMessagesEvent: (...args: unknown[]) => emitMessagesEventMock(...args),
}))

jest.mock('@open-mercato/core/modules/messages/lib/tokenConsumption', () => ({
  MAX_TOKEN_USE_COUNT: 5,
  consumeMessageAccessToken: (...args: unknown[]) => consumeMessageAccessTokenMock(...args),
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const AUTHOR_ID = '33333333-3333-4333-8333-333333333333'
const RECIPIENT_ID = '44444444-4444-4444-8444-444444444444'
const MESSAGE_ID = '55555555-5555-4555-8555-555555555555'

function makeDraftMessage(overrides: Record<string, unknown> = {}) {
  return {
    id: MESSAGE_ID,
    type: 'default',
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    senderUserId: AUTHOR_ID,
    subject: 'Secret draft subject',
    body: 'Secret draft body',
    bodyFormat: 'text',
    priority: 'normal',
    status: 'draft',
    isDraft: true,
    visibility: 'internal',
    threadId: null,
    parentMessageId: null,
    sourceEntityType: null,
    sourceEntityId: null,
    externalEmail: null,
    externalName: null,
    emailSendSeparately: false,
    sentAt: null,
    scheduledAt: null,
    senderChannelId: null,
    actionData: {
      actions: [{ id: 'approve', label: 'Approve', href: '/backend/orders/1' }],
    },
    actionTaken: null,
    actionTakenAt: null,
    actionTakenByUserId: null,
    deletedAt: null,
    updatedAt: new Date('2026-06-01T10:00:00.000Z'),
    ...overrides,
  }
}

function makeRecipientRow() {
  return {
    id: '66666666-6666-4666-8666-666666666666',
    messageId: MESSAGE_ID,
    recipientUserId: RECIPIENT_ID,
    recipientType: 'to',
    status: 'unread',
    readAt: null,
    archivedAt: null,
    deletedAt: null,
  }
}

describe('draft recipient visibility isolation (#13912)', () => {
  const findOneDecrypted = findOneWithDecryption as unknown as jest.Mock

  beforeEach(() => {
    jest.clearAllMocks()
    consumeMessageAccessTokenMock.mockResolvedValue({ ok: true })
  })

  function buildRouteEnv(actorUserId: string, draft: Record<string, unknown>, recipientRow: Record<string, unknown> | null) {
    const em = {
      fork: jest.fn(),
      findOne: jest.fn(async (entity: unknown, where?: Record<string, unknown>) => {
        if (entity === Message) {
          if (where?.isDraft === false && draft.isDraft === true) return null
          return draft
        }
        if (entity === MessageRecipient) return recipientRow
        return null
      }),
      find: jest.fn(async (entity: unknown) => {
        if (entity === MessageRecipient && recipientRow) return [recipientRow]
        return []
      }),
      flush: jest.fn(async () => undefined),
      nativeUpdate: jest.fn(async () => 1),
      persist: jest.fn().mockReturnThis(),
      clear: jest.fn(),
      transactional: jest.fn(async (fn: (trx: unknown) => Promise<unknown>) => fn(em)),
    }
    em.fork.mockReturnValue(em)

    const commandBus = { execute: jest.fn(async () => ({ result: { ok: true }, logEntry: null })) }
    const container = {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'commandBus') return commandBus
        return null
      },
    }

    findOneDecrypted.mockImplementation(async (_em: unknown, entity: unknown, where?: Record<string, unknown>) => {
      if (entity === Message) {
        if (where?.isDraft === false && draft.isDraft === true) return null
        return draft
      }
      if (entity === MessageRecipient) return recipientRow
      return null
    })

    resolveMessageContextMock.mockResolvedValue({
      ctx: { container, auth: { sub: actorUserId, tenantId: TENANT_ID, orgId: ORG_ID } },
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID, userId: actorUserId },
    })

    return { em, commandBus, container }
  }

  describe('HTTP routes', () => {
    it('denies GET /api/messages/[id] to a named recipient while draft is unsent, and allows after send', async () => {
      const draft = makeDraftMessage()
      const recipientRow = makeRecipientRow()
      buildRouteEnv(RECIPIENT_ID, draft, recipientRow)

      const denied = await getMessageRoute(new Request(`http://localhost/api/messages/${MESSAGE_ID}`), {
        params: { id: MESSAGE_ID },
      })
      expect(denied.status).toBe(403)

      const sent = makeDraftMessage({ isDraft: false, status: 'sent', sentAt: new Date('2026-06-01T10:05:00.000Z') })
      buildRouteEnv(RECIPIENT_ID, sent, recipientRow)
      const allowed = await getMessageRoute(new Request(`http://localhost/api/messages/${MESSAGE_ID}?skipMarkRead=1`), {
        params: { id: MESSAGE_ID },
      })
      expect(allowed.status).toBe(200)
      await expect(allowed.json()).resolves.toMatchObject({
        id: MESSAGE_ID,
        subject: 'Secret draft subject',
        body: 'Secret draft body',
      })
    })

    it('allows GET /api/messages/[id] for the draft author without auto-marking as read', async () => {
      const draft = makeDraftMessage()
      const { commandBus } = buildRouteEnv(AUTHOR_ID, draft, {
        ...makeRecipientRow(),
        recipientUserId: AUTHOR_ID,
      })

      const response = await getMessageRoute(new Request(`http://localhost/api/messages/${MESSAGE_ID}`), {
        params: { id: MESSAGE_ID },
      })
      expect(response.status).toBe(200)
      await expect(response.json()).resolves.toMatchObject({
        id: MESSAGE_ID,
        isDraft: true,
        canEditDraft: true,
        canArchive: false,
      })
      expect(commandBus.execute).not.toHaveBeenCalled()
    })

    it('denies DELETE /api/messages/[id] to a named recipient on an unsent draft', async () => {
      const { commandBus } = buildRouteEnv(RECIPIENT_ID, makeDraftMessage(), makeRecipientRow())

      const response = await deleteMessageRoute(new Request(`http://localhost/api/messages/${MESSAGE_ID}`, { method: 'DELETE' }), {
        params: { id: MESSAGE_ID },
      })
      expect(response.status).toBe(403)
      expect(commandBus.execute).not.toHaveBeenCalled()
    })

    it('denies PUT/DELETE /api/messages/[id]/read and /archive to a named recipient on an unsent draft', async () => {
      const { commandBus } = buildRouteEnv(RECIPIENT_ID, makeDraftMessage(), makeRecipientRow())

      const responses = await Promise.all([
        markReadRoute(new Request(`http://localhost/api/messages/${MESSAGE_ID}/read`, { method: 'PUT' }), { params: { id: MESSAGE_ID } }),
        markUnreadRoute(new Request(`http://localhost/api/messages/${MESSAGE_ID}/read`, { method: 'DELETE' }), { params: { id: MESSAGE_ID } }),
        archiveRoute(new Request(`http://localhost/api/messages/${MESSAGE_ID}/archive`, { method: 'PUT' }), { params: { id: MESSAGE_ID } }),
        unarchiveRoute(new Request(`http://localhost/api/messages/${MESSAGE_ID}/archive`, { method: 'DELETE' }), { params: { id: MESSAGE_ID } }),
      ])

      expect(responses.map((response) => response.status)).toEqual([403, 403, 403, 403])
      expect(commandBus.execute).not.toHaveBeenCalled()
    })

    it('preserves sender_archive_unsupported error when draft author calls PUT /archive', async () => {
      buildRouteEnv(AUTHOR_ID, makeDraftMessage(), { ...makeRecipientRow(), recipientUserId: AUTHOR_ID })

      const response = await archiveRoute(new Request(`http://localhost/api/messages/${MESSAGE_ID}/archive`, { method: 'PUT' }), {
        params: { id: MESSAGE_ID },
      })
      expect(response.status).toBe(403)
      await expect(response.json()).resolves.toMatchObject({ code: 'messages_sender_archive_unsupported' })
    })
  })

  describe('commands', () => {
    function makeCmdCtx(actorUserId: string, container: { resolve: (name: string) => unknown }) {
      return {
        container,
        auth: { sub: actorUserId, tenantId: TENANT_ID, orgId: ORG_ID },
        organizationScope: null,
        selectedOrganizationId: ORG_ID,
        organizationIds: [ORG_ID],
      } as never
    }

    it('blocks messages.confirmations.confirm for a named recipient on an unsent draft', async () => {
      const { container } = buildRouteEnv(RECIPIENT_ID, makeDraftMessage(), makeRecipientRow())
      const handler = commandRegistry.get('messages.confirmations.confirm')!
      await expect(
        handler.execute({ messageId: MESSAGE_ID, confirmed: true, tenantId: TENANT_ID, organizationId: ORG_ID }, makeCmdCtx(RECIPIENT_ID, container)),
      ).rejects.toThrow('Access denied')
    })

    it('blocks messages.recipients.mark_read and archive for a named recipient on an unsent draft', async () => {
      const { container } = buildRouteEnv(RECIPIENT_ID, makeDraftMessage(), makeRecipientRow())
      const input = { messageId: MESSAGE_ID, tenantId: TENANT_ID, organizationId: ORG_ID, userId: RECIPIENT_ID }
      await expect(commandRegistry.get('messages.recipients.mark_read')!.execute(input, makeCmdCtx(RECIPIENT_ID, container)))
        .rejects.toThrow('Access denied')
      await expect(commandRegistry.get('messages.recipients.archive')!.execute(input, makeCmdCtx(RECIPIENT_ID, container)))
        .rejects.toThrow('Access denied')
    })

    it('blocks messages.actions.execute for a named recipient on an unsent draft', async () => {
      const { container } = buildRouteEnv(RECIPIENT_ID, makeDraftMessage(), makeRecipientRow())
      await expect(
        commandRegistry.get('messages.actions.execute')!.execute(
          { messageId: MESSAGE_ID, actionId: 'approve', tenantId: TENANT_ID, organizationId: ORG_ID, userId: RECIPIENT_ID },
          makeCmdCtx(RECIPIENT_ID, container),
        ),
      ).rejects.toThrow('Access denied')
    })

    it('blocks conversation mutations anchored on an unsent draft for a named recipient', async () => {
      const { container } = buildRouteEnv(RECIPIENT_ID, makeDraftMessage(), makeRecipientRow())
      const input = { anchorMessageId: MESSAGE_ID, tenantId: TENANT_ID, organizationId: ORG_ID, userId: RECIPIENT_ID }
      for (const commandId of [
        'messages.conversation.mark_read_for_actor',
        'messages.conversation.archive_for_actor',
        'messages.conversation.delete_for_actor',
      ]) {
        await expect(commandRegistry.get(commandId)!.execute(input, makeCmdCtx(RECIPIENT_ID, container)))
          .rejects.toThrow('Access denied')
      }
    })

    it('blocks messages.messages.delete_for_actor for a named recipient on a draft and does not broadcast draft deletion to recipients', async () => {
      const recipientEnv = buildRouteEnv(RECIPIENT_ID, makeDraftMessage(), makeRecipientRow())
      await expect(
        commandRegistry.get('messages.messages.delete_for_actor')!.execute(
          { messageId: MESSAGE_ID, tenantId: TENANT_ID, organizationId: ORG_ID, userId: RECIPIENT_ID },
          makeCmdCtx(RECIPIENT_ID, recipientEnv.container),
        ),
      ).rejects.toThrow('Access denied')

      const authorDraft = makeDraftMessage()
      const authorEnv = buildRouteEnv(AUTHOR_ID, authorDraft, makeRecipientRow())
      await commandRegistry.get('messages.messages.delete_for_actor')!.execute(
        { messageId: MESSAGE_ID, tenantId: TENANT_ID, organizationId: ORG_ID, userId: AUTHOR_ID },
        makeCmdCtx(AUTHOR_ID, authorEnv.container),
      )
      expect(authorDraft.deletedAt).toBeInstanceOf(Date)
      expect(emitMessagesEventMock).toHaveBeenCalledWith(
        'messages.message.deleted',
        expect.objectContaining({
          messageId: MESSAGE_ID,
          target: 'global',
          recipientUserIds: [AUTHOR_ID],
        }),
        expect.anything(),
      )
    })

    it('blocks messages.tokens.consume when the target message is still a draft', async () => {
      const draft = makeDraftMessage()
      const { em, container } = buildRouteEnv(RECIPIENT_ID, draft, makeRecipientRow())
      em.findOne.mockImplementation(async (entity: unknown, where?: Record<string, unknown>) => {
        if (entity === MessageAccessToken) {
          return { id: 'tok-1', messageId: MESSAGE_ID, recipientUserId: RECIPIENT_ID }
        }
        if (entity === Message) {
          if (where?.isDraft === false && draft.isDraft === true) return null
          return draft
        }
        if (entity === MessageRecipient) return makeRecipientRow()
        return null
      })

      await expect(
        commandRegistry.get('messages.tokens.consume')!.execute({ token: 'secret-token' }, makeCmdCtx(RECIPIENT_ID, container)),
      ).rejects.toThrow('Message not found')
    })
  })
})
