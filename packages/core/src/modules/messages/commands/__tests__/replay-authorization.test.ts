/** @jest-environment node */

import '../messages'
import '../recipients'
import '../attachments'
import '../actions'
import '../confirmations'

import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import {
  evaluateCommandReplayAuthorization,
  type ReplayRbacService,
} from '@open-mercato/shared/lib/commands/replay-authorization'
import type {
  CommandHandler,
  CommandRuntimeContext,
  CommandUndoLogEntry,
} from '@open-mercato/shared/lib/commands'
import {
  Message,
  MessageChannelInboxState,
  MessageConfirmation,
  MessageRecipient,
} from '../../data/entities'
import { buildChannelInboxPredicate } from '../../../communication_channels/lib/channel-inbox-predicate'
import type { MessagesParticipantScopeDatabase } from '../../lib/participantScope'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '22222222-2222-4222-8222-222222222222'
const ORG_A = '33333333-3333-4333-8333-333333333333'
const ORG_B = '44444444-4444-4444-8444-444444444444'
const SENDER_ID = '55555555-5555-4555-8555-555555555555'
const RECIPIENT_ID = '66666666-6666-4666-8666-666666666666'
const OTHER_USER_ID = '77777777-7777-4777-8777-777777777777'
const MESSAGE_ID = '88888888-8888-4888-8888-888888888888'
const PARENT_MESSAGE_ID = '99999999-9999-4999-8999-999999999999'
const RECIPIENT_ROW_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const CHANNEL_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ATTACHMENT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

interface MockStore {
  messages?: Record<string, Record<string, unknown>>
  recipients?: Record<string, unknown>[]
  channelStates?: Record<string, unknown>[]
  confirmations?: Record<string, unknown>[]
  kysely?: Kysely<MessagesParticipantScopeDatabase>
}

function createChannelInboxKysely(eligible: boolean): Kysely<MessagesParticipantScopeDatabase> {
  const db = new Kysely<MessagesParticipantScopeDatabase>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createIntrospector: (instance) => new PostgresIntrospector(instance),
    },
  })
  jest.spyOn(db.getExecutor(), 'executeQuery').mockImplementation(async () => ({
    rows: eligible ? [{ id: MESSAGE_ID }] : [],
  }))
  return db
}

function createMockEm(store: MockStore = {}) {
  return {
    ...(store.kysely ? { getKysely: () => store.kysely! } : {}),
    nativeDelete: jest.fn(async () => 0),
    findOne: jest.fn(async (entity: unknown, where?: Record<string, unknown>) => {
      if (entity === Message) {
        const id = typeof where?.id === 'string' ? where.id : undefined
        const msg = id ? store.messages?.[id] : Object.values(store.messages ?? {})[0]
        if (!msg) return null
        if (where?.tenantId && msg.tenantId !== where.tenantId) return null
        if (where?.deletedAt === null && msg.deletedAt != null) return null
        return msg
      }
      if (entity === MessageRecipient) {
        return (store.recipients ?? []).find((row) => {
          if (where?.id && row.id !== where.id) return false
          if (where?.messageId && row.messageId !== where.messageId) return false
          if (where?.recipientUserId && row.recipientUserId !== where.recipientUserId) return false
          if (where?.deletedAt === null && row.deletedAt != null) return false
          return true
        }) ?? null
      }
      if (entity === MessageChannelInboxState) {
        return (store.channelStates ?? []).find((row) => {
          if (where?.id && row.id !== where.id) return false
          if (where?.messageId && row.messageId !== where.messageId) return false
          if (where?.tenantId && row.tenantId !== where.tenantId) return false
          if ('organizationId' in (where ?? {}) && row.organizationId !== where?.organizationId) return false
          if (where?.recipientUserId && row.recipientUserId !== where.recipientUserId) return false
          if (where?.deletedAt === null && row.deletedAt != null) return false
          return true
        }) ?? null
      }
      if (entity === MessageConfirmation) {
        return (store.confirmations ?? []).find((row) => {
          if (where?.messageId && row.messageId !== where.messageId) return false
          if (where?.tenantId && row.tenantId !== where.tenantId) return false
          if ('organizationId' in (where ?? {}) && row.organizationId !== where?.organizationId) return false
          return true
        }) ?? null
      }
      return null
    }),
  }
}

function createRbacService(options: {
  grantedFeatures?: string[]
  unrestricted?: boolean
  isSuperAdmin?: boolean
} = {}): ReplayRbacService {
  const granted = new Set(options.grantedFeatures ?? [])
  const hasAll = (required: readonly string[]) =>
    options.isSuperAdmin === true || required.every((f) => granted.has(f) || granted.has('*'))
  return {
    userHasAllFeaturesWithEntityManager: jest.fn(async (_em, _userId, required) => hasAll(required)),
    userHasAllFeatures: jest.fn(async (_userId, required) => hasAll(required)),
    resolveFeatureOrganizationAccessWithEntityManager: jest.fn(async (_em, _userId, required) => ({
      unrestricted: options.unrestricted === true && hasAll(required),
      filterOrganizationIds: () => [],
    })),
    loadAclWithEntityManager: jest.fn(async () => ({
      isSuperAdmin: options.isSuperAdmin === true,
      features: [...granted],
      organizations: options.unrestricted === true ? null : [ORG_A],
    })),
  }
}

function createCtx(options: {
  userId?: string
  tenantId?: string | null
  orgId?: string | null
  allowedIds?: string[] | null
  isSuperAdmin?: boolean
  em?: ReturnType<typeof createMockEm>
  rbacService?: ReplayRbacService
  extraServices?: Record<string, unknown>
} = {}): CommandRuntimeContext {
  const em = options.em ?? createMockEm()
  const rbac = options.rbacService ?? createRbacService({ grantedFeatures: ['*'], unrestricted: true })
  const tenantId = options.tenantId !== undefined ? options.tenantId : TENANT_A
  const orgId = options.orgId !== undefined ? options.orgId : ORG_A
  const allowedIds = options.allowedIds !== undefined ? options.allowedIds : (orgId ? [orgId] : null)
  return {
    container: {
      resolve: jest.fn((name: string, opts?: { allowUnregistered?: boolean }) => {
        if (name === 'em') return em
        if (name === 'rbacService') return rbac
        if (options.extraServices && name in options.extraServices) return options.extraServices[name]
        if (opts?.allowUnregistered) return undefined
        throw new Error(`Unregistered: ${name}`)
      }),
    } as unknown as CommandRuntimeContext['container'],
    auth: {
      sub: options.userId ?? SENDER_ID,
      tenantId,
      orgId,
      isSuperAdmin: options.isSuperAdmin === true,
    },
    organizationScope: {
      tenantId,
      selectedId: orgId,
      filterIds: orgId ? [orgId] : null,
      allowedIds,
    },
    selectedOrganizationId: orgId,
    organizationIds: orgId ? [orgId] : null,
    transactionalEm: em as never,
  }
}

function getHandler(id: string): CommandHandler<unknown, unknown> {
  const handler = commandRegistry.get(id)
  if (!handler) throw new Error(`Missing handler ${id}`)
  return handler
}

function makeMessageRow(overrides: Record<string, unknown> = {}) {
  return {
    id: MESSAGE_ID,
    senderUserId: SENDER_ID,
    tenantId: TENANT_A,
    organizationId: ORG_A,
    isDraft: false,
    status: 'sent',
    visibility: 'internal',
    sendViaEmail: false,
    senderChannelId: null,
    scheduledAt: null,
    sourceEntityType: null,
    sourceEntityId: null,
    idempotencyKey: null,
    deletedAt: null,
    actionTaken: null,
    actionTakenByUserId: null,
    ...overrides,
  }
}

function makeAggregateSnapshot(overrides: Record<string, unknown> = {}, draftDelivery?: { senderChannelId: string | null; emailSendSeparately: boolean; participants: never[] }) {
  return {
    message: {
      ...makeMessageRow(),
      ...overrides,
    },
    ...(draftDelivery ? { draftDelivery } : {}),
    recipients: [],
    objects: [],
    attachmentIds: [],
  }
}

