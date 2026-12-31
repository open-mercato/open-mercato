import type { CommandHandler, CommandReplayAuthorizationArgs } from '@open-mercato/shared/lib/commands'
import { Message, MessageRecipient } from '@open-mercato/core/modules/messages/data/entities'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isTechnicalSenderMessage } from '@open-mercato/core/modules/messages/lib/technicalSender'

const mockRegisteredCommands = new Map<string, CommandHandler<unknown, unknown>>()
const mockRegisterCommand = jest.fn((command: CommandHandler<unknown, unknown>) => {
  mockRegisteredCommands.set(command.id, command)
})

jest.mock('@open-mercato/shared/lib/commands', () => ({
  registerCommand: (command: CommandHandler<unknown, unknown>) => mockRegisterCommand(command),
}))

jest.mock('@open-mercato/core/modules/messages/events', () => ({
  emitMessagesEvent: jest.fn(async () => {}),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/messages/lib/technicalSender', () => ({
  isTechnicalSenderMessage: jest.fn(async () => false),
  isNonHumanSenderUser: jest.fn(async () => false),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
    t: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '99999999-9999-4999-8999-999999999999'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const OWNER_ID = '33333333-3333-4333-8333-333333333333'
const RECIPIENT_ID = '44444444-4444-4444-8444-444444444444'
const ADMIN_ID = '55555555-5555-4555-8555-555555555555'
const MESSAGE_ID = '66666666-6666-4666-8666-666666666666'
const PARENT_MESSAGE_ID = '77777777-7777-4777-8777-777777777777'
const RECIPIENT_ROW_ID = '88888888-8888-4888-8888-888888888888'

function makeSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    message: {
      id: MESSAGE_ID,
      senderUserId: OWNER_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      isDraft: false,
      ...overrides,
    },
    recipients: [{ id: RECIPIENT_ROW_ID, messageId: MESSAGE_ID, recipientUserId: RECIPIENT_ID, recipientType: 'to' }],
    objects: [],
    attachmentIds: [],
  }
}

function makeCtx(options: {
  sub?: string | null
  tenantId?: string | null
  isApiKey?: boolean
  liveMessage?: Record<string, unknown> | null
  liveRecipient?: Record<string, unknown> | null
} = {}) {
  const em = {
    findOne: jest.fn(async (entity: unknown) => {
      if (entity === MessageRecipient) return options.liveRecipient ?? null
      if (entity === Message) return options.liveMessage ?? null
      return null
    }),
  }
  ;(findOneWithDecryption as jest.Mock).mockImplementation(async (_em: unknown, entity: unknown) => {
    if (entity === Message) return options.liveMessage ?? null
    return null
  })
  return {
    container: {
      resolve: jest.fn((name: string) => {
        if (name === 'em') return { fork: () => em }
        return null
      }),
    },
    auth: options.sub === null
      ? null
      : {
          sub: options.sub ?? OWNER_ID,
          tenantId: options.tenantId === undefined ? TENANT_ID : options.tenantId,
          orgId: ORG_ID,
          roles: ['admin'],
          ...(options.isApiKey ? { isApiKey: true } : {}),
        },
    organizationScope: null,
    selectedOrganizationId: ORG_ID,
    organizationIds: [ORG_ID],
  } as unknown as CommandReplayAuthorizationArgs<unknown>['ctx']
}

describe('messages command authorizeReplay owner checks', () => {
  beforeAll(() => {
    require('@open-mercato/core/modules/messages/commands/messages')
  })

  beforeEach(() => {
    jest.clearAllMocks()
    ;(isTechnicalSenderMessage as jest.Mock).mockResolvedValue(false)
  })

  const senderOwnedCommands = [
    { id: 'messages.messages.compose', snapshotKey: 'after' as const },
    { id: 'messages.messages.update_draft', snapshotKey: 'before' as const },
    { id: 'messages.messages.reply', snapshotKey: 'after' as const },
    { id: 'messages.messages.forward', snapshotKey: 'after' as const },
    { id: 'messages.messages.resend_failed', snapshotKey: 'after' as const },
  ]

  describe.each(senderOwnedCommands)('$id', ({ id, snapshotKey }) => {
    function buildLogEntry(overrides: Record<string, unknown> = {}) {
      const snapshot = makeSnapshot(snapshotKey === 'before' ? { isDraft: true } : {})
      return {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        actorUserId: OWNER_ID,
        resourceId: MESSAGE_ID,
        commandPayload: {
          undo: snapshotKey === 'before' ? { before: snapshot, after: snapshot } : { after: snapshot },
        },
        ...overrides,
      }
    }

    it('allows the owner to undo and redo', async () => {
      const handler = mockRegisteredCommands.get(id)!
      expect(typeof handler.authorizeReplay).toBe('function')
      const liveMessage = {
        id: MESSAGE_ID,
        senderUserId: OWNER_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        isDraft: snapshotKey === 'before',
      }

      await expect(
        handler.authorizeReplay!({
          operation: 'undo',
          input: {},
          ctx: makeCtx({ sub: OWNER_ID, liveMessage }),
          logEntry: buildLogEntry(),
        }),
      ).resolves.toBeUndefined()

      await expect(
        handler.authorizeReplay!({
          operation: 'redo',
          input: {
            userId: OWNER_ID,
            tenantId: TENANT_ID,
            messageId: snapshotKey === 'before' ? MESSAGE_ID : PARENT_MESSAGE_ID,
          },
          ctx: makeCtx({ sub: OWNER_ID, liveMessage }),
          logEntry: buildLogEntry(),
        }),
      ).resolves.toBeUndefined()
    })

    it('rejects an admin or other user with 403 on undo and redo', async () => {
      const handler = mockRegisteredCommands.get(id)!
      const liveMessage = { id: MESSAGE_ID, senderUserId: OWNER_ID, tenantId: TENANT_ID, organizationId: ORG_ID }

      await expect(
        handler.authorizeReplay!({
          operation: 'undo',
          input: {},
          ctx: makeCtx({ sub: ADMIN_ID, liveMessage }),
          logEntry: buildLogEntry(),
        }),
      ).rejects.toMatchObject({ status: 403 })

      await expect(
        handler.authorizeReplay!({
          operation: 'redo',
          input: { userId: OWNER_ID, tenantId: TENANT_ID, messageId: MESSAGE_ID },
          ctx: makeCtx({ sub: ADMIN_ID, liveMessage }),
          logEntry: buildLogEntry(),
        }),
      ).rejects.toMatchObject({ status: 403 })
    })

    it('rejects cross-user undo even when actorUserId is omitted from the log entry', async () => {
      const handler = mockRegisteredCommands.get(id)!
      const liveMessage = { id: MESSAGE_ID, senderUserId: OWNER_ID, tenantId: TENANT_ID, organizationId: ORG_ID }

      await expect(
        handler.authorizeReplay!({
          operation: 'undo',
          input: {},
          ctx: makeCtx({ sub: ADMIN_ID, liveMessage }),
          logEntry: buildLogEntry({ actorUserId: null }),
        }),
      ).rejects.toMatchObject({ status: 403 })
    })

    it('fails closed with 403 on missing auth, API key, cross-tenant, technical sender, or empty metadata', async () => {
      const handler = mockRegisteredCommands.get(id)!
      const liveMessage = { id: MESSAGE_ID, senderUserId: OWNER_ID, tenantId: TENANT_ID, organizationId: ORG_ID }

      await expect(
        handler.authorizeReplay!({
          operation: 'undo',
          input: {},
          ctx: makeCtx({ sub: null, liveMessage }),
          logEntry: buildLogEntry(),
        }),
      ).rejects.toMatchObject({ status: 403 })

      await expect(
        handler.authorizeReplay!({
          operation: 'undo',
          input: {},
          ctx: makeCtx({ sub: OWNER_ID, isApiKey: true, liveMessage }),
          logEntry: buildLogEntry(),
        }),
      ).rejects.toMatchObject({ status: 403 })

      await expect(
        handler.authorizeReplay!({
          operation: 'undo',
          input: {},
          ctx: makeCtx({ sub: OWNER_ID, tenantId: OTHER_TENANT_ID, liveMessage }),
          logEntry: buildLogEntry(),
        }),
      ).rejects.toMatchObject({ status: 403 })

      await expect(
        handler.authorizeReplay!({
          operation: 'undo',
          input: {},
          ctx: makeCtx({ sub: OWNER_ID, liveMessage: null }),
          logEntry: { tenantId: TENANT_ID, organizationId: ORG_ID, actorUserId: null, resourceId: null, commandPayload: {} },
        }),
      ).rejects.toMatchObject({ status: 403 })

      ;(isTechnicalSenderMessage as jest.Mock).mockResolvedValueOnce(true)
      await expect(
        handler.authorizeReplay!({
          operation: 'undo',
          input: {},
          ctx: makeCtx({ sub: OWNER_ID, liveMessage }),
          logEntry: buildLogEntry(),
        }),
      ).rejects.toMatchObject({ status: 403 })
    })
  })

  it('messages.messages.delete_for_actor enforces owner checks for global, recipient, and channel-inbox deletes', async () => {
    const handler = mockRegisteredCommands.get('messages.messages.delete_for_actor')!
    expect(typeof handler.authorizeReplay).toBe('function')

    const globalLog = {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      actorUserId: OWNER_ID,
      resourceId: MESSAGE_ID,
      commandPayload: {
        undo: {
          before: {
            messageId: MESSAGE_ID,
            messageDeletedAt: null,
            recipientId: null,
            recipientStatus: null,
            recipientDeletedAt: null,
          },
        },
      },
    }
    const liveMessage = { id: MESSAGE_ID, senderUserId: OWNER_ID, tenantId: TENANT_ID, organizationId: ORG_ID }

    await expect(
      handler.authorizeReplay!({
        operation: 'undo',
        input: {},
        ctx: makeCtx({ sub: OWNER_ID, liveMessage }),
        logEntry: globalLog,
      }),
    ).resolves.toBeUndefined()

    await expect(
      handler.authorizeReplay!({
        operation: 'undo',
        input: {},
        ctx: makeCtx({ sub: ADMIN_ID, liveMessage }),
        logEntry: globalLog,
      }),
    ).rejects.toMatchObject({ status: 403 })

    const recipientLog = {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      actorUserId: RECIPIENT_ID,
      resourceId: MESSAGE_ID,
      commandPayload: {
        undo: {
          before: {
            messageId: MESSAGE_ID,
            messageDeletedAt: null,
            recipientId: RECIPIENT_ROW_ID,
            recipientStatus: 'read',
            recipientDeletedAt: null,
          },
        },
      },
    }
    const liveRecipient = { id: RECIPIENT_ROW_ID, recipientUserId: RECIPIENT_ID }

    await expect(
      handler.authorizeReplay!({
        operation: 'undo',
        input: {},
        ctx: makeCtx({ sub: RECIPIENT_ID, liveMessage, liveRecipient }),
        logEntry: recipientLog,
      }),
    ).resolves.toBeUndefined()

    await expect(
      handler.authorizeReplay!({
        operation: 'undo',
        input: {},
        ctx: makeCtx({ sub: ADMIN_ID, liveMessage, liveRecipient }),
        logEntry: recipientLog,
      }),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      handler.authorizeReplay!({
        operation: 'undo',
        input: {},
        ctx: makeCtx({ sub: OWNER_ID, liveMessage, liveRecipient }),
        logEntry: { ...recipientLog, actorUserId: null },
      }),
    ).rejects.toMatchObject({ status: 403 })

    // Mismatched logEntry.actorUserId must fail closed on redo even when snapshots are absent
    const composeHandler = mockRegisteredCommands.get('messages.messages.compose')!
    await expect(
      composeHandler.authorizeReplay!({
        operation: 'redo',
        input: { userId: ADMIN_ID, tenantId: TENANT_ID, organizationId: ORG_ID },
        ctx: makeCtx({ sub: ADMIN_ID, liveMessage: null }),
        logEntry: {
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          actorUserId: OWNER_ID,
          resourceId: MESSAGE_ID,
          commandPayload: {},
        },
      }),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      handler.authorizeReplay!({
        operation: 'redo',
        input: { userId: OWNER_ID, tenantId: TENANT_ID, organizationId: ORG_ID, messageId: MESSAGE_ID },
        ctx: makeCtx({ sub: OWNER_ID, liveMessage }),
        logEntry: {
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          actorUserId: RECIPIENT_ID,
          resourceId: MESSAGE_ID,
          commandPayload: {},
        },
      }),
    ).rejects.toMatchObject({ status: 403 })
  })
})
