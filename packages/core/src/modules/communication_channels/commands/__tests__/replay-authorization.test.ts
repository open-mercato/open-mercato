/** @jest-environment node */

import disconnectChannelCommand from '../disconnect-channel'
import deleteChannelCommand from '../delete-channel'
import adminDeleteChannelCommand from '../admin-delete-channel'
import reassignConversationCommand from '../reassign-conversation'

import {
  evaluateCommandReplayAuthorization,
  type ReplayRbacService,
} from '@open-mercato/shared/lib/commands/replay-authorization'
import type {
  CommandRuntimeContext,
  CommandUndoLogEntry,
} from '@open-mercato/shared/lib/commands'
import {
  ChannelThreadMapping,
  CommunicationChannel,
} from '../../data/entities'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '22222222-2222-4222-8222-222222222222'
const ORG_A = '33333333-3333-4333-8333-333333333333'
const ORG_B = '44444444-4444-4444-8444-444444444444'
const OWNER_ID = '55555555-5555-4555-8555-555555555555'
const OTHER_ADMIN_ID = '66666666-6666-4666-8666-666666666666'
const ASSIGNEE_ID = '77777777-7777-4777-8777-777777777777'
const CHANNEL_ID = '88888888-8888-4888-8888-888888888888'
const THREAD_ID = '99999999-9999-4999-8999-999999999999'
const MAPPING_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const CONVERSATION_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

interface MockStore {
  channel?: Record<string, unknown> | null
  mapping?: Record<string, unknown> | null
}