describe('messages replay authorization (#13937)', () => {
  const expectedFeatures: ReadonlyArray<[string, readonly string[]]> = [
    ['messages.messages.compose', ['messages.compose']],
    ['messages.messages.update_draft', ['messages.compose']],
    ['messages.messages.reply', ['messages.compose']],
    ['messages.messages.forward', ['messages.compose']],
    ['messages.messages.resend_failed', ['messages.compose', 'messages.email']],
    ['messages.messages.delete_for_actor', ['messages.view']],
    ['messages.recipients.mark_read', ['messages.view']],
    ['messages.recipients.mark_unread', ['messages.view']],
    ['messages.recipients.archive', ['messages.view']],
    ['messages.recipients.unarchive', ['messages.view']],
    ['messages.attachments.link_to_draft', ['messages.attach_files']],
    ['messages.attachments.unlink_from_draft', ['messages.attach_files']],
    ['messages.actions.record_terminal', ['messages.actions']],
    ['messages.confirmations.confirm', ['messages.actions']],
  ]

  it.each(expectedFeatures)('%s declares exact replayAuthorization features and authorizeReplay', (commandId, features) => {
    const handler = getHandler(commandId)
    expect(handler.replayAuthorization).toBeDefined()
    expect(handler.replayAuthorization).toMatchObject({ features })
    expect(typeof handler.authorizeReplay).toBe('function')
  })

  describe('messages.messages.compose', () => {
    const handler = getHandler('messages.messages.compose')

    it('blocks undo and redo for a user who is not the owner', async () => {
      const em = createMockEm({ messages: { [MESSAGE_ID]: makeMessageRow() } })
      const redoInput = {
        tenantId: TENANT_A,
        organizationId: ORG_A,
        userId: SENDER_ID,
        subject: 'Hello',
        body: 'World',
        visibility: 'internal',
        sendViaEmail: false,
      }
      const logEntry: CommandUndoLogEntry = {
        resourceId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: SENDER_ID,
        commandPayload: { undo: { after: makeAggregateSnapshot() }, __redoInput: redoInput },
      }

      const ownerCtx = createCtx({ userId: SENDER_ID, em, rbacService: createRbacService({ grantedFeatures: ['messages.compose'] }) })
      const otherCtx = createCtx({ userId: OTHER_USER_ID, em, rbacService: createRbacService({ grantedFeatures: ['messages.compose', 'messages.email'] }) })

      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: ownerCtx, logEntry })).resolves.toBeUndefined()
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: ownerCtx, logEntry })).resolves.toBeUndefined()
      expect((await evaluateCommandReplayAuthorization({ handler, operation: 'undo', logEntry, ctx: ownerCtx, em })).allowed).toBe(true)
      expect((await evaluateCommandReplayAuthorization({ handler, operation: 'redo', logEntry, ctx: ownerCtx, em })).allowed).toBe(true)

      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: otherCtx, logEntry })).rejects.toMatchObject({ status: 403 })
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: otherCtx, logEntry })).rejects.toMatchObject({ status: 403 })
    })

    it.each([
      { label: 'sendViaEmail=true', patch: { sendViaEmail: true, visibility: 'internal' } },
      { label: 'visibility=public', patch: { sendViaEmail: false, visibility: 'public' } },
    ])('requires messages.email when $label on undo, redo', async ({ patch }) => {
      const em = createMockEm({ messages: { [MESSAGE_ID]: makeMessageRow(patch) } })
      const redoInput = {
        tenantId: TENANT_A,
        organizationId: ORG_A,
        userId: SENDER_ID,
        ...patch,
      }
      const logEntry: CommandUndoLogEntry = {
        resourceId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: SENDER_ID,
        commandPayload: { undo: { after: makeAggregateSnapshot(patch) }, __redoInput: redoInput },
      }

      const withoutEmail = createCtx({ userId: SENDER_ID, em, rbacService: createRbacService({ grantedFeatures: ['messages.compose'] }) })
      const withEmail = createCtx({ userId: SENDER_ID, em, rbacService: createRbacService({ grantedFeatures: ['messages.compose', 'messages.email'] }) })

      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: withoutEmail, logEntry })).rejects.toMatchObject({ status: 403 })
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: withoutEmail, logEntry })).rejects.toMatchObject({ status: 403 })

      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: withEmail, logEntry })).resolves.toBeUndefined()
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: withEmail, logEntry })).resolves.toBeUndefined()
      expect((await evaluateCommandReplayAuthorization({ handler, operation: 'undo', logEntry, ctx: withEmail, em })).allowed).toBe(true)
      expect((await evaluateCommandReplayAuthorization({ handler, operation: 'redo', logEntry, ctx: withEmail, em })).allowed).toBe(true)
    })

    it('denies org-restricted owner on organizationId=null message (no personalNullOrgSelfReplay)', async () => {
      const em = createMockEm({ messages: { [MESSAGE_ID]: makeMessageRow({ organizationId: null }) } })
      const logEntry: CommandUndoLogEntry = {
        resourceId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: null,
        actorUserId: SENDER_ID,
        commandPayload: { undo: { after: makeAggregateSnapshot({ organizationId: null }) } },
      }
      const restrictedOwnerCtx = createCtx({
        userId: SENDER_ID,
        orgId: ORG_A,
        allowedIds: [ORG_A],
        em,
        rbacService: createRbacService({ grantedFeatures: ['messages.compose'], unrestricted: false }),
      })

      expect((await evaluateCommandReplayAuthorization({ handler, operation: 'undo', logEntry, ctx: restrictedOwnerCtx, em })).allowed).toBe(false)
      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: restrictedOwnerCtx, logEntry })).rejects.toMatchObject({ status: 403 })
    })
  })

  describe('messages.messages.reply & messages.messages.forward', () => {
    it.each(['messages.messages.reply', 'messages.messages.forward'])('%s allows internal reply/forward in a public thread without messages.email and requires it only when sendViaEmail=true', async (commandId) => {
      const handler = getHandler(commandId)
      const publicInternalMsg = makeMessageRow({ visibility: 'public', sendViaEmail: false })
      const emPublicInternal = createMockEm({ messages: { [MESSAGE_ID]: publicInternalMsg } })
      const internalRedoInput = {
        messageId: PARENT_MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        userId: SENDER_ID,
        sendViaEmail: false,
      }
      const internalLog: CommandUndoLogEntry = {
        resourceId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: SENDER_ID,
        commandPayload: { undo: { after: makeAggregateSnapshot({ visibility: 'public', sendViaEmail: false }) }, __redoInput: internalRedoInput },
      }

      const composeOnlyCtx = createCtx({ userId: SENDER_ID, em: emPublicInternal, rbacService: createRbacService({ grantedFeatures: ['messages.compose'] }) })
      await expect(handler.authorizeReplay!({ operation: 'undo', input: internalLog.commandPayload, ctx: composeOnlyCtx, logEntry: internalLog })).resolves.toBeUndefined()
      await expect(handler.authorizeReplay!({ operation: 'redo', input: internalRedoInput, ctx: composeOnlyCtx, logEntry: internalLog })).resolves.toBeUndefined()
      expect((await evaluateCommandReplayAuthorization({ handler, operation: 'undo', logEntry: internalLog, ctx: composeOnlyCtx, em: emPublicInternal })).allowed).toBe(true)

      // Cross-user blocked
      const otherCtx = createCtx({ userId: OTHER_USER_ID, em: emPublicInternal, rbacService: createRbacService({ grantedFeatures: ['messages.compose', 'messages.email'] }) })
      await expect(handler.authorizeReplay!({ operation: 'undo', input: internalLog.commandPayload, ctx: otherCtx, logEntry: internalLog })).rejects.toMatchObject({ status: 403 })
      await expect(handler.authorizeReplay!({ operation: 'redo', input: internalRedoInput, ctx: otherCtx, logEntry: internalLog })).rejects.toMatchObject({ status: 403 })

      // sendViaEmail: true requires messages.email
      const emailMsg = makeMessageRow({ visibility: 'public', sendViaEmail: true })
      const emEmail = createMockEm({ messages: { [MESSAGE_ID]: emailMsg } })
      const emailRedoInput = { ...internalRedoInput, sendViaEmail: true }
      const emailLog: CommandUndoLogEntry = {
        resourceId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: SENDER_ID,
        commandPayload: { undo: { after: makeAggregateSnapshot({ visibility: 'public', sendViaEmail: true }) }, __redoInput: emailRedoInput },
      }
      const noEmailCtx = createCtx({ userId: SENDER_ID, em: emEmail, rbacService: createRbacService({ grantedFeatures: ['messages.compose'] }) })
      const withEmailCtx = createCtx({ userId: SENDER_ID, em: emEmail, rbacService: createRbacService({ grantedFeatures: ['messages.compose', 'messages.email'] }) })

      await expect(handler.authorizeReplay!({ operation: 'undo', input: emailLog.commandPayload, ctx: noEmailCtx, logEntry: emailLog })).rejects.toMatchObject({ status: 403 })
      await expect(handler.authorizeReplay!({ operation: 'redo', input: emailRedoInput, ctx: noEmailCtx, logEntry: emailLog })).rejects.toMatchObject({ status: 403 })

      await expect(handler.authorizeReplay!({ operation: 'undo', input: emailLog.commandPayload, ctx: withEmailCtx, logEntry: emailLog })).resolves.toBeUndefined()
      await expect(handler.authorizeReplay!({ operation: 'redo', input: emailRedoInput, ctx: withEmailCtx, logEntry: emailLog })).resolves.toBeUndefined()
      expect((await evaluateCommandReplayAuthorization({ handler, operation: 'redo', logEntry: emailLog, ctx: withEmailCtx, em: emEmail })).allowed).toBe(true)
    })
  })

  describe('messages.messages.update_draft', () => {
    const handler = getHandler('messages.messages.update_draft')

    it('allows unsent/unscheduled draft edits even when senderChannelId is stored on the draft without messages.email', async () => {
      const draftRow = makeMessageRow({
        isDraft: true,
        status: 'draft',
        visibility: 'public',
        sendViaEmail: true,
        senderChannelId: CHANNEL_ID,
        scheduledAt: null,
      })
      const em = createMockEm({ messages: { [MESSAGE_ID]: draftRow } })
      const redoInput = {
        messageId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        userId: SENDER_ID,
        subject: 'Edited draft',
      }
      const before = makeAggregateSnapshot(
        { isDraft: true, status: 'draft', visibility: 'public', sendViaEmail: true, scheduledAt: null },
        { senderChannelId: CHANNEL_ID, emailSendSeparately: false, participants: [] },
      )
      const after = makeAggregateSnapshot(
        { isDraft: true, status: 'draft', visibility: 'public', sendViaEmail: true, scheduledAt: null, subject: 'Edited draft' },
        { senderChannelId: CHANNEL_ID, emailSendSeparately: false, participants: [] },
      )
      const logEntry: CommandUndoLogEntry = {
        resourceId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: SENDER_ID,
        commandPayload: { undo: { before, after }, __redoInput: redoInput },
      }

      const composeOnlyCtx = createCtx({ userId: SENDER_ID, em, rbacService: createRbacService({ grantedFeatures: ['messages.compose'] }) })
      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: composeOnlyCtx, logEntry })).resolves.toBeUndefined()
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: composeOnlyCtx, logEntry })).resolves.toBeUndefined()
      expect((await evaluateCommandReplayAuthorization({ handler, operation: 'undo', logEntry, ctx: composeOnlyCtx, em })).allowed).toBe(true)
      expect((await evaluateCommandReplayAuthorization({ handler, operation: 'redo', logEntry, ctx: composeOnlyCtx, em })).allowed).toBe(true)

      // Cross-user blocked
      const otherCtx = createCtx({ userId: OTHER_USER_ID, em, rbacService: createRbacService({ grantedFeatures: ['messages.compose', 'messages.email'] }) })
      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: otherCtx, logEntry })).rejects.toMatchObject({ status: 403 })
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: otherCtx, logEntry })).rejects.toMatchObject({ status: 403 })
    })

    it.each([
      { label: 'sending with senderChannelId', patch: { isDraft: false }, livePatch: { senderChannelId: CHANNEL_ID, visibility: 'internal', sendViaEmail: false } },
      { label: 'sending public draft', patch: { isDraft: false }, livePatch: { senderChannelId: null, visibility: 'public', sendViaEmail: false } },
      { label: 'scheduling with sendViaEmail=true', patch: { scheduledAt: '2026-12-30T10:00:00.000Z' }, livePatch: { senderChannelId: null, visibility: 'internal', sendViaEmail: true } },
    ])('requires messages.email when $label', async ({ patch, livePatch }) => {
      const draftRow = makeMessageRow({ isDraft: true, status: 'draft', ...livePatch })
      const em = createMockEm({ messages: { [MESSAGE_ID]: draftRow } })
      const redoInput = {
        messageId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        userId: SENDER_ID,
        ...patch,
      }
      const before = makeAggregateSnapshot({ isDraft: true, status: 'draft', ...livePatch })
      const after = makeAggregateSnapshot({
        ...livePatch,
        isDraft: patch.isDraft === false ? false : true,
        status: patch.isDraft === false ? 'sent' : 'scheduled',
        scheduledAt: typeof patch.scheduledAt === 'string' ? patch.scheduledAt : null,
      })
      const logEntry: CommandUndoLogEntry = {
        resourceId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: SENDER_ID,
        commandPayload: { undo: { before, after }, __redoInput: redoInput },
      }

      const noEmailCtx = createCtx({ userId: SENDER_ID, em, rbacService: createRbacService({ grantedFeatures: ['messages.compose'] }) })
      const withEmailCtx = createCtx({ userId: SENDER_ID, em, rbacService: createRbacService({ grantedFeatures: ['messages.compose', 'messages.email'] }) })

      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: noEmailCtx, logEntry })).rejects.toMatchObject({ status: 403 })
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: noEmailCtx, logEntry })).rejects.toMatchObject({ status: 403 })

      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: withEmailCtx, logEntry })).resolves.toBeUndefined()
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: withEmailCtx, logEntry })).resolves.toBeUndefined()
      expect((await evaluateCommandReplayAuthorization({ handler, operation: 'redo', logEntry, ctx: withEmailCtx, em })).allowed).toBe(true)
    })
  })

  describe('messages.messages.resend_failed', () => {
    const handler = getHandler('messages.messages.resend_failed')

    it('requires messages.compose + messages.email and enforces sender ownership on undo and redo', async () => {
      const em = createMockEm({
        messages: {
          [MESSAGE_ID]: makeMessageRow({ visibility: 'public', sendViaEmail: true }),
          [PARENT_MESSAGE_ID]: makeMessageRow({ id: PARENT_MESSAGE_ID, visibility: 'public', sendViaEmail: true }),
        },
      })
      const redoInput = {
        messageId: PARENT_MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        userId: SENDER_ID,
      }
      const logEntry: CommandUndoLogEntry = {
        resourceId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: SENDER_ID,
        commandPayload: { undo: { after: makeAggregateSnapshot({ visibility: 'public', sendViaEmail: true }) }, __redoInput: redoInput },
      }

      const noEmailCtx = createCtx({ userId: SENDER_ID, em, rbacService: createRbacService({ grantedFeatures: ['messages.compose'] }) })
      const okCtx = createCtx({ userId: SENDER_ID, em, rbacService: createRbacService({ grantedFeatures: ['messages.compose', 'messages.email'] }) })
      const otherCtx = createCtx({ userId: OTHER_USER_ID, em, rbacService: createRbacService({ grantedFeatures: ['messages.compose', 'messages.email'] }) })

      expect((await evaluateCommandReplayAuthorization({ handler, operation: 'undo', logEntry, ctx: noEmailCtx, em })).allowed).toBe(false)
      expect((await evaluateCommandReplayAuthorization({ handler, operation: 'undo', logEntry, ctx: okCtx, em })).allowed).toBe(true)
      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: okCtx, logEntry })).resolves.toBeUndefined()
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: okCtx, logEntry })).resolves.toBeUndefined()

      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: otherCtx, logEntry })).rejects.toMatchObject({ status: 403 })
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: otherCtx, logEntry })).rejects.toMatchObject({ status: 403 })
    })
  })

  describe('messages.messages.delete_for_actor', () => {
    const handler = getHandler('messages.messages.delete_for_actor')

    it('requires messages.view and enforces recipient vs sender ownership on undo and redo', async () => {
      const em = createMockEm({
        messages: { [MESSAGE_ID]: makeMessageRow() },
        recipients: [{ id: RECIPIENT_ROW_ID, messageId: MESSAGE_ID, recipientUserId: RECIPIENT_ID, status: 'deleted', deletedAt: new Date() }],
      })

      const recipientDeleteRedo = { messageId: MESSAGE_ID, tenantId: TENANT_A, organizationId: ORG_A, userId: RECIPIENT_ID }
      const recipientLog: CommandUndoLogEntry = {
        resourceId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: RECIPIENT_ID,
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
          __redoInput: recipientDeleteRedo,
        },
      }

      const recipientCtx = createCtx({ userId: RECIPIENT_ID, em, rbacService: createRbacService({ grantedFeatures: ['messages.view'] }) })
      const senderCtx = createCtx({ userId: SENDER_ID, em, rbacService: createRbacService({ grantedFeatures: ['messages.view'] }) })
      const noViewCtx = createCtx({ userId: RECIPIENT_ID, em, rbacService: createRbacService({ grantedFeatures: ['messages.compose'] }) })

      expect((await evaluateCommandReplayAuthorization({ handler, operation: 'undo', logEntry: recipientLog, ctx: noViewCtx, em })).allowed).toBe(false)
      expect((await evaluateCommandReplayAuthorization({ handler, operation: 'undo', logEntry: recipientLog, ctx: recipientCtx, em })).allowed).toBe(true)
      await expect(handler.authorizeReplay!({ operation: 'undo', input: recipientLog.commandPayload, ctx: recipientCtx, logEntry: recipientLog })).resolves.toBeUndefined()
      await expect(handler.authorizeReplay!({ operation: 'redo', input: recipientDeleteRedo, ctx: recipientCtx, logEntry: recipientLog })).resolves.toBeUndefined()

      // Sender cannot undo/redo recipient's delete
      await expect(handler.authorizeReplay!({ operation: 'undo', input: recipientLog.commandPayload, ctx: senderCtx, logEntry: recipientLog })).rejects.toMatchObject({ status: 403 })
      await expect(handler.authorizeReplay!({ operation: 'redo', input: recipientDeleteRedo, ctx: senderCtx, logEntry: recipientLog })).rejects.toMatchObject({ status: 403 })

      // Sender global delete: only sender can undo/redo
      const senderDeleteRedo = { messageId: MESSAGE_ID, tenantId: TENANT_A, organizationId: ORG_A, userId: SENDER_ID }
      const senderLog: CommandUndoLogEntry = {
        resourceId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: SENDER_ID,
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
          __redoInput: senderDeleteRedo,
        },
      }
      await expect(handler.authorizeReplay!({ operation: 'undo', input: senderLog.commandPayload, ctx: senderCtx, logEntry: senderLog })).resolves.toBeUndefined()
      await expect(handler.authorizeReplay!({ operation: 'redo', input: senderDeleteRedo, ctx: senderCtx, logEntry: senderLog })).resolves.toBeUndefined()
      await expect(handler.authorizeReplay!({ operation: 'undo', input: senderLog.commandPayload, ctx: recipientCtx, logEntry: senderLog })).rejects.toMatchObject({ status: 403 })
      await expect(handler.authorizeReplay!({ operation: 'redo', input: senderDeleteRedo, ctx: recipientCtx, logEntry: senderLog })).rejects.toMatchObject({ status: 403 })
    })
  })

  describe('messages.recipients.* (4 commands)', () => {
    it.each([
      'messages.recipients.mark_read',
      'messages.recipients.mark_unread',
      'messages.recipients.archive',
      'messages.recipients.unarchive',
    ])('%s blocks cross-user undo/redo and cross-org/tenant replay', async (commandId) => {
      const handler = getHandler(commandId)
      const em = createMockEm({
        messages: { [MESSAGE_ID]: makeMessageRow() },
        recipients: [{ id: RECIPIENT_ROW_ID, messageId: MESSAGE_ID, recipientUserId: RECIPIENT_ID, status: 'read', deletedAt: null }],
      })
      const redoInput = { messageId: MESSAGE_ID, tenantId: TENANT_A, organizationId: ORG_A, userId: RECIPIENT_ID }
      const logEntry: CommandUndoLogEntry = {
        resourceId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: RECIPIENT_ID,
        commandPayload: {
          undo: {
            before: {
              id: RECIPIENT_ROW_ID,
              messageId: MESSAGE_ID,
              recipientUserId: RECIPIENT_ID,
              recipientType: 'to',
              status: 'unread',
              readAt: null,
              archivedAt: null,
              deletedAt: null,
            },
          },
          __redoInput: redoInput,
        },
      }

      const recipientCtx = createCtx({ userId: RECIPIENT_ID, em, rbacService: createRbacService({ grantedFeatures: ['messages.view'] }) })
      const otherCtx = createCtx({ userId: OTHER_USER_ID, em, rbacService: createRbacService({ grantedFeatures: ['messages.view'] }) })
      const wrongOrgCtx = createCtx({ userId: RECIPIENT_ID, orgId: ORG_B, allowedIds: [ORG_B], em, rbacService: createRbacService({ grantedFeatures: ['messages.view'] }) })
      const wrongTenantCtx = createCtx({ userId: RECIPIENT_ID, tenantId: TENANT_B, em, rbacService: createRbacService({ grantedFeatures: ['messages.view'] }) })

      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: recipientCtx, logEntry })).resolves.toBeUndefined()
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: recipientCtx, logEntry })).resolves.toBeUndefined()
      expect((await evaluateCommandReplayAuthorization({ handler, operation: 'undo', logEntry, ctx: recipientCtx, em })).allowed).toBe(true)

      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: otherCtx, logEntry })).rejects.toMatchObject({ status: 403 })
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: otherCtx, logEntry })).rejects.toMatchObject({ status: 403 })

      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: wrongOrgCtx, logEntry })).rejects.toMatchObject({ status: 403 })
      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: wrongTenantCtx, logEntry })).rejects.toMatchObject({ status: 403 })
    })
  })

  describe('messages.attachments.{link_to_draft,unlink_from_draft}', () => {
    it.each([
      'messages.attachments.link_to_draft',
      'messages.attachments.unlink_from_draft',
    ])('%s enforces messages.attach_files, draft owner, and isDraft=true on undo and redo', async (commandId) => {
      const handler = getHandler(commandId)
      const draftEm = createMockEm({ messages: { [MESSAGE_ID]: makeMessageRow({ isDraft: true, status: 'draft' }) } })
      const sentEm = createMockEm({ messages: { [MESSAGE_ID]: makeMessageRow({ isDraft: false, status: 'sent' }) } })
      const redoInput = {
        messageId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        userId: SENDER_ID,
        attachmentIds: [ATTACHMENT_ID],
      }
      const logEntry: CommandUndoLogEntry = {
        resourceId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: SENDER_ID,
        commandPayload: { undo: { before: { attachmentIds: [] } }, __redoInput: redoInput },
      }

      const ownerCtx = createCtx({ userId: SENDER_ID, em: draftEm, rbacService: createRbacService({ grantedFeatures: ['messages.attach_files'] }) })
      const otherCtx = createCtx({ userId: OTHER_USER_ID, em: draftEm, rbacService: createRbacService({ grantedFeatures: ['messages.attach_files'] }) })
      const sentCtx = createCtx({ userId: SENDER_ID, em: sentEm, rbacService: createRbacService({ grantedFeatures: ['messages.attach_files'] }) })

      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: ownerCtx, logEntry })).resolves.toBeUndefined()
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: ownerCtx, logEntry })).resolves.toBeUndefined()
      expect((await evaluateCommandReplayAuthorization({ handler, operation: 'undo', logEntry, ctx: ownerCtx, em: draftEm })).allowed).toBe(true)

      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: otherCtx, logEntry })).rejects.toMatchObject({ status: 403 })
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: otherCtx, logEntry })).rejects.toMatchObject({ status: 403 })
      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: sentCtx, logEntry })).rejects.toMatchObject({ status: 403 })
    })
  })

  describe('messages.actions.record_terminal & messages.confirmations.confirm', () => {
    it('record_terminal enforces recipient ownership and messages.actions on undo and redo', async () => {
      const handler = getHandler('messages.actions.record_terminal')
      const em = createMockEm({
        messages: { [MESSAGE_ID]: makeMessageRow({ actionTaken: 'approve', actionTakenByUserId: RECIPIENT_ID }) },
        recipients: [{ id: RECIPIENT_ROW_ID, messageId: MESSAGE_ID, recipientUserId: RECIPIENT_ID, deletedAt: null }],
      })
      const redoInput = {
        messageId: MESSAGE_ID,
        actionId: 'approve',
        result: { ok: true },
        tenantId: TENANT_A,
        organizationId: ORG_A,
        userId: RECIPIENT_ID,
      }
      const logEntry: CommandUndoLogEntry = {
        resourceId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: RECIPIENT_ID,
        commandPayload: {
          undo: {
            before: { actionTaken: null, actionTakenByUserId: null, actionTakenAt: null, actionResult: null },
            after: { actionTaken: 'approve', actionTakenByUserId: RECIPIENT_ID, actionTakenAt: '2026-12-26T00:00:00.000Z', actionResult: { ok: true } },
          },
          __redoInput: redoInput,
        },
      }

      const recipientCtx = createCtx({ userId: RECIPIENT_ID, em, rbacService: createRbacService({ grantedFeatures: ['messages.actions'] }) })
      const senderCtx = createCtx({ userId: SENDER_ID, em, rbacService: createRbacService({ grantedFeatures: ['messages.actions'] }) })

      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: recipientCtx, logEntry })).resolves.toBeUndefined()
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: recipientCtx, logEntry })).resolves.toBeUndefined()
      expect((await evaluateCommandReplayAuthorization({ handler, operation: 'undo', logEntry, ctx: recipientCtx, em })).allowed).toBe(true)

      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: senderCtx, logEntry })).rejects.toMatchObject({ status: 403 })
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: senderCtx, logEntry })).rejects.toMatchObject({ status: 403 })
    })

    it('confirmations.confirm enforces actor ownership and messages.actions on undo and redo', async () => {
      const handler = getHandler('messages.confirmations.confirm')
      const em = createMockEm({
        messages: { [MESSAGE_ID]: makeMessageRow() },
        recipients: [{ id: RECIPIENT_ROW_ID, messageId: MESSAGE_ID, recipientUserId: RECIPIENT_ID, deletedAt: null }],
        confirmations: [{ messageId: MESSAGE_ID, tenantId: TENANT_A, organizationId: ORG_A, confirmed: true, confirmedByUserId: RECIPIENT_ID }],
      })
      const redoInput = {
        messageId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        confirmed: true,
      }
      const logEntry: CommandUndoLogEntry = {
        resourceId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: RECIPIENT_ID,
        commandPayload: {
          undo: {
            before: { id: null, messageId: MESSAGE_ID, confirmed: false, confirmedAt: null, confirmedByUserId: null, tenantId: TENANT_A, organizationId: ORG_A },
            after: { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', messageId: MESSAGE_ID, confirmed: true, confirmedAt: '2026-12-26T00:00:00.000Z', confirmedByUserId: RECIPIENT_ID, tenantId: TENANT_A, organizationId: ORG_A },
          },
          __redoInput: redoInput,
        },
      }

      const recipientCtx = createCtx({ userId: RECIPIENT_ID, em, rbacService: createRbacService({ grantedFeatures: ['messages.actions'] }) })
      const senderCtx = createCtx({ userId: SENDER_ID, em, rbacService: createRbacService({ grantedFeatures: ['messages.actions'] }) })
      const outsiderCtx = createCtx({ userId: OTHER_USER_ID, em, rbacService: createRbacService({ grantedFeatures: ['messages.actions'] }) })

      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: recipientCtx, logEntry })).resolves.toBeUndefined()
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: recipientCtx, logEntry })).resolves.toBeUndefined()
      expect((await evaluateCommandReplayAuthorization({ handler, operation: 'undo', logEntry, ctx: recipientCtx, em })).allowed).toBe(true)

      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: senderCtx, logEntry })).rejects.toMatchObject({ status: 403 })
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: outsiderCtx, logEntry })).rejects.toMatchObject({ status: 403 })

      // Sender (another participant) must be rejected on redo even when snapshotAfter is omitted
      const logWithoutSnapshot: CommandUndoLogEntry = {
        resourceId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: RECIPIENT_ID,
        commandPayload: { __redoInput: redoInput },
      }
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: senderCtx, logEntry: logWithoutSnapshot })).rejects.toMatchObject({ status: 403 })
    })

    it('recipients.mark_read denies replay when live recipient row is deleted', async () => {
      const handler = getHandler('messages.recipients.mark_read')
      const em = createMockEm({
        messages: { [MESSAGE_ID]: makeMessageRow() },
        recipients: [{ id: RECIPIENT_ROW_ID, messageId: MESSAGE_ID, recipientUserId: RECIPIENT_ID, deletedAt: new Date('2026-12-26T12:00:00.000Z') }],
      })
      const logEntry: CommandUndoLogEntry = {
        resourceId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: RECIPIENT_ID,
        commandPayload: {
          undo: {
            before: { id: RECIPIENT_ROW_ID, messageId: MESSAGE_ID, recipientUserId: RECIPIENT_ID, status: 'unread', readAt: null, archivedAt: null },
            after: { id: RECIPIENT_ROW_ID, messageId: MESSAGE_ID, recipientUserId: RECIPIENT_ID, status: 'read', readAt: '2026-12-26T00:00:00.000Z', archivedAt: null },
          },
        },
      }
      const recipientCtx = createCtx({ userId: RECIPIENT_ID, em, rbacService: createRbacService({ grantedFeatures: ['messages.view'] }) })
      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: recipientCtx, logEntry })).rejects.toMatchObject({ status: 403 })
    })

    it('update_draft undo requires messages.email when reverting conversion of scheduled public/email draft to internal', async () => {
      const handler = getHandler('messages.messages.update_draft')
      const draftRow = makeMessageRow({ isDraft: true, status: 'draft', visibility: 'internal', sendViaEmail: false, scheduledAt: null })
      const em = createMockEm({ messages: { [MESSAGE_ID]: draftRow } })
      const before = makeAggregateSnapshot({
        isDraft: true,
        status: 'scheduled',
        visibility: 'public',
        sendViaEmail: true,
        scheduledAt: '2026-12-30T10:00:00.000Z',
      })
      const after = makeAggregateSnapshot({
        isDraft: true,
        status: 'draft',
        visibility: 'internal',
        sendViaEmail: false,
        scheduledAt: null,
      })
      const logEntry: CommandUndoLogEntry = {
        resourceId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: SENDER_ID,
        commandPayload: {
          undo: { before, after },
          __redoInput: {
            messageId: MESSAGE_ID,
            tenantId: TENANT_A,
            organizationId: ORG_A,
            userId: SENDER_ID,
            visibility: 'internal',
            sendViaEmail: false,
            scheduledAt: null,
          },
        },
      }
      const noEmailCtx = createCtx({ userId: SENDER_ID, em, rbacService: createRbacService({ grantedFeatures: ['messages.compose'] }) })
      await expect(
        handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: noEmailCtx, logEntry }),
      ).rejects.toMatchObject({ status: 403 })
    })

    it('delete_for_actor fails closed when channelScope inbox state row is missing', async () => {
      const handler = getHandler('messages.messages.delete_for_actor')
      const em = createMockEm({ messages: { [MESSAGE_ID]: makeMessageRow() } })
      const logEntry: CommandUndoLogEntry = {
        resourceId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: RECIPIENT_ID,
        commandPayload: {
          undo: {
            before: {
              messageId: MESSAGE_ID,
              recipientId: RECIPIENT_ROW_ID,
              channelScope: { tenantId: TENANT_A, organizationId: ORG_A, userId: RECIPIENT_ID },
            },
          },
        },
      }
      const recipientCtx = createCtx({ userId: RECIPIENT_ID, em, rbacService: createRbacService({ grantedFeatures: ['messages.view'] }) })
      await expect(
        handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: recipientCtx, logEntry }),
      ).rejects.toMatchObject({ status: 403 })
    })

    it('denies MessageChannelInboxState recipient replay when channel-inbox eligibility is revoked', async () => {
      const handler = getHandler('messages.recipients.mark_read')
      const stateRow = {
        id: RECIPIENT_ROW_ID,
        messageId: MESSAGE_ID,
        recipientUserId: RECIPIENT_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        status: 'read',
        deletedAt: null,
      }
      const em = createMockEm({
        messages: { [MESSAGE_ID]: makeMessageRow() },
        channelStates: [stateRow],
      })
      const logEntry: CommandUndoLogEntry = {
        resourceId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: RECIPIENT_ID,
        commandPayload: {
          undo: {
            before: {
              id: RECIPIENT_ROW_ID,
              messageId: MESSAGE_ID,
              recipientUserId: RECIPIENT_ID,
              channelState: true,
              tenantId: TENANT_A,
              organizationId: ORG_A,
              status: 'unread',
              readAt: null,
              archivedAt: null,
              deletedAt: null,
            },
          },
        },
      }
      // Without active channel-inbox eligibility (hub absent / revoked), authorizeReplay denies cleanly with 403
      const revokedChannelCtx = createCtx({ userId: RECIPIENT_ID, em, rbacService: createRbacService({ grantedFeatures: ['messages.view'] }) })
      await expect(
        handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: revokedChannelCtx, logEntry }),
      ).rejects.toMatchObject({ status: 403 })
    })

    it('denies delete_for_actor replay on both undo and redo when channel-inbox eligibility is revoked without deleting MessageChannelInboxState', async () => {
      const handler = getHandler('messages.messages.delete_for_actor')
      const stateRow = {
        id: RECIPIENT_ROW_ID,
        messageId: MESSAGE_ID,
        recipientUserId: RECIPIENT_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        status: 'deleted',
        deletedAt: new Date(),
      }
      const em = createMockEm({
        messages: { [MESSAGE_ID]: makeMessageRow() },
        channelStates: [stateRow],
      })
      const redoInput = {
        messageId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        userId: RECIPIENT_ID,
      }
      const logEntry: CommandUndoLogEntry = {
        resourceId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: RECIPIENT_ID,
        commandPayload: {
          undo: {
            before: {
              messageId: MESSAGE_ID,
              recipientId: RECIPIENT_ROW_ID,
              channelScope: { tenantId: TENANT_A, organizationId: ORG_A, userId: RECIPIENT_ID },
            },
          },
          __redoInput: redoInput,
        },
      }
      // Hub absent / actor revoked from channel inbox -> isChannelInboxRecipientEligible returns false
      const revokedCtx = createCtx({
        userId: RECIPIENT_ID,
        em,
        rbacService: createRbacService({ grantedFeatures: ['messages.view'] }),
      })
      await expect(
        handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: revokedCtx, logEntry }),
      ).rejects.toMatchObject({ status: 403 })
      await expect(
        handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: revokedCtx, logEntry }),
      ).rejects.toMatchObject({ status: 403 })
      expect(em.nativeDelete).not.toHaveBeenCalled()
    })

    it.each([
      {
        label: 'public send without senderChannelId',
        redoPatch: { isDraft: false, visibility: 'public' as const },
        livePatch: { visibility: 'public', senderChannelId: null, sendViaEmail: false, scheduledAt: null },
        afterPatch: { isDraft: false, status: 'sent', visibility: 'public', senderChannelId: null },
      },
      {
        label: 'scheduled draft with senderChannelId',
        redoPatch: { scheduledAt: '2026-12-30T10:00:00.000Z' },
        livePatch: { visibility: 'internal', senderChannelId: CHANNEL_ID, sendViaEmail: false, scheduledAt: null },
        afterPatch: { isDraft: true, status: 'scheduled', visibility: 'internal', scheduledAt: '2026-12-30T10:00:00.000Z' },
      },
      {
        label: 'scheduled public draft without senderChannelId',
        redoPatch: { scheduledAt: '2026-12-30T10:00:00.000Z', visibility: 'public' as const },
        livePatch: { visibility: 'public', senderChannelId: null, sendViaEmail: false, scheduledAt: null },
        afterPatch: { isDraft: true, status: 'scheduled', visibility: 'public', scheduledAt: '2026-12-30T10:00:00.000Z' },
      },
    ])('denies update_draft redo on $label when canPostToChannelThread returns false', async ({ redoPatch, livePatch, afterPatch }) => {
      const handler = getHandler('messages.messages.update_draft')
      const draftRow = makeMessageRow({ isDraft: true, status: 'draft', threadId: MESSAGE_ID, ...livePatch })
      const em = createMockEm({ messages: { [MESSAGE_ID]: draftRow } })
      const redoInput = {
        messageId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        userId: SENDER_ID,
        ...redoPatch,
      }
      const before = makeAggregateSnapshot({ isDraft: true, status: 'draft', threadId: MESSAGE_ID, ...livePatch })
      const after = makeAggregateSnapshot({ threadId: MESSAGE_ID, ...livePatch, ...afterPatch })
      const logEntry: CommandUndoLogEntry = {
        resourceId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: SENDER_ID,
        commandPayload: { undo: { before, after }, __redoInput: redoInput },
      }

      const denyChannelPost = jest.fn(async () => ({
        messageThreadId: MESSAGE_ID,
        externalConversationId: 'ext-conv-1',
        channelId: CHANNEL_ID,
        channelType: 'email',
        canAccess: false,
      }))
      const deniedCtx = createCtx({
        userId: SENDER_ID,
        em,
        rbacService: createRbacService({ grantedFeatures: ['messages.compose', 'messages.email', 'messages.view'] }),
        extraServices: { communicationChannelsResolveChannelThreadAccess: denyChannelPost },
      })
      await expect(
        handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: deniedCtx, logEntry }),
      ).rejects.toMatchObject({ status: 403 })
      expect(denyChannelPost).toHaveBeenCalled()

      // Positive control: when channel thread access is granted, redo succeeds
      const allowChannelPost = jest.fn(async () => ({
        messageThreadId: MESSAGE_ID,
        externalConversationId: 'ext-conv-1',
        channelId: CHANNEL_ID,
        channelType: 'email',
        canAccess: true,
      }))
      const allowedCtx = createCtx({
        userId: SENDER_ID,
        em,
        rbacService: createRbacService({ grantedFeatures: ['messages.compose', 'messages.email', 'messages.view'] }),
        extraServices: { communicationChannelsResolveChannelThreadAccess: allowChannelPost },
      })
      await expect(
        handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: allowedCtx, logEntry }),
      ).resolves.toBeUndefined()
    })

    it('enforces parent readability and channel thread posting on messages.messages.compose redo with parentMessageId', async () => {
      const handler = getHandler('messages.messages.compose')
      const baseRedoInput = {
        tenantId: TENANT_A,
        organizationId: ORG_A,
        userId: SENDER_ID,
        parentMessageId: PARENT_MESSAGE_ID,
        visibility: 'public' as const,
        isDraft: false,
        sendViaEmail: false,
        subject: 'Re: Thread',
        body: 'Reply body',
      }
      const makeLog = (): CommandUndoLogEntry => ({
        resourceId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: SENDER_ID,
        commandPayload: {
          undo: { after: makeAggregateSnapshot({ parentMessageId: PARENT_MESSAGE_ID, visibility: 'public' }) },
          __redoInput: baseRedoInput,
        },
      })

      // 1. Unreadable parent (belongs to OTHER_USER_ID, actor is not a recipient) -> 403
      const unreadableEm = createMockEm({
        messages: {
          [MESSAGE_ID]: makeMessageRow({ parentMessageId: PARENT_MESSAGE_ID, visibility: 'public' }),
          [PARENT_MESSAGE_ID]: makeMessageRow({
            id: PARENT_MESSAGE_ID,
            senderUserId: OTHER_USER_ID,
            visibility: 'internal',
          }),
        },
      })
      const unreadableCtx = createCtx({
        userId: SENDER_ID,
        em: unreadableEm,
        rbacService: createRbacService({ grantedFeatures: ['messages.compose', 'messages.email', 'messages.view'] }),
      })
      await expect(
        handler.authorizeReplay!({ operation: 'redo', input: baseRedoInput, ctx: unreadableCtx, logEntry: makeLog() }),
      ).rejects.toMatchObject({ status: 403 })

      // 2. Readable parent + public non-draft + canPostToChannelThread denied -> 403
      const readableEm = createMockEm({
        messages: {
          [MESSAGE_ID]: makeMessageRow({ parentMessageId: PARENT_MESSAGE_ID, visibility: 'public' }),
          [PARENT_MESSAGE_ID]: makeMessageRow({
            id: PARENT_MESSAGE_ID,
            threadId: PARENT_MESSAGE_ID,
            senderUserId: OTHER_USER_ID,
            visibility: 'public',
          }),
        },
        recipients: [{ id: RECIPIENT_ROW_ID, messageId: PARENT_MESSAGE_ID, recipientUserId: SENDER_ID, deletedAt: null }],
      })
      const denyChannelPost = jest.fn(async () => ({
        messageThreadId: PARENT_MESSAGE_ID,
        externalConversationId: 'ext-conv-parent',
        channelId: CHANNEL_ID,
        channelType: 'email',
        canAccess: false,
      }))
      const deniedPostCtx = createCtx({
        userId: SENDER_ID,
        em: readableEm,
        rbacService: createRbacService({ grantedFeatures: ['messages.compose', 'messages.email', 'messages.view'] }),
        extraServices: { communicationChannelsResolveChannelThreadAccess: denyChannelPost },
      })
      await expect(
        handler.authorizeReplay!({ operation: 'redo', input: baseRedoInput, ctx: deniedPostCtx, logEntry: makeLog() }),
      ).rejects.toMatchObject({ status: 403 })
      expect(denyChannelPost).toHaveBeenCalled()

      // 3. Positive control: readable parent + public non-draft + canPostToChannelThread allowed -> succeeds
      const allowChannelPost = jest.fn(async () => ({
        messageThreadId: PARENT_MESSAGE_ID,
        externalConversationId: 'ext-conv-parent',
        channelId: CHANNEL_ID,
        channelType: 'email',
        canAccess: true,
      }))
      const allowedPostCtx = createCtx({
        userId: SENDER_ID,
        em: readableEm,
        rbacService: createRbacService({ grantedFeatures: ['messages.compose', 'messages.email', 'messages.view'] }),
        extraServices: { communicationChannelsResolveChannelThreadAccess: allowChannelPost },
      })
      await expect(
        handler.authorizeReplay!({ operation: 'redo', input: baseRedoInput, ctx: allowedPostCtx, logEntry: makeLog() }),
      ).resolves.toBeUndefined()
      expect(allowChannelPost).toHaveBeenCalled()
    })

    it.each([
      {
        label: 'scheduled public draft',
        beforePatch: { isDraft: true, status: 'scheduled', visibility: 'public', sendViaEmail: false, scheduledAt: '2026-12-30T10:00:00.000Z', threadId: MESSAGE_ID },
        draftDelivery: undefined,
      },
      {
        label: 'scheduled senderChannelId draft',
        beforePatch: { isDraft: true, status: 'scheduled', visibility: 'internal', sendViaEmail: false, scheduledAt: '2026-12-30T10:00:00.000Z', threadId: MESSAGE_ID },
        draftDelivery: { senderChannelId: CHANNEL_ID, emailSendSeparately: false, participants: [] as never[] },
      },
    ])('enforces canPostToChannelThread on update_draft undo for $label when messages.email and messages.view are granted', async ({ beforePatch, draftDelivery }) => {
      const handler = getHandler('messages.messages.update_draft')
      const liveDraft = makeMessageRow({
        isDraft: true,
        status: 'draft',
        visibility: 'internal',
        sendViaEmail: false,
        senderChannelId: null,
        scheduledAt: null,
        threadId: MESSAGE_ID,
      })
      const em = createMockEm({ messages: { [MESSAGE_ID]: liveDraft } })
      const before = makeAggregateSnapshot(beforePatch, draftDelivery)
      const after = makeAggregateSnapshot({
        isDraft: true,
        status: 'draft',
        visibility: 'internal',
        sendViaEmail: false,
        scheduledAt: null,
        threadId: MESSAGE_ID,
      })
      const logEntry: CommandUndoLogEntry = {
        resourceId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: SENDER_ID,
        commandPayload: {
          undo: { before, after },
          __redoInput: {
            messageId: MESSAGE_ID,
            tenantId: TENANT_A,
            organizationId: ORG_A,
            userId: SENDER_ID,
            visibility: 'internal',
            sendViaEmail: false,
            scheduledAt: null,
          },
        },
      }

      const denyChannelPost = jest.fn(async () => ({
        messageThreadId: MESSAGE_ID,
        externalConversationId: 'ext-conv-undo',
        channelId: CHANNEL_ID,
        channelType: 'email',
        canAccess: false,
      }))
      const deniedCtx = createCtx({
        userId: SENDER_ID,
        em,
        rbacService: createRbacService({ grantedFeatures: ['messages.compose', 'messages.email', 'messages.view'] }),
        extraServices: { communicationChannelsResolveChannelThreadAccess: denyChannelPost },
      })
      await expect(
        handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: deniedCtx, logEntry }),
      ).rejects.toMatchObject({ status: 403 })
      expect(denyChannelPost).toHaveBeenCalled()

      const allowChannelPost = jest.fn(async () => ({
        messageThreadId: MESSAGE_ID,
        externalConversationId: 'ext-conv-undo',
        channelId: CHANNEL_ID,
        channelType: 'email',
        canAccess: true,
      }))
      const allowedCtx = createCtx({
        userId: SENDER_ID,
        em,
        rbacService: createRbacService({ grantedFeatures: ['messages.compose', 'messages.email', 'messages.view'] }),
        extraServices: { communicationChannelsResolveChannelThreadAccess: allowChannelPost },
      })
      await expect(
        handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: allowedCtx, logEntry }),
      ).resolves.toBeUndefined()
      expect(allowChannelPost).toHaveBeenCalled()
    })

    it('enforces hub-registered channel-inbox eligibility (eligible allow vs ineligible deny) for recipients.mark_read and delete_for_actor', async () => {
      const markReadHandler = getHandler('messages.recipients.mark_read')
      const deleteHandler = getHandler('messages.messages.delete_for_actor')

      const makeHubEnv = (eligible: boolean) => {
        const stateRow = {
          id: RECIPIENT_ROW_ID,
          messageId: MESSAGE_ID,
          recipientUserId: RECIPIENT_ID,
          tenantId: TENANT_A,
          organizationId: ORG_A,
          status: 'read',
          deletedAt: null,
        }
        const em = createMockEm({
          messages: { [MESSAGE_ID]: makeMessageRow({ visibility: 'public' }) },
          channelStates: [stateRow],
          kysely: createChannelInboxKysely(eligible),
        })
        const ctx = createCtx({
          userId: RECIPIENT_ID,
          em,
          rbacService: createRbacService({ grantedFeatures: ['messages.view'] }),
          extraServices: {
            communicationChannelsBuildChannelInboxPredicate: buildChannelInboxPredicate,
          },
        })
        return { em, ctx }
      }

      const recipientRedoInput = {
        messageId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        userId: RECIPIENT_ID,
      }
      const markReadLog: CommandUndoLogEntry = {
        resourceId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: RECIPIENT_ID,
        commandPayload: {
          undo: {
            before: {
              id: RECIPIENT_ROW_ID,
              messageId: MESSAGE_ID,
              recipientUserId: RECIPIENT_ID,
              channelState: true,
              tenantId: TENANT_A,
              organizationId: ORG_A,
              status: 'unread',
              readAt: null,
              archivedAt: null,
              deletedAt: null,
            },
          },
          __redoInput: recipientRedoInput,
        },
      }
      const deleteLog: CommandUndoLogEntry = {
        resourceId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: RECIPIENT_ID,
        commandPayload: {
          undo: {
            before: {
              messageId: MESSAGE_ID,
              recipientId: RECIPIENT_ROW_ID,
              channelScope: { tenantId: TENANT_A, organizationId: ORG_A, userId: RECIPIENT_ID },
            },
          },
          __redoInput: recipientRedoInput,
        },
      }

      const eligibleEnv = makeHubEnv(true)
      await expect(
        markReadHandler.authorizeReplay!({ operation: 'undo', input: markReadLog.commandPayload, ctx: eligibleEnv.ctx, logEntry: markReadLog }),
      ).resolves.toBeUndefined()
      await expect(
        markReadHandler.authorizeReplay!({ operation: 'redo', input: recipientRedoInput, ctx: eligibleEnv.ctx, logEntry: markReadLog }),
      ).resolves.toBeUndefined()
      await expect(
        deleteHandler.authorizeReplay!({ operation: 'undo', input: deleteLog.commandPayload, ctx: eligibleEnv.ctx, logEntry: deleteLog }),
      ).resolves.toBeUndefined()
      await expect(
        deleteHandler.authorizeReplay!({ operation: 'redo', input: recipientRedoInput, ctx: eligibleEnv.ctx, logEntry: deleteLog }),
      ).resolves.toBeUndefined()

      const ineligibleEnv = makeHubEnv(false)
      await expect(
        markReadHandler.authorizeReplay!({ operation: 'undo', input: markReadLog.commandPayload, ctx: ineligibleEnv.ctx, logEntry: markReadLog }),
      ).rejects.toMatchObject({ status: 403 })
      await expect(
        markReadHandler.authorizeReplay!({ operation: 'redo', input: recipientRedoInput, ctx: ineligibleEnv.ctx, logEntry: markReadLog }),
      ).rejects.toMatchObject({ status: 403 })
      await expect(
        deleteHandler.authorizeReplay!({ operation: 'undo', input: deleteLog.commandPayload, ctx: ineligibleEnv.ctx, logEntry: deleteLog }),
      ).rejects.toMatchObject({ status: 403 })
      await expect(
        deleteHandler.authorizeReplay!({ operation: 'redo', input: recipientRedoInput, ctx: ineligibleEnv.ctx, logEntry: deleteLog }),
      ).rejects.toMatchObject({ status: 403 })
      expect(ineligibleEnv.em.nativeDelete).not.toHaveBeenCalled()
    })

    it('denies recipient delete_for_actor undo when liveMessage.isDraft is true (m4)', async () => {
      const handler = getHandler('messages.messages.delete_for_actor')
      const em = createMockEm({
        messages: { [MESSAGE_ID]: makeMessageRow({ isDraft: true, status: 'draft' }) },
        recipients: [{ id: RECIPIENT_ROW_ID, messageId: MESSAGE_ID, recipientUserId: RECIPIENT_ID, status: 'deleted', deletedAt: new Date() }],
        channelStates: [{
          id: RECIPIENT_ROW_ID,
          messageId: MESSAGE_ID,
          recipientUserId: RECIPIENT_ID,
          tenantId: TENANT_A,
          organizationId: ORG_A,
          status: 'deleted',
          deletedAt: new Date(),
        }],
        kysely: createChannelInboxKysely(true),
      })
      const recipientCtx = createCtx({
        userId: RECIPIENT_ID,
        em,
        rbacService: createRbacService({ grantedFeatures: ['messages.view'] }),
        extraServices: { communicationChannelsBuildChannelInboxPredicate: buildChannelInboxPredicate },
      })

      const directRecipientLog: CommandUndoLogEntry = {
        resourceId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: RECIPIENT_ID,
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
      await expect(
        handler.authorizeReplay!({ operation: 'undo', input: directRecipientLog.commandPayload, ctx: recipientCtx, logEntry: directRecipientLog }),
      ).rejects.toMatchObject({ status: 403 })

      const channelRecipientLog: CommandUndoLogEntry = {
        resourceId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: RECIPIENT_ID,
        commandPayload: {
          undo: {
            before: {
              messageId: MESSAGE_ID,
              recipientId: RECIPIENT_ROW_ID,
              channelScope: { tenantId: TENANT_A, organizationId: ORG_A, userId: RECIPIENT_ID },
            },
          },
        },
      }
      await expect(
        handler.authorizeReplay!({ operation: 'undo', input: channelRecipientLog.commandPayload, ctx: recipientCtx, logEntry: channelRecipientLog }),
      ).rejects.toMatchObject({ status: 403 })
    })

    it('treats explicit { organizationId: undefined } in replay payloads as omitted rather than null (m5)', async () => {
      const confirmHandler = getHandler('messages.confirmations.confirm')
      const composeHandler = getHandler('messages.messages.compose')
      const em = createMockEm({
        messages: { [MESSAGE_ID]: makeMessageRow({ organizationId: ORG_A }) },
        recipients: [{ id: RECIPIENT_ROW_ID, messageId: MESSAGE_ID, recipientUserId: RECIPIENT_ID, deletedAt: null }],
        confirmations: [{ messageId: MESSAGE_ID, tenantId: TENANT_A, organizationId: ORG_A, confirmed: true, confirmedByUserId: RECIPIENT_ID }],
      })

      const confirmRedoInput = {
        messageId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: undefined,
        confirmed: true,
      }
      const confirmLog: CommandUndoLogEntry = {
        resourceId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: RECIPIENT_ID,
        commandPayload: {
          undo: {
            before: { id: null, messageId: MESSAGE_ID, confirmed: false, confirmedAt: null, confirmedByUserId: null, tenantId: TENANT_A, organizationId: undefined },
            after: { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', messageId: MESSAGE_ID, confirmed: true, confirmedAt: '2026-12-26T00:00:00.000Z', confirmedByUserId: RECIPIENT_ID, tenantId: TENANT_A, organizationId: undefined },
          },
          __redoInput: confirmRedoInput,
        },
      }
      const recipientCtx = createCtx({ userId: RECIPIENT_ID, em, rbacService: createRbacService({ grantedFeatures: ['messages.actions'] }) })
      await expect(
        confirmHandler.authorizeReplay!({ operation: 'redo', input: confirmRedoInput, ctx: recipientCtx, logEntry: confirmLog }),
      ).resolves.toBeUndefined()

      const composeRedoInput = {
        tenantId: TENANT_A,
        organizationId: undefined,
        userId: SENDER_ID,
        subject: 'Hello',
        body: 'World',
        visibility: 'internal',
        sendViaEmail: false,
      }
      const composeLog: CommandUndoLogEntry = {
        resourceId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: SENDER_ID,
        commandPayload: { undo: { after: makeAggregateSnapshot() }, __redoInput: composeRedoInput },
      }
      const senderCtx = createCtx({ userId: SENDER_ID, em, rbacService: createRbacService({ grantedFeatures: ['messages.compose'] }) })
      await expect(
        composeHandler.authorizeReplay!({ operation: 'redo', input: composeRedoInput, ctx: senderCtx, logEntry: composeLog }),
      ).resolves.toBeUndefined()
    })

    it('enforces messages.email and channel thread access when internal draft retains senderChannelId with visibility: internal', async () => {
      const handler = getHandler('messages.messages.update_draft')
      const liveDraft = makeMessageRow({
        isDraft: true,
        status: 'draft',
        visibility: 'internal',
        sendViaEmail: false,
        senderChannelId: CHANNEL_ID,
        scheduledAt: null,
        threadId: MESSAGE_ID,
      })
      const em = createMockEm({ messages: { [MESSAGE_ID]: liveDraft } })
      const before = makeAggregateSnapshot(
        {
          isDraft: true,
          status: 'draft',
          visibility: 'internal',
          sendViaEmail: false,
          scheduledAt: null,
          threadId: MESSAGE_ID,
        },
        { senderChannelId: CHANNEL_ID, emailSendSeparately: false, participants: [] as never[] },
      )
      const after = makeAggregateSnapshot(
        {
          isDraft: true,
          status: 'scheduled',
          visibility: 'internal',
          sendViaEmail: false,
          scheduledAt: '2026-12-30T10:00:00.000Z',
          threadId: MESSAGE_ID,
        },
        { senderChannelId: CHANNEL_ID, emailSendSeparately: false, participants: [] as never[] },
      )
      const redoInput = {
        messageId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        userId: SENDER_ID,
        visibility: 'internal' as const,
        scheduledAt: '2026-12-30T10:00:00.000Z',
      }
      const logEntry: CommandUndoLogEntry = {
        resourceId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: SENDER_ID,
        commandPayload: { undo: { before, after }, __redoInput: redoInput },
      }

      // Without messages.email, both undo (cancelling scheduled channel draft) and redo must be denied with 403
      const noEmailCtx = createCtx({
        userId: SENDER_ID,
        em,
        rbacService: createRbacService({ grantedFeatures: ['messages.compose', 'messages.view'] }),
      })
      await expect(
        handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: noEmailCtx, logEntry }),
      ).rejects.toMatchObject({ status: 403 })
      await expect(
        handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: noEmailCtx, logEntry }),
      ).rejects.toMatchObject({ status: 403 })

      // With messages.email but denied channel post, redo must still be denied with 403
      const denyChannelPost = jest.fn(async () => ({
        messageThreadId: MESSAGE_ID,
        externalConversationId: 'ext-conv-internal',
        channelId: CHANNEL_ID,
        channelType: 'email',
        canAccess: false,
      }))
      const deniedChannelCtx = createCtx({
        userId: SENDER_ID,
        em,
        rbacService: createRbacService({ grantedFeatures: ['messages.compose', 'messages.email', 'messages.view'] }),
        extraServices: { communicationChannelsResolveChannelThreadAccess: denyChannelPost },
      })
      await expect(
        handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: deniedChannelCtx, logEntry }),
      ).rejects.toMatchObject({ status: 403 })
      expect(denyChannelPost).toHaveBeenCalled()

      // Positive control: with messages.email and allowed channel post, both undo and redo succeed
      const allowChannelPost = jest.fn(async () => ({
        messageThreadId: MESSAGE_ID,
        externalConversationId: 'ext-conv-internal',
        channelId: CHANNEL_ID,
        channelType: 'email',
        canAccess: true,
      }))
      const allowedCtx = createCtx({
        userId: SENDER_ID,
        em,
        rbacService: createRbacService({ grantedFeatures: ['messages.compose', 'messages.email', 'messages.view'] }),
        extraServices: { communicationChannelsResolveChannelThreadAccess: allowChannelPost },
      })
      await expect(
        handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: allowedCtx, logEntry }),
      ).resolves.toBeUndefined()
      await expect(
        handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: allowedCtx, logEntry }),
      ).resolves.toBeUndefined()
    })

    it('bypasses authorizeReplay for pure systemActor (ctx.systemActor === true && !ctx.auth) across message commands', async () => {
      const systemCtx = {
        container: { resolve: () => { throw new Error('should not resolve container for systemActor') } },
        auth: null,
        systemActor: true,
        organizationScope: null,
        selectedOrganizationId: null,
        organizationIds: null,
      } as unknown as CommandRuntimeContext
      const logEntry: CommandUndoLogEntry = {
        resourceId: MESSAGE_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        commandPayload: {},
      }
      for (const commandId of [
        'messages.messages.compose',
        'messages.messages.update_draft',
        'messages.messages.delete_for_actor',
        'messages.attachments.link_to_draft',
        'messages.actions.record_terminal',
        'messages.recipients.mark_read',
        'messages.confirmations.confirm',
      ]) {
        const handler = getHandler(commandId)
        await expect(
          handler.authorizeReplay!({ operation: 'undo', input: {}, ctx: systemCtx, logEntry }),
        ).resolves.toBeUndefined()
      }
    })
  })
})