function createMockEm(store: MockStore = {}) {
  return {
    findOne: jest.fn(async (entity: unknown, where?: Record<string, unknown>) => {
      if (entity === CommunicationChannel) {
        if (!store.channel) return null
        if (where?.id && store.channel.id !== where.id) return null
        if (where?.tenantId && store.channel.tenantId !== where.tenantId) return null
        return store.channel
      }
      if (entity === ChannelThreadMapping) {
        if (!store.mapping) return null
        if (where?.id && store.mapping.id !== where.id) return null
        if (where?.tenantId && store.mapping.tenantId !== where.tenantId) return null
        return store.mapping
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
    loadAcl: jest.fn(async () => ({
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
}): CommandRuntimeContext {
  const em = options.em ?? createMockEm()
  const rbac = options.rbacService ?? createRbacService({ grantedFeatures: ['*'], unrestricted: true })
  const tenantId = options.tenantId !== undefined ? options.tenantId : TENANT_A
  const orgId = options.orgId !== undefined ? options.orgId : ORG_A
  const allowedIds = options.allowedIds !== undefined ? options.allowedIds : (orgId ? [orgId] : null)
  return {
    container: {
      resolve: jest.fn((name: string) => {
        if (name === 'em') return em
        if (name === 'rbacService') return rbac
        throw new Error(`Unregistered: ${name}`)
      }),
    } as unknown as CommandRuntimeContext['container'],
    auth: {
      sub: options.userId ?? OWNER_ID,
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

describe('communication_channels replay authorization (#13937)', () => {
  describe.each([
    ['communication_channels.channel.disconnect', disconnectChannelCommand],
    ['communication_channels.channel.delete', deleteChannelCommand],
  ])('%s (owner-only + I2 personal null-org calendar self-replay)', (_id, handler) => {
    it('allows owner undo/redo and denies non-owner, including an admin', async () => {
      const em = createMockEm({
        channel: {
          id: CHANNEL_ID,
          tenantId: TENANT_A,
          organizationId: ORG_A,
          userId: OWNER_ID,
          channelType: 'email',
        },
      })
      const redoInput = {
        channelId: CHANNEL_ID,
        userId: OWNER_ID,
        scope: { tenantId: TENANT_A, organizationId: ORG_A },
      }
      const logEntry: CommandUndoLogEntry = {
        resourceId: CHANNEL_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: OWNER_ID,
        commandPayload: {
          undo: { channelId: CHANNEL_ID, tenantId: TENANT_A },
          __redoInput: redoInput,
        },
      }

      const ownerCtx = createCtx({
        userId: OWNER_ID,
        em,
        rbacService: createRbacService({ grantedFeatures: ['communication_channels.connect_user_channel'] }),
      })
      const otherAdminCtx = createCtx({
        userId: OTHER_ADMIN_ID,
        isSuperAdmin: true,
        em,
        rbacService: createRbacService({
          grantedFeatures: ['communication_channels.connect_user_channel', 'communication_channels.admin'],
          unrestricted: true,
          isSuperAdmin: true,
        }),
      })

      expect((await evaluateCommandReplayAuthorization({ handler: handler as never, operation: 'undo', logEntry, ctx: ownerCtx, em })).allowed).toBe(true)
      expect((await evaluateCommandReplayAuthorization({ handler: handler as never, operation: 'redo', logEntry, ctx: ownerCtx, em })).allowed).toBe(true)
      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload as never, ctx: ownerCtx, logEntry })).resolves.toBeUndefined()
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: ownerCtx, logEntry })).resolves.toBeUndefined()

      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload as never, ctx: otherAdminCtx, logEntry })).rejects.toMatchObject({ status: 403 })
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: otherAdminCtx, logEntry })).rejects.toMatchObject({ status: 403 })
    })

    it('I2: allows org-restricted owner self-replay on own organization_id=null calendar channel, denies non-owner and non-calendar null-org channels', async () => {
      const calendarEm = createMockEm({
        channel: {
          id: CHANNEL_ID,
          tenantId: TENANT_A,
          organizationId: null,
          userId: OWNER_ID,
          channelType: 'calendar',
        },
      })
      const redoInput = {
        channelId: CHANNEL_ID,
        userId: OWNER_ID,
        scope: { tenantId: TENANT_A, organizationId: null },
      }
      const logEntry: CommandUndoLogEntry = {
        resourceId: CHANNEL_ID,
        tenantId: TENANT_A,
        organizationId: null,
        actorUserId: OWNER_ID,
        commandPayload: {
          undo: { channelId: CHANNEL_ID, tenantId: TENANT_A },
          __redoInput: redoInput,
        },
      }

      const restrictedOwnerCtx = createCtx({
        userId: OWNER_ID,
        orgId: ORG_A,
        allowedIds: [ORG_A],
        em: calendarEm,
        rbacService: createRbacService({
          grantedFeatures: ['communication_channels.connect_user_channel', 'calendar_sync.connect'],
          unrestricted: false,
        }),
      })

      const calUndoEval = await evaluateCommandReplayAuthorization({
        handler: handler as never,
        operation: 'undo',
        logEntry,
        ctx: restrictedOwnerCtx,
        em: calendarEm,
      })
      expect(calUndoEval.allowed).toBe(true)
      expect(calUndoEval.resolvedScope?.personalNullOrgSelfReplay).toBe(true)
      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload as never, ctx: restrictedOwnerCtx, logEntry })).resolves.toBeUndefined()
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: restrictedOwnerCtx, logEntry })).resolves.toBeUndefined()

      // Calendar channel delete requires calendar_sync.connect even when owner holds communication_channels.connect_user_channel
      if (handler.id === 'communication_channels.channel.delete') {
        const missingCalendarConnectCtx = createCtx({
          userId: OWNER_ID,
          orgId: ORG_A,
          allowedIds: [ORG_A],
          em: calendarEm,
          rbacService: createRbacService({
            grantedFeatures: ['communication_channels.connect_user_channel'],
            unrestricted: false,
          }),
        })
        await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload as never, ctx: missingCalendarConnectCtx, logEntry })).rejects.toMatchObject({ status: 403 })
        await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: missingCalendarConnectCtx, logEntry })).rejects.toMatchObject({ status: 403 })
      }

      // Non-owner denied on org-less calendar channel
      const otherCtx = createCtx({
        userId: OTHER_ADMIN_ID,
        orgId: ORG_A,
        allowedIds: [ORG_A],
        em: calendarEm,
        rbacService: createRbacService({
          grantedFeatures: ['communication_channels.connect_user_channel', 'communication_channels.admin'],
          unrestricted: false,
        }),
      })
      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload as never, ctx: otherCtx, logEntry })).rejects.toMatchObject({ status: 403 })

      // Non-calendar (email) org-less personal channel denied for org-restricted owner
      const emailEm = createMockEm({
        channel: {
          id: CHANNEL_ID,
          tenantId: TENANT_A,
          organizationId: null,
          userId: OWNER_ID,
          channelType: 'email',
        },
      })
      const restrictedEmailOwnerCtx = createCtx({
        userId: OWNER_ID,
        orgId: ORG_A,
        allowedIds: [ORG_A],
        em: emailEm,
        rbacService: createRbacService({
          grantedFeatures: ['communication_channels.connect_user_channel'],
          unrestricted: false,
        }),
      })
      const emailEval = await evaluateCommandReplayAuthorization({
        handler: handler as never,
        operation: 'undo',
        logEntry,
        ctx: restrictedEmailOwnerCtx,
        em: emailEm,
      })
      expect(emailEval.allowed).toBe(false)
      expect(emailEval.resolvedScope?.personalNullOrgSelfReplay).toBe(false)
      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload as never, ctx: restrictedEmailOwnerCtx, logEntry })).rejects.toMatchObject({ status: 403 })
    })

    it('allows org-restricted owner self-replay on a personal null-org calendar channel regardless of logEntry.organizationId, and denies non-calendar null-org channels', async () => {
      const calendarEm = createMockEm({
        channel: {
          id: CHANNEL_ID,
          tenantId: TENANT_A,
          organizationId: null,
          userId: OWNER_ID,
          channelType: 'calendar',
        },
      })
      const redoInput = {
        channelId: CHANNEL_ID,
        userId: OWNER_ID,
        scope: { tenantId: TENANT_A, organizationId: null },
      }
      // Log entry recorded with the selected organization (ORG_B)
      const recordedLogEntry: CommandUndoLogEntry = {
        resourceId: CHANNEL_ID,
        tenantId: TENANT_A,
        organizationId: ORG_B,
        actorUserId: OWNER_ID,
        commandPayload: {
          undo: { channelId: CHANNEL_ID, tenantId: TENANT_A },
          __redoInput: redoInput,
        },
      }
      const restrictedOwnerCtx = createCtx({
        userId: OWNER_ID,
        orgId: ORG_B,
        allowedIds: [ORG_B],
        em: calendarEm,
        rbacService: createRbacService({
          grantedFeatures: ['communication_channels.connect_user_channel', 'calendar_sync.connect'],
          unrestricted: false,
        }),
      })

      const undoPreview = await evaluateCommandReplayAuthorization({
        handler: handler as never,
        operation: 'undo',
        logEntry: recordedLogEntry,
        ctx: restrictedOwnerCtx,
        em: calendarEm,
      })
      expect(undoPreview.allowed).toBe(true)
      expect(undoPreview.resolvedScope).toMatchObject({
        organizationId: null,
        personalNullOrgSelfReplay: true,
        isTenantWide: false,
      })
      const redoPreview = await evaluateCommandReplayAuthorization({
        handler: handler as never,
        operation: 'redo',
        logEntry: recordedLogEntry,
        ctx: restrictedOwnerCtx,
        em: calendarEm,
      })
      expect(redoPreview.allowed).toBe(true)
      await expect(handler.authorizeReplay!({ operation: 'undo', input: recordedLogEntry.commandPayload as never, ctx: restrictedOwnerCtx, logEntry: recordedLogEntry })).resolves.toBeUndefined()
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: restrictedOwnerCtx, logEntry: recordedLogEntry })).resolves.toBeUndefined()

      // Non-calendar null-org channel is denied for org-restricted owner
      const emailEm = createMockEm({
        channel: {
          id: CHANNEL_ID,
          tenantId: TENANT_A,
          organizationId: null,
          userId: OWNER_ID,
          channelType: 'email',
        },
      })
      const restrictedEmailCtx = createCtx({
        userId: OWNER_ID,
        orgId: ORG_B,
        allowedIds: [ORG_B],
        em: emailEm,
        rbacService: createRbacService({
          grantedFeatures: ['communication_channels.connect_user_channel'],
          unrestricted: false,
        }),
      })
      const emailEval = await evaluateCommandReplayAuthorization({
        handler: handler as never,
        operation: 'undo',
        logEntry: recordedLogEntry,
        ctx: restrictedEmailCtx,
        em: emailEm,
      })
      expect(emailEval.allowed).toBe(false)
      expect(emailEval.resolvedScope).toMatchObject({
        organizationId: null,
        personalNullOrgSelfReplay: false,
        isTenantWide: true,
      })
      await expect(handler.authorizeReplay!({ operation: 'undo', input: recordedLogEntry.commandPayload as never, ctx: restrictedEmailCtx, logEntry: recordedLogEntry })).rejects.toMatchObject({ status: 403 })
    })
  })

  describe('communication_channels.channel.admin_delete', () => {
    const handler = adminDeleteChannelCommand

    it('requires both communication_channels.admin and communication_channels.manage, and enforces userId == null + tenantWide when organizationId is null', async () => {
      const tenantWideEm = createMockEm({
        channel: {
          id: CHANNEL_ID,
          tenantId: TENANT_A,
          organizationId: null,
          userId: null,
          channelType: 'push',
        },
      })
      const redoInput = {
        channelId: CHANNEL_ID,
        scope: { tenantId: TENANT_A, organizationId: ORG_A },
      }
      // The channel itself has organizationId = null
      const logEntry: CommandUndoLogEntry = {
        resourceId: CHANNEL_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: OTHER_ADMIN_ID,
        commandPayload: { undo: { channelId: CHANNEL_ID, tenantId: TENANT_A }, __redoInput: redoInput },
      }

      const adminOnlyCtx = createCtx({
        userId: OTHER_ADMIN_ID,
        orgId: ORG_A,
        allowedIds: null,
        em: tenantWideEm,
        rbacService: createRbacService({ grantedFeatures: ['communication_channels.admin'], unrestricted: true }),
      })
      const restrictedAdminCtx = createCtx({
        userId: OTHER_ADMIN_ID,
        orgId: ORG_A,
        allowedIds: [ORG_A],
        em: tenantWideEm,
        rbacService: createRbacService({
          grantedFeatures: ['communication_channels.admin', 'communication_channels.manage'],
          unrestricted: false,
        }),
      })
      const unrestrictedAdminCtx = createCtx({
        userId: OTHER_ADMIN_ID,
        orgId: ORG_A,
        allowedIds: null,
        em: tenantWideEm,
        rbacService: createRbacService({
          grantedFeatures: ['communication_channels.admin', 'communication_channels.manage'],
          unrestricted: true,
        }),
      })

      // Missing communication_channels.manage -> denied
      expect((await evaluateCommandReplayAuthorization({ handler: handler as never, operation: 'undo', logEntry, ctx: adminOnlyCtx, em: tenantWideEm })).allowed).toBe(false)
      // Org-restricted admin denied on tenant-wide channel
      const restrictedEval = await evaluateCommandReplayAuthorization({ handler: handler as never, operation: 'undo', logEntry, ctx: restrictedAdminCtx, em: tenantWideEm })
      expect(restrictedEval.allowed).toBe(false)
      expect(restrictedEval.resolvedScope?.isTenantWide).toBe(true)
      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload as never, ctx: restrictedAdminCtx, logEntry })).rejects.toMatchObject({ status: 403 })

      // Unrestricted admin with both features allowed on undo & redo
      expect((await evaluateCommandReplayAuthorization({ handler: handler as never, operation: 'undo', logEntry, ctx: unrestrictedAdminCtx, em: tenantWideEm })).allowed).toBe(true)
      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload as never, ctx: unrestrictedAdminCtx, logEntry })).resolves.toBeUndefined()
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: unrestrictedAdminCtx, logEntry })).resolves.toBeUndefined()

      // Personal channel (userId != null) denied even for unrestricted admin
      const personalEm = createMockEm({
        channel: {
          id: CHANNEL_ID,
          tenantId: TENANT_A,
          organizationId: ORG_A,
          userId: OWNER_ID,
          channelType: 'email',
        },
      })
      const personalAdminCtx = createCtx({
        userId: OTHER_ADMIN_ID,
        orgId: ORG_A,
        allowedIds: null,
        em: personalEm,
        rbacService: createRbacService({
          grantedFeatures: ['communication_channels.admin', 'communication_channels.manage'],
          unrestricted: true,
        }),
      })
      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload as never, ctx: personalAdminCtx, logEntry })).rejects.toMatchObject({ status: 403 })
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: personalAdminCtx, logEntry })).rejects.toMatchObject({ status: 403 })
    })
  })

  describe('communication_channels.conversation.reassign', () => {
    const handler = reassignConversationCommand

    function makeReassignLog(): { redoInput: { threadId: string; assignedUserId: string; scope: { tenantId: string; organizationId: string } }; logEntry: CommandUndoLogEntry } {
      const redoInput = {
        threadId: THREAD_ID,
        assignedUserId: ASSIGNEE_ID,
        scope: { tenantId: TENANT_A, organizationId: ORG_A },
      }
      const logEntry: CommandUndoLogEntry = {
        resourceId: CONVERSATION_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: OWNER_ID,
        commandPayload: {
          undo: {
            threadMappingId: MAPPING_ID,
            conversationId: CONVERSATION_ID,
            tenantId: TENANT_A,
            previousAssignedUserId: null,
            newAssignedUserId: ASSIGNEE_ID,
            mailbox: {
              channelId: CHANNEL_ID,
              messageThreadId: THREAD_ID,
              organizationId: ORG_A,
              assignments: [{
                threadMappingId: MAPPING_ID,
                conversationId: CONVERSATION_ID,
                previousMappingAssignedUserId: null,
                previousConversationAssignedUserId: null,
              }],
            },
          },
          __redoInput: redoInput,
        },
      }
      return { redoInput, logEntry }
    }

    it('blocks mailbox owner when communication_channels.assign is revoked, and blocks non-owner on personal mailbox even with assign', async () => {
      const em = createMockEm({
        mapping: { id: MAPPING_ID, channelId: CHANNEL_ID, messageThreadId: THREAD_ID, tenantId: TENANT_A, organizationId: ORG_A },
        channel: { id: CHANNEL_ID, tenantId: TENANT_A, organizationId: ORG_A, userId: OWNER_ID, channelType: 'email' },
      })
      const { redoInput, logEntry } = makeReassignLog()

      const ownerWithAssign = createCtx({
        userId: OWNER_ID,
        em,
        rbacService: createRbacService({ grantedFeatures: ['communication_channels.assign'] }),
      })
      const ownerWithoutAssign = createCtx({
        userId: OWNER_ID,
        em,
        rbacService: createRbacService({ grantedFeatures: ['communication_channels.view'] }),
      })
      const otherWithAssign = createCtx({
        userId: OTHER_ADMIN_ID,
        em,
        rbacService: createRbacService({ grantedFeatures: ['communication_channels.assign', 'communication_channels.admin'] }),
      })

      // Owner with assign -> allowed
      expect((await evaluateCommandReplayAuthorization({ handler: handler as never, operation: 'undo', logEntry, ctx: ownerWithAssign, em })).allowed).toBe(true)
      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload as never, ctx: ownerWithAssign, logEntry })).resolves.toBeUndefined()
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: ownerWithAssign, logEntry })).resolves.toBeUndefined()

      // Revoking communication_channels.assign blocks mailbox owner via central policy
      expect((await evaluateCommandReplayAuthorization({ handler: handler as never, operation: 'undo', logEntry, ctx: ownerWithoutAssign, em })).allowed).toBe(false)
      expect((await evaluateCommandReplayAuthorization({ handler: handler as never, operation: 'redo', logEntry, ctx: ownerWithoutAssign, em })).allowed).toBe(false)

      // Non-owner admin blocked on personal mailbox via checkChannelAccess (masked as 404)
      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload as never, ctx: otherWithAssign, logEntry })).rejects.toMatchObject({ status: 404 })
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: otherWithAssign, logEntry })).rejects.toMatchObject({ status: 404 })
    })

    it('allows shared-channel reassign replay for assign holder and rejects cross-tenant / cross-org replay', async () => {
      const em = createMockEm({
        mapping: { id: MAPPING_ID, channelId: CHANNEL_ID, messageThreadId: THREAD_ID, tenantId: TENANT_A, organizationId: ORG_A },
        channel: { id: CHANNEL_ID, tenantId: TENANT_A, organizationId: ORG_A, userId: null, channelType: 'email' },
      })
      const { redoInput, logEntry } = makeReassignLog()

      const assignHolderCtx = createCtx({
        userId: OTHER_ADMIN_ID,
        em,
        rbacService: createRbacService({ grantedFeatures: ['communication_channels.assign'] }),
      })
      const wrongOrgCtx = createCtx({
        userId: OTHER_ADMIN_ID,
        orgId: ORG_B,
        allowedIds: [ORG_B],
        em,
        rbacService: createRbacService({ grantedFeatures: ['communication_channels.assign'] }),
      })
      const wrongTenantCtx = createCtx({
        userId: OTHER_ADMIN_ID,
        tenantId: TENANT_B,
        em,
        rbacService: createRbacService({ grantedFeatures: ['communication_channels.assign'] }),
      })

      expect((await evaluateCommandReplayAuthorization({ handler: handler as never, operation: 'undo', logEntry, ctx: assignHolderCtx, em })).allowed).toBe(true)
      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload as never, ctx: assignHolderCtx, logEntry })).resolves.toBeUndefined()
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: assignHolderCtx, logEntry })).resolves.toBeUndefined()

      await expect(handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload as never, ctx: wrongOrgCtx, logEntry })).rejects.toMatchObject({ status: 404 })
      await expect(handler.authorizeReplay!({ operation: 'redo', input: redoInput, ctx: wrongTenantCtx, logEntry })).rejects.toMatchObject({ status: 404 })
    })

    it('covers revoked owner features on disconnect/delete, org-scoped admin_delete, tenant-wide reassign, and rejected/stale-superadmin scopes', async () => {
      // (a) Revoking communication_channels.connect_user_channel denies owner on disconnect/delete
      const personalEmailEm = createMockEm({
        channel: { id: CHANNEL_ID, tenantId: TENANT_A, organizationId: ORG_A, userId: OWNER_ID, channelType: 'email' },
      })
      const personalLog: CommandUndoLogEntry = {
        resourceId: CHANNEL_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        actorUserId: OWNER_ID,
        commandPayload: {
          undo: { channelId: CHANNEL_ID, tenantId: TENANT_A },
          __redoInput: { channelId: CHANNEL_ID, userId: OWNER_ID, scope: { tenantId: TENANT_A, organizationId: ORG_A } },
        },
      }
      const revokedOwnerCtx = createCtx({
        userId: OWNER_ID,
        em: personalEmailEm,
        rbacService: createRbacService({ grantedFeatures: ['communication_channels.view'] }),
      })
      for (const cmd of [disconnectChannelCommand, deleteChannelCommand]) {
        expect((await evaluateCommandReplayAuthorization({ handler: cmd as never, operation: 'undo', logEntry: personalLog, ctx: revokedOwnerCtx, em: personalEmailEm })).allowed).toBe(false)
        expect((await evaluateCommandReplayAuthorization({ handler: cmd as never, operation: 'redo', logEntry: personalLog, ctx: revokedOwnerCtx, em: personalEmailEm })).allowed).toBe(false)
      }

      // Calendar delete denied when calendar_sync.connect is revoked
      const personalCalendarEm = createMockEm({
        channel: { id: CHANNEL_ID, tenantId: TENANT_A, organizationId: ORG_A, userId: OWNER_ID, channelType: 'calendar' },
      })
      const noCalendarFeatureCtx = createCtx({
        userId: OWNER_ID,
        em: personalCalendarEm,
        rbacService: createRbacService({ grantedFeatures: ['communication_channels.connect_user_channel'] }),
      })
      await expect(deleteChannelCommand.authorizeReplay!({ operation: 'undo', input: personalLog.commandPayload as never, ctx: noCalendarFeatureCtx, logEntry: personalLog })).rejects.toMatchObject({ status: 403 })

      // (b) Org-scoped shared channel admin_delete with selectedId !== home orgId, wrong org, and cross-tenant
      const sharedOrgEm = createMockEm({
        channel: { id: CHANNEL_ID, tenantId: TENANT_A, organizationId: ORG_B, userId: null, channelType: 'email' },
      })
      const adminOrgLog: CommandUndoLogEntry = {
        resourceId: CHANNEL_ID,
        tenantId: TENANT_A,
        organizationId: ORG_B,
        actorUserId: OTHER_ADMIN_ID,
        commandPayload: {
          undo: { channelId: CHANNEL_ID, tenantId: TENANT_A },
          __redoInput: { channelId: CHANNEL_ID, scope: { tenantId: TENANT_A, organizationId: ORG_B } },
        },
      }
      const multiOrgAdminCtx = createCtx({
        userId: OTHER_ADMIN_ID,
        orgId: ORG_A,
        allowedIds: [ORG_A, ORG_B],
        em: sharedOrgEm,
        rbacService: createRbacService({ grantedFeatures: ['communication_channels.admin'] }),
      })
      multiOrgAdminCtx.selectedOrganizationId = ORG_B
      multiOrgAdminCtx.organizationScope = { tenantId: TENANT_A, selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_A, ORG_B] }
      await expect(adminDeleteChannelCommand.authorizeReplay!({ operation: 'undo', input: adminOrgLog.commandPayload as never, ctx: multiOrgAdminCtx, logEntry: adminOrgLog })).resolves.toBeUndefined()

      const wrongOrgAdminCtx = createCtx({
        userId: OTHER_ADMIN_ID,
        orgId: ORG_A,
        allowedIds: [ORG_A],
        em: sharedOrgEm,
        rbacService: createRbacService({ grantedFeatures: ['communication_channels.admin'] }),
      })
      await expect(adminDeleteChannelCommand.authorizeReplay!({ operation: 'undo', input: adminOrgLog.commandPayload as never, ctx: wrongOrgAdminCtx, logEntry: adminOrgLog })).rejects.toMatchObject({ status: 403 })

      const wrongTenantAdminCtx = createCtx({
        userId: OTHER_ADMIN_ID,
        tenantId: TENANT_B,
        orgId: ORG_B,
        allowedIds: [ORG_B],
        em: sharedOrgEm,
        rbacService: createRbacService({ grantedFeatures: ['communication_channels.admin'] }),
      })
      await expect(adminDeleteChannelCommand.authorizeReplay!({ operation: 'undo', input: adminOrgLog.commandPayload as never, ctx: wrongTenantAdminCtx, logEntry: adminOrgLog })).rejects.toMatchObject({ status: 403 })

      // (c) Tenant-wide (organizationId: null) reassign denied for org-restricted assign holder and allowed for unrestricted assign holder
      const tenantWideReassignEm = createMockEm({
        mapping: { id: MAPPING_ID, channelId: CHANNEL_ID, messageThreadId: THREAD_ID, tenantId: TENANT_A, organizationId: null },
        channel: { id: CHANNEL_ID, tenantId: TENANT_A, organizationId: null, userId: null, channelType: 'email' },
      })
      const tenantWideReassignLog: CommandUndoLogEntry = {
        resourceId: CONVERSATION_ID,
        tenantId: TENANT_A,
        organizationId: null,
        actorUserId: OTHER_ADMIN_ID,
        commandPayload: {
          undo: {
            threadMappingId: MAPPING_ID,
            conversationId: CONVERSATION_ID,
            tenantId: TENANT_A,
            previousAssignedUserId: null,
            newAssignedUserId: OWNER_ID,
            mailbox: {
              channelId: CHANNEL_ID,
              messageThreadId: THREAD_ID,
              organizationId: null,
              assignments: [{
                threadMappingId: MAPPING_ID,
                conversationId: CONVERSATION_ID,
                previousMappingAssignedUserId: null,
                previousConversationAssignedUserId: null,
              }],
            },
          },
          __redoInput: { threadId: THREAD_ID, assignedUserId: OWNER_ID, scope: { tenantId: TENANT_A, organizationId: null } },
        },
      }
      const restrictedAssignCtx = createCtx({
        userId: OTHER_ADMIN_ID,
        orgId: ORG_A,
        allowedIds: [ORG_A],
        em: tenantWideReassignEm,
        rbacService: createRbacService({ grantedFeatures: ['communication_channels.assign'], unrestricted: false }),
      })
      expect((await evaluateCommandReplayAuthorization({ handler: reassignConversationCommand as never, operation: 'undo', logEntry: tenantWideReassignLog, ctx: restrictedAssignCtx, em: tenantWideReassignEm })).allowed).toBe(false)
      await expect(reassignConversationCommand.authorizeReplay!({ operation: 'undo', input: tenantWideReassignLog.commandPayload as never, ctx: restrictedAssignCtx, logEntry: tenantWideReassignLog })).rejects.toMatchObject({ status: 404 })

      const unrestrictedAssignCtx = createCtx({
        userId: OTHER_ADMIN_ID,
        orgId: null,
        allowedIds: null,
        em: tenantWideReassignEm,
        rbacService: createRbacService({ grantedFeatures: ['communication_channels.assign'], unrestricted: true }),
      })
      expect((await evaluateCommandReplayAuthorization({ handler: reassignConversationCommand as never, operation: 'undo', logEntry: tenantWideReassignLog, ctx: unrestrictedAssignCtx, em: tenantWideReassignEm })).allowed).toBe(true)
      await expect(reassignConversationCommand.authorizeReplay!({ operation: 'undo', input: tenantWideReassignLog.commandPayload as never, ctx: unrestrictedAssignCtx, logEntry: tenantWideReassignLog })).resolves.toBeUndefined()

      // (d) selectionRejected, stale isSuperAdmin with restricted allowedIds, and tenant-less superadmin denials
      const rejectedCtx = createCtx({
        userId: OTHER_ADMIN_ID,
        orgId: null,
        allowedIds: null,
        em: tenantWideReassignEm,
        rbacService: createRbacService({ grantedFeatures: ['communication_channels.assign'], unrestricted: true }),
      })
      rejectedCtx.organizationScope = { tenantId: TENANT_A, selectedId: null, filterIds: null, allowedIds: null, selectionRejected: true }
      await expect(reassignConversationCommand.authorizeReplay!({ operation: 'undo', input: tenantWideReassignLog.commandPayload as never, ctx: rejectedCtx, logEntry: tenantWideReassignLog })).rejects.toMatchObject({ status: 404 })

      const staleSuperAdminCtx = createCtx({
        userId: OTHER_ADMIN_ID,
        orgId: ORG_A,
        allowedIds: [ORG_A],
        em: tenantWideReassignEm,
        rbacService: createRbacService({ grantedFeatures: ['communication_channels.assign'], unrestricted: false }),
      })
      staleSuperAdminCtx.auth = { ...staleSuperAdminCtx.auth!, isSuperAdmin: true }
      await expect(reassignConversationCommand.authorizeReplay!({ operation: 'undo', input: tenantWideReassignLog.commandPayload as never, ctx: staleSuperAdminCtx, logEntry: tenantWideReassignLog })).rejects.toMatchObject({ status: 404 })

      const tenantLessSuperAdminCtx = createCtx({
        userId: OTHER_ADMIN_ID,
        tenantId: null,
        orgId: null,
        allowedIds: null,
        em: tenantWideReassignEm,
        rbacService: createRbacService({ grantedFeatures: ['communication_channels.assign'], unrestricted: true }),
      })
      tenantLessSuperAdminCtx.auth = { ...tenantLessSuperAdminCtx.auth!, isSuperAdmin: true }
      await expect(reassignConversationCommand.authorizeReplay!({ operation: 'undo', input: tenantWideReassignLog.commandPayload as never, ctx: tenantLessSuperAdminCtx, logEntry: tenantWideReassignLog })).rejects.toMatchObject({ status: 404 })
    })

    it('allows pure systemActor (ctx.systemActor === true && !ctx.auth) across all communication_channels authorizeReplay hooks', async () => {
      const systemCtx = {
        container: { resolve: () => { throw new Error('should not resolve container for systemActor') } },
        auth: null,
        systemActor: true,
        organizationScope: null,
        selectedOrganizationId: null,
        organizationIds: null,
      } as unknown as CommandRuntimeContext
      const logEntry: CommandUndoLogEntry = {
        resourceId: CHANNEL_ID,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        commandPayload: {},
      }
      await expect(adminDeleteChannelCommand.authorizeReplay!({ operation: 'undo', input: {} as never, ctx: systemCtx, logEntry })).resolves.toBeUndefined()
      await expect(deleteChannelCommand.authorizeReplay!({ operation: 'undo', input: {} as never, ctx: systemCtx, logEntry })).resolves.toBeUndefined()
      await expect(disconnectChannelCommand.authorizeReplay!({ operation: 'undo', input: {} as never, ctx: systemCtx, logEntry })).resolves.toBeUndefined()
      await expect(reassignConversationCommand.authorizeReplay!({ operation: 'undo', input: {} as never, ctx: systemCtx, logEntry })).resolves.toBeUndefined()
    })
  })
})
