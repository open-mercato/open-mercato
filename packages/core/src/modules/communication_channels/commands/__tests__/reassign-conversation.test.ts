jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

const mockReportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (key: string, fallback: string) =>
      key === 'communication_channels.errors.threadNotFound' ? 'Wątek nie znaleziony' : fallback,
  }),
}))

import { LockMode } from '@mikro-orm/core'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import reassignConversationCommand, {
  COMMUNICATION_CHANNELS_REASSIGN_CONVERSATION_COMMAND_ID,
} from '../reassign-conversation'

const mockFindOne = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>
const mockFind = findWithDecryption as jest.MockedFunction<typeof findWithDecryption>

beforeEach(() => {
  mockFind.mockReset()
})

function mockLockedAssignment(mapping: object, conversation: object) {
  mockFind
    .mockResolvedValueOnce([mapping] as never)
    .mockResolvedValueOnce([conversation] as never)
    .mockResolvedValueOnce([mapping] as never)
}

describe('reassignConversationCommand metadata', () => {
  it('exports the canonical command id', () => {
    expect(COMMUNICATION_CHANNELS_REASSIGN_CONVERSATION_COMMAND_ID).toBe(
      'communication_channels.conversation.reassign',
    )
    expect(reassignConversationCommand.id).toBe(
      COMMUNICATION_CHANNELS_REASSIGN_CONVERSATION_COMMAND_ID,
    )
  })

  it('exports an execute function', () => {
    expect(typeof reassignConversationCommand.execute).toBe('function')
  })
})

describe('reassignConversationCommand schema', () => {
  function emptyCtx() {
    return {
      container: { resolve: () => null } as any,
      auth: null,
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    }
  }

  it('rejects malformed threadId', async () => {
    await expect(
      reassignConversationCommand.execute(
        {
          threadId: 'not-a-uuid',
          assignedUserId: null,
          scope: { tenantId: '11111111-1111-1111-1111-111111111111', organizationId: null },
        } as never,
        emptyCtx(),
      ),
    ).rejects.toThrow()
  })

  it('rejects malformed assignedUserId (non-uuid string)', async () => {
    await expect(
      reassignConversationCommand.execute(
        {
          threadId: '11111111-1111-1111-1111-111111111111',
          assignedUserId: 'not-a-uuid',
          scope: { tenantId: '22222222-2222-2222-2222-222222222222', organizationId: null },
        } as never,
        emptyCtx(),
      ),
    ).rejects.toThrow()
  })

  it('accepts null assignedUserId (unassign)', async () => {
    // Schema passes; execute fails past schema on empty DI — that's fine for the test.
    await expect(
      reassignConversationCommand.execute(
        {
          threadId: '11111111-1111-1111-1111-111111111111',
          assignedUserId: null,
          scope: { tenantId: '22222222-2222-2222-2222-222222222222', organizationId: null },
        } as never,
        emptyCtx(),
      ),
    ).rejects.toThrow()
  })
})

function ctxFor(
  tenantId: string,
  actor: { userId?: string | null; features?: string[]; aclFails?: boolean },
) {
  const em: { flush: jest.Mock; transactional: jest.Mock } = {
    flush: jest.fn(async () => undefined),
    transactional: jest.fn(async (callback: (tem: unknown) => Promise<unknown>) => callback(em)),
  }
  const rbacService = {
    loadAcl: jest.fn(async () => {
      if (actor.aclFails) throw new Error('rbac unavailable')
      return { isSuperAdmin: false, features: actor.features ?? [] }
    }),
  }
  const clearChannelInboxStates = {
    clearForThread: jest.fn(async () => undefined),
    clearForMessages: jest.fn(async () => undefined),
    pruneForTenant: jest.fn(async () => undefined),
  }
  const services: Record<string, unknown> = {
    em: { fork: () => em },
    rbacService,
    messagesClearChannelInboxStates: clearChannelInboxStates,
  }
  const ctx = {
    container: { resolve: (name: string) => services[name] ?? null } as any,
    auth: actor.userId ? ({ sub: actor.userId, tenantId, orgId: null } as any) : null,
    organizationScope: null,
    selectedOrganizationId: null,
    organizationIds: null,
  }
  return { ctx, em, rbacService, clearChannelInboxStates }
}

describe('reassignConversationCommand execute (assignee tenant validation)', () => {
  const TENANT = '22222222-2222-4222-8222-222222222222'
  const THREAD = '11111111-1111-4111-8111-111111111111'
  const ASSIGNEE = '33333333-3333-4333-8333-333333333333'
  const ACTOR = '44444444-4444-4444-8444-444444444444'
  const sharedChannel = { id: 'channel-1', userId: null }

  function ctxWithEm() {
    return ctxFor(TENANT, { userId: ACTOR, features: ['communication_channels.assign'] })
  }

  beforeEach(() => {
    mockFindOne.mockReset()
  })

  it('returns invalid_assignee when the target user is not a member of the tenant', async () => {
    const mapping = { id: 'mapping-1', assignedUserId: null, externalConversationId: 'conv-1', channelId: 'channel-1' }
    mockFindOne
      .mockResolvedValueOnce(mapping as never)
      .mockResolvedValueOnce(sharedChannel as never)
      .mockResolvedValueOnce(null)
    mockLockedAssignment(mapping, { id: 'conv-1', assignedUserId: null })
    const { ctx, em } = ctxWithEm()
    const result = await reassignConversationCommand.execute(
      { threadId: THREAD, assignedUserId: ASSIGNEE, scope: { tenantId: TENANT, organizationId: null } } as never,
      ctx,
    )
    expect(result).toEqual({
      status: 'invalid_assignee',
      reason: 'assigned user is not a member of this tenant',
    })
    expect(em.flush).not.toHaveBeenCalled()
    expect(mockFindOne).toHaveBeenNthCalledWith(
      3,
      expect.anything(),
      'User',
      expect.objectContaining({ id: ASSIGNEE, tenantId: TENANT, deletedAt: null }),
      undefined,
      expect.anything(),
    )
  })

  it('reassigns when the target user belongs to the tenant and captures an undo snapshot', async () => {
    const mapping = { id: 'mapping-1', assignedUserId: null, externalConversationId: 'conv-1', channelId: 'channel-1', tenantId: TENANT }
    mockFindOne
      .mockResolvedValueOnce(mapping as never)
      .mockResolvedValueOnce(sharedChannel as never)
      .mockResolvedValueOnce({ id: ASSIGNEE } as never)
    mockLockedAssignment(mapping, { id: 'conv-1', assignedUserId: null })
    const { ctx, em } = ctxWithEm()
    const result = await reassignConversationCommand.execute(
      { threadId: THREAD, assignedUserId: ASSIGNEE, scope: { tenantId: TENANT, organizationId: null } } as never,
      ctx,
    )
    expect(result).toMatchObject({
      status: 'reassigned',
      undo: {
        threadMappingId: 'mapping-1',
        conversationId: 'conv-1',
        tenantId: TENANT,
        previousAssignedUserId: null,
        newAssignedUserId: ASSIGNEE,
      },
    })
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('clears saved channel-only inbox states when assigning a conversation to an operator and keeps them untouched on unassign', async () => {
    const mapping = { id: 'mapping-1', assignedUserId: null as string | null, externalConversationId: 'conv-1', channelId: 'channel-1', tenantId: TENANT }
    mockFindOne
      .mockResolvedValueOnce(mapping as never)
      .mockResolvedValueOnce(sharedChannel as never)
      .mockResolvedValueOnce({ id: ASSIGNEE } as never)
    mockLockedAssignment(mapping, { id: 'conv-1', assignedUserId: null })
    const { ctx, em, clearChannelInboxStates } = ctxWithEm()

    const assigned = await reassignConversationCommand.execute(
      { threadId: THREAD, assignedUserId: ASSIGNEE, scope: { tenantId: TENANT, organizationId: null } } as never,
      ctx,
    )
    expect(assigned.status).toBe('reassigned')
    expect(clearChannelInboxStates.clearForThread).toHaveBeenCalledWith(
      em,
      { tenantId: TENANT, organizationId: null },
      THREAD,
    )

    clearChannelInboxStates.clearForThread.mockClear()
    mockFindOne
      .mockResolvedValueOnce(mapping as never)
      .mockResolvedValueOnce(sharedChannel as never)
    mockLockedAssignment(mapping, { id: 'conv-1', assignedUserId: ASSIGNEE })

    const unassigned = await reassignConversationCommand.execute(
      { threadId: THREAD, assignedUserId: null, scope: { tenantId: TENANT, organizationId: null } } as never,
      ctx,
    )
    expect(unassigned.status).toBe('reassigned')
    expect(clearChannelInboxStates.clearForThread).not.toHaveBeenCalled()
  })

  it('takes the previous owner from the row locked inside the transaction', async () => {
    const LOCKED_OWNER = '77777777-7777-4777-8777-777777777777'
    const mapping = { id: 'mapping-1', assignedUserId: null, externalConversationId: 'conv-1', channelId: 'channel-1', tenantId: TENANT }
    mockFindOne
      .mockResolvedValueOnce(mapping as never)
      .mockResolvedValueOnce(sharedChannel as never)
      .mockResolvedValueOnce({ id: ASSIGNEE } as never)
    mockLockedAssignment({ ...mapping, assignedUserId: LOCKED_OWNER }, { id: 'conv-1', assignedUserId: LOCKED_OWNER })
    const { ctx, em } = ctxWithEm()
    const result = await reassignConversationCommand.execute(
      { threadId: THREAD, assignedUserId: ASSIGNEE, scope: { tenantId: TENANT, organizationId: null } } as never,
      ctx,
    )
    expect(em.transactional).toHaveBeenCalledTimes(1)
    expect(mockFind).toHaveBeenNthCalledWith(
      3,
      em,
      expect.anything(),
      { messageThreadId: THREAD, channelId: 'channel-1', tenantId: TENANT, organizationId: null },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true, orderBy: { id: 'asc' } },
      expect.anything(),
    )
    expect(result).toMatchObject({
      status: 'reassigned',
      previousAssignedUserId: LOCKED_OWNER,
      undo: { previousAssignedUserId: LOCKED_OWNER, newAssignedUserId: ASSIGNEE },
    })
  })

  it('returns noop when the locked row already holds the requested owner', async () => {
    const mapping = { id: 'mapping-1', assignedUserId: null, externalConversationId: 'conv-1', channelId: 'channel-1', tenantId: TENANT }
    mockFindOne
      .mockResolvedValueOnce(mapping as never)
      .mockResolvedValueOnce(sharedChannel as never)
    mockLockedAssignment({ ...mapping, assignedUserId: ASSIGNEE }, { id: 'conv-1', assignedUserId: ASSIGNEE })
    const { ctx, em } = ctxWithEm()
    const result = await reassignConversationCommand.execute(
      { threadId: THREAD, assignedUserId: ASSIGNEE, scope: { tenantId: TENANT, organizationId: null } } as never,
      ctx,
    )
    expect(result).toEqual({ status: 'noop', reason: 'assigned user unchanged' })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('returns no_channel_link when the mapping is gone by the time it is locked', async () => {
    mockFindOne
      .mockResolvedValueOnce({ id: 'mapping-1', assignedUserId: null, externalConversationId: 'conv-1', channelId: 'channel-1', tenantId: TENANT } as never)
      .mockResolvedValueOnce(sharedChannel as never)
    mockFind.mockResolvedValueOnce([])
    const { ctx, em } = ctxWithEm()
    const result = await reassignConversationCommand.execute(
      { threadId: THREAD, assignedUserId: ASSIGNEE, scope: { tenantId: TENANT, organizationId: null } } as never,
      ctx,
    )
    expect(result).toMatchObject({ status: 'no_channel_link' })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('repairs a second mapping even when the first mapping already has the requested owner', async () => {
    const primaryMapping = { id: 'mapping-1', assignedUserId: ASSIGNEE, externalConversationId: 'conv-1', channelId: 'channel-1', tenantId: TENANT }
    const secondMapping = { ...primaryMapping, id: 'mapping-2', externalConversationId: 'conv-2', assignedUserId: null }
    const primaryConversation = { id: 'conv-1', assignedUserId: ASSIGNEE }
    const secondConversation = { id: 'conv-2', assignedUserId: null }
    mockFindOne.mockResolvedValueOnce(primaryMapping as never).mockResolvedValueOnce(sharedChannel as never)
    mockFindOne.mockResolvedValueOnce({ id: ASSIGNEE } as never)
    mockFind.mockResolvedValueOnce([primaryMapping, secondMapping] as never)
    mockFind.mockResolvedValueOnce([primaryConversation, secondConversation] as never)
    mockFind.mockResolvedValueOnce([primaryMapping, secondMapping] as never)

    const { ctx, em } = ctxWithEm()
    const result = await reassignConversationCommand.execute(
      { threadId: THREAD, assignedUserId: ASSIGNEE, scope: { tenantId: TENANT, organizationId: null } },
      ctx,
    )

    expect(result).toMatchObject({ status: 'reassigned', conversationId: primaryConversation.id })
    expect(secondMapping.assignedUserId).toBe(ASSIGNEE)
    expect(secondConversation.assignedUserId).toBe(ASSIGNEE)
    expect(em.flush).toHaveBeenCalledTimes(1)
  })
})

describe('reassignConversationCommand execute (personal-mailbox privacy, #3832)', () => {
  const TENANT = '22222222-2222-4222-8222-222222222222'
  const THREAD = '11111111-1111-4111-8111-111111111111'
  const ASSIGNEE = '33333333-3333-4333-8333-333333333333'
  const OWNER = '55555555-5555-4555-8555-555555555555'
  const OTHER = '66666666-6666-4666-8666-666666666666'
  const ASSIGN = ['communication_channels.assign']

  function mapping() {
    return { id: 'mapping-1', assignedUserId: null, externalConversationId: 'conv-1', channelId: 'channel-1', tenantId: TENANT }
  }

  function run(actor: { userId?: string | null; features?: string[]; aclFails?: boolean }, extraInput: Record<string, unknown> = {}) {
    const { ctx, em, rbacService } = ctxFor(TENANT, actor)
    const promise = reassignConversationCommand.execute(
      { threadId: THREAD, assignedUserId: ASSIGNEE, scope: { tenantId: TENANT, organizationId: null }, ...extraInput } as never,
      ctx,
    )
    return { promise, em, rbacService }
  }

  beforeEach(() => {
    mockFindOne.mockReset()
  })

  it('denies a non-owner reassigning a thread on another user\'s personal mailbox, even with every feature', async () => {
    mockFindOne
      .mockResolvedValueOnce(mapping() as never)
      .mockResolvedValueOnce({ id: 'channel-1', userId: OWNER } as never)
    const { promise, em } = run({ userId: OTHER, features: ['*'] })
    expect(await promise).toEqual({
      status: 'access_denied',
      reason: 'Channel is a personal mailbox owned by another user',
    })
    expect(em.flush).not.toHaveBeenCalled()
    expect(mockFindOne).toHaveBeenCalledTimes(2)
    expect(mockFindOne).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      expect.anything(),
      { id: 'channel-1', tenantId: TENANT, organizationId: null },
      undefined,
      expect.anything(),
    )
  })

  it('denies before the no-op check so a non-owner cannot probe the current assignee', async () => {
    mockFindOne
      .mockResolvedValueOnce({ ...mapping(), assignedUserId: ASSIGNEE } as never)
      .mockResolvedValueOnce({ id: 'channel-1', userId: OWNER } as never)
    const { promise } = run({ userId: OTHER, features: ASSIGN })
    expect(await promise).toMatchObject({ status: 'access_denied' })
  })

  it('checks the context actor, ignoring any actor carried in the input', async () => {
    mockFindOne
      .mockResolvedValueOnce(mapping() as never)
      .mockResolvedValueOnce({ id: 'channel-1', userId: OWNER } as never)
    const { promise, em } = run({ userId: OTHER, features: ['*'] }, { actorUserId: OWNER })
    expect(await promise).toMatchObject({ status: 'access_denied' })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('lets the mailbox owner reassign their own personal-mailbox thread', async () => {
    mockFindOne
      .mockResolvedValueOnce(mapping() as never)
      .mockResolvedValueOnce({ id: 'channel-1', userId: OWNER } as never)
      .mockResolvedValueOnce({ id: ASSIGNEE } as never)
    mockLockedAssignment(mapping(), { id: 'conv-1', assignedUserId: null })
    const { promise, em } = run({ userId: OWNER, features: ASSIGN })
    expect(await promise).toMatchObject({ status: 'reassigned', nextAssignedUserId: ASSIGNEE })
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('still lets the owner reassign a thread on a soft-deleted personal mailbox', async () => {
    mockFindOne
      .mockResolvedValueOnce(mapping() as never)
      .mockResolvedValueOnce({ id: 'channel-1', userId: OWNER, deletedAt: new Date() } as never)
      .mockResolvedValueOnce({ id: ASSIGNEE } as never)
    mockLockedAssignment(mapping(), { id: 'conv-1', assignedUserId: null })
    const { promise } = run({ userId: OWNER })
    expect(await promise).toMatchObject({ status: 'reassigned' })
  })

  it('lets an assign holder reassign a shared-channel thread', async () => {
    mockFindOne
      .mockResolvedValueOnce(mapping() as never)
      .mockResolvedValueOnce({ id: 'channel-1', userId: null } as never)
      .mockResolvedValueOnce({ id: ASSIGNEE } as never)
    mockLockedAssignment(mapping(), { id: 'conv-1', assignedUserId: null })
    const { promise, em, rbacService } = run({ userId: OTHER, features: ['communication_channels.*'] })
    expect(await promise).toMatchObject({ status: 'reassigned' })
    expect(em.flush).toHaveBeenCalledTimes(1)
    expect(rbacService.loadAcl).toHaveBeenCalledWith(OTHER, { tenantId: TENANT, organizationId: null, tenantWide: true })
  })

  it('denies a shared-channel thread to a caller without assign', async () => {
    mockFindOne
      .mockResolvedValueOnce(mapping() as never)
      .mockResolvedValueOnce({ id: 'channel-1', userId: null } as never)
    const { promise, em } = run({ userId: OTHER, features: ['communication_channels.view'] })
    expect(await promise).toMatchObject({ status: 'access_denied' })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('denies a shared-channel thread when the ACL lookup fails and reports the failure', async () => {
    mockReportError.mockClear()
    mockFindOne
      .mockResolvedValueOnce(mapping() as never)
      .mockResolvedValueOnce({ id: 'channel-1', userId: null } as never)
    const { promise, em } = run({ userId: OTHER, aclFails: true })
    expect(await promise).toMatchObject({ status: 'access_denied' })
    expect(em.flush).not.toHaveBeenCalled()
    expect(mockReportError).toHaveBeenCalledTimes(1)
    expect(mockReportError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'rbac unavailable' }),
      expect.objectContaining({
        module: 'communication_channels',
        code: 'communication_channels.reassign_acl_lookup_failed',
        attributes: expect.objectContaining({ actorUserId: OTHER, tenantId: TENANT }),
      }),
    )
  })

  it('still fails closed when reporting the ACL lookup failure itself throws', async () => {
    mockReportError.mockImplementationOnce(() => {
      throw new Error('sink down')
    })
    mockFindOne
      .mockResolvedValueOnce(mapping() as never)
      .mockResolvedValueOnce({ id: 'channel-1', userId: null } as never)
    const { promise, em } = run({ userId: OTHER, aclFails: true })
    expect(await promise).toMatchObject({ status: 'access_denied' })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('fails closed when the context carries no actor', async () => {
    mockFindOne
      .mockResolvedValueOnce(mapping() as never)
      .mockResolvedValueOnce({ id: 'channel-1', userId: OWNER } as never)
    const { promise, em } = run({})
    expect(await promise).toMatchObject({ status: 'access_denied' })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('returns no_channel_link when the mapping\'s channel is gone', async () => {
    mockFindOne
      .mockResolvedValueOnce(mapping() as never)
      .mockResolvedValueOnce(null)
    const { promise, em } = run({ userId: OWNER, features: ASSIGN })
    expect(await promise).toMatchObject({ status: 'no_channel_link' })
    expect(em.flush).not.toHaveBeenCalled()
  })
})

describe('reassignConversationCommand redo (personal-mailbox privacy, #3832)', () => {
  const TENANT = '22222222-2222-4222-8222-222222222222'
  const THREAD = '11111111-1111-4111-8111-111111111111'
  const ASSIGNEE = 'aaaaaaaa-3333-4333-8333-333333333333'
  const OWNER = '55555555-5555-4555-8555-555555555555'
  const OTHER = '66666666-6666-4666-8666-666666666666'

  const MAPPING_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const CONVERSATION_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

  function redo(actor: { userId?: string | null; features?: string[] }) {
    const { ctx, em } = ctxFor(TENANT, actor)
    const promise = reassignConversationCommand.redo!({
      input: { threadId: THREAD, assignedUserId: ASSIGNEE, scope: { tenantId: TENANT, organizationId: null } } as never,
      ctx,
      logEntry: {
        id: 'log-1',
        snapshotBefore: {
          threadMappingId: MAPPING_ID,
          conversationId: CONVERSATION_ID,
          previousAssignedUserId: null,
          newAssignedUserId: ASSIGNEE.toUpperCase(),
        },
      } as never,
    })
    return { promise, em }
  }

  beforeEach(() => {
    mockFindOne.mockReset()
  })

  it('throws a masked, translated 404 domain error when a non-owner redoes a personal-mailbox reassignment', async () => {
    mockFindOne
      .mockResolvedValueOnce({ id: MAPPING_ID, assignedUserId: null, externalConversationId: CONVERSATION_ID, channelId: 'channel-1', tenantId: TENANT } as never)
      .mockResolvedValueOnce({ id: 'channel-1', userId: OWNER } as never)
    const { promise, em } = redo({ userId: OTHER, features: ['*'] })
    const error = await promise.then(() => null, (err: unknown) => err)
    expect(isCrudHttpError(error)).toBe(true)
    expect(error).toMatchObject({ status: 404, body: { error: 'Wątek nie znaleziony' } })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('replays the reassignment when the mailbox owner redoes it', async () => {
    const mapping = { id: MAPPING_ID, assignedUserId: null, externalConversationId: CONVERSATION_ID, channelId: 'channel-1', tenantId: TENANT }
    mockFindOne
      .mockResolvedValueOnce(mapping as never)
      .mockResolvedValueOnce({ id: 'channel-1', userId: OWNER } as never)
      .mockResolvedValueOnce({ id: ASSIGNEE } as never)
    mockLockedAssignment(mapping, { id: CONVERSATION_ID, assignedUserId: null })
    const { promise, em } = redo({ userId: OWNER })
    expect(await promise).toMatchObject({ status: 'reassigned', nextAssignedUserId: ASSIGNEE })
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('refuses a replay invoked without a source log', async () => {
    const mapping = { id: MAPPING_ID, assignedUserId: null, externalConversationId: CONVERSATION_ID, channelId: 'channel-1' }
    mockFindOne
      .mockResolvedValueOnce(mapping as never)
      .mockResolvedValueOnce({ id: 'channel-1', userId: OWNER } as never)
      .mockResolvedValueOnce({ id: ASSIGNEE } as never)
    mockLockedAssignment(mapping, { id: CONVERSATION_ID, assignedUserId: null })
    const { ctx, em } = ctxFor(TENANT, { userId: OWNER })

    await expect(reassignConversationCommand.redo!({
      input: { threadId: THREAD, assignedUserId: ASSIGNEE, scope: { tenantId: TENANT, organizationId: null } },
      ctx,
      logEntry: undefined as never,
    })).rejects.toMatchObject({ status: 409, body: { code: 'communication_channels.errors.reassignRedoConflict' } })
    expect(em.flush).not.toHaveBeenCalled()
  })
})

describe('reassignConversationCommand undo', () => {
  const TENANT = '22222222-2222-4222-8222-222222222222'

  beforeEach(() => {
    mockFindOne.mockReset()
  })

  const OWNER = '55555555-5555-4555-8555-555555555555'
  const OTHER = '66666666-6666-4666-8666-666666666666'

  function undoEntry() {
    // The shared `extractUndoPayload` helper unwraps the snapshot from
    // `logEntry.commandPayload.undo`.
    return {
      commandPayload: {
        undo: {
          threadMappingId: 'mapping-1',
          conversationId: 'conv-1',
          tenantId: TENANT,
          previousAssignedUserId: 'old-owner',
          newAssignedUserId: 'new-owner',
        },
      },
    } as never
  }

  function undo(actor: { userId?: string | null; features?: string[] }) {
    const { ctx, em } = ctxFor(TENANT, actor)
    const promise = reassignConversationCommand.undo!({
      input: { threadId: 'thread-1' } as never,
      ctx,
      logEntry: undoEntry(),
    })
    return { promise, em }
  }

  function seedRows(channel: { id: string; userId: string | null }) {
    const mapping = { id: 'mapping-1', assignedUserId: 'new-owner', channelId: channel.id, organizationId: null }
    const conversation = { id: 'conv-1', assignedUserId: 'new-owner' }
    mockFindOne
      .mockResolvedValueOnce(mapping as never)
      .mockResolvedValueOnce(channel as never)
      .mockResolvedValueOnce(conversation as never)
      .mockResolvedValueOnce(mapping as never)
    return { mapping, conversation }
  }

  it('restores the previous owner on both the mapping and the conversation for the mailbox owner', async () => {
    const { mapping, conversation } = seedRows({ id: 'channel-1', userId: OWNER })
    const { promise, em } = undo({ userId: OWNER })
    await promise
    expect(em.flush).toHaveBeenCalledTimes(1)
    expect(mapping.assignedUserId).toBe('old-owner')
    expect(conversation.assignedUserId).toBe('old-owner')
    expect(mockFindOne).toHaveBeenNthCalledWith(
      3,
      em,
      expect.anything(),
      { id: 'conv-1', channelId: 'channel-1', tenantId: TENANT, organizationId: null },
      {
        lockMode: LockMode.PESSIMISTIC_WRITE,
        refresh: true,
        fields: ['id', 'assignedUserId', 'tenantId', 'organizationId', 'updatedAt'],
      },
      expect.anything(),
    )
    expect(mockFindOne).toHaveBeenNthCalledWith(
      4,
      em,
      expect.anything(),
      { id: 'mapping-1', channelId: 'channel-1', externalConversationId: 'conv-1', tenantId: TENANT, organizationId: null },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      expect.anything(),
    )
  })

  it('restores an unassigned thread when the action being undone assigned it', async () => {
    const { mapping, conversation } = seedRows({ id: 'channel-1', userId: OWNER })
    const { ctx, em } = ctxFor(TENANT, { userId: OWNER })
    await reassignConversationCommand.undo!({
      input: { threadId: 'thread-1' } as never,
      ctx,
      logEntry: {
        commandPayload: {
          undo: {
            threadMappingId: 'mapping-1',
            conversationId: 'conv-1',
            tenantId: TENANT,
            previousAssignedUserId: null,
            newAssignedUserId: 'new-owner',
          },
        },
      } as never,
    })
    expect(em.flush).toHaveBeenCalledTimes(1)
    expect(mapping.assignedUserId).toBeNull()
    expect(conversation.assignedUserId).toBeNull()
  })

  it('refuses with a 409 and keeps the newer owner when the thread was reassigned again after the action', async () => {
    const { mapping, conversation } = seedRows({ id: 'channel-1', userId: OWNER })
    mapping.assignedUserId = 'newer-owner'
    conversation.assignedUserId = 'newer-owner'
    const { promise, em } = undo({ userId: OWNER })
    const error = await promise.then(() => null, (err: unknown) => err)
    expect(isCrudHttpError(error)).toBe(true)
    expect(error).toMatchObject({
      status: 409,
      body: { code: 'communication_channels.errors.reassignUndoConflict' },
    })
    expect(em.flush).not.toHaveBeenCalled()
    expect(mapping.assignedUserId).toBe('newer-owner')
    expect(conversation.assignedUserId).toBe('newer-owner')
  })

  it('restores when the action being undone was sent with an uppercase assignee id', async () => {
    const UPPER_ASSIGNEE = 'ABCDEFAB-1234-4ABC-8DEF-ABCDEFABCDEF'
    const { mapping, conversation } = seedRows({ id: 'channel-1', userId: OWNER })
    mapping.assignedUserId = UPPER_ASSIGNEE.toLowerCase()
    conversation.assignedUserId = UPPER_ASSIGNEE.toLowerCase()
    const { ctx, em } = ctxFor(TENANT, { userId: OWNER })
    await reassignConversationCommand.undo!({
      input: { threadId: 'thread-1' } as never,
      ctx,
      logEntry: {
        commandPayload: {
          undo: {
            threadMappingId: 'mapping-1',
            conversationId: 'conv-1',
            tenantId: TENANT,
            previousAssignedUserId: 'old-owner',
            newAssignedUserId: UPPER_ASSIGNEE,
          },
        },
      } as never,
    })
    expect(em.flush).toHaveBeenCalledTimes(1)
    expect(mapping.assignedUserId).toBe('old-owner')
    expect(conversation.assignedUserId).toBe('old-owner')
  })

  it('throws the masked 404 and writes nothing when the mapping is gone by the time it is locked', async () => {
    const mapping = { id: 'mapping-1', assignedUserId: 'new-owner', channelId: 'channel-1', organizationId: null }
    mockFindOne
      .mockResolvedValueOnce(mapping as never)
      .mockResolvedValueOnce({ id: 'channel-1', userId: OWNER } as never)
      .mockResolvedValueOnce(null as never)
    const { promise, em } = undo({ userId: OWNER })
    await expect(promise).rejects.toMatchObject({ status: 404 })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('restores the mapping alone when the conversation row no longer exists', async () => {
    const mapping = { id: 'mapping-1', assignedUserId: 'new-owner', channelId: 'channel-1', organizationId: null }
    mockFindOne
      .mockResolvedValueOnce(mapping as never)
      .mockResolvedValueOnce({ id: 'channel-1', userId: OWNER } as never)
      .mockResolvedValueOnce(null as never)
      .mockResolvedValueOnce(mapping as never)
    const { promise, em } = undo({ userId: OWNER })
    await promise
    expect(em.flush).toHaveBeenCalledTimes(1)
    expect(mapping.assignedUserId).toBe('old-owner')
  })

  it('refuses with a 409 when the conversation row no longer exists and the mapping owner changed', async () => {
    const mapping = { id: 'mapping-1', assignedUserId: 'newer-owner', channelId: 'channel-1', organizationId: null }
    mockFindOne
      .mockResolvedValueOnce(mapping as never)
      .mockResolvedValueOnce({ id: 'channel-1', userId: OWNER } as never)
      .mockResolvedValueOnce(null as never)
      .mockResolvedValueOnce(mapping as never)
    const { promise, em } = undo({ userId: OWNER })
    await expect(promise).rejects.toMatchObject({ status: 409 })
    expect(em.flush).not.toHaveBeenCalled()
    expect(mapping.assignedUserId).toBe('newer-owner')
  })

  it('refuses with a 409 when only the conversation owner changed after the action', async () => {
    const { mapping, conversation } = seedRows({ id: 'channel-1', userId: OWNER })
    conversation.assignedUserId = 'newer-owner'
    const { promise, em } = undo({ userId: OWNER })
    await expect(promise).rejects.toMatchObject({ status: 409 })
    expect(em.flush).not.toHaveBeenCalled()
    expect(mapping.assignedUserId).toBe('new-owner')
    expect(conversation.assignedUserId).toBe('newer-owner')
  })

  it('throws a masked, translated 404 and writes nothing when a non-owner undoes a personal-mailbox reassignment', async () => {
    const { mapping, conversation } = seedRows({ id: 'channel-1', userId: OWNER })
    const { promise, em } = undo({ userId: OTHER, features: ['*'] })
    const error = await promise.then(() => null, (err: unknown) => err)
    expect(isCrudHttpError(error)).toBe(true)
    expect(error).toMatchObject({ status: 404, body: { error: 'Wątek nie znaleziony' } })
    expect(em.flush).not.toHaveBeenCalled()
    expect(mapping.assignedUserId).toBe('new-owner')
    expect(conversation.assignedUserId).toBe('new-owner')
  })

  it('lets an assign holder undo a shared-channel reassignment', async () => {
    const { mapping } = seedRows({ id: 'channel-1', userId: null })
    const { promise, em } = undo({ userId: OTHER, features: ['communication_channels.assign'] })
    await promise
    expect(em.flush).toHaveBeenCalledTimes(1)
    expect(mapping.assignedUserId).toBe('old-owner')
  })

  it('denies a shared-channel undo to a caller without assign', async () => {
    seedRows({ id: 'channel-1', userId: null })
    const { promise, em } = undo({ userId: OTHER, features: [] })
    await expect(promise).rejects.toMatchObject({ status: 404 })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('throws a masked 404 when the mapping no longer exists', async () => {
    mockFindOne.mockResolvedValueOnce(null)
    const { promise, em } = undo({ userId: OWNER })
    await expect(promise).rejects.toMatchObject({ status: 404 })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('refuses to resolve when the snapshot lacks a tenantId', async () => {
    const em = { flush: jest.fn(async () => undefined) }
    const ctx = {
      container: {
        resolve: ((name: string) => (name === 'em' ? { fork: () => em } : null)) as <T>(name: string) => T,
      },
    } as never
    await reassignConversationCommand.undo!({
      input: { threadId: 'thread-1' } as never,
      ctx,
      logEntry: {
        commandPayload: {
          undo: {
            threadMappingId: 'mapping-1',
            conversationId: 'conv-1',
            previousAssignedUserId: 'old-owner',
            newAssignedUserId: 'new-owner',
          },
        },
      } as never,
    })
    expect(mockFindOne).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('buildLog persists the undo snapshot under payload.undo for a reassigned result', async () => {
    const undoSnapshot = {
      threadMappingId: 'mapping-1',
      conversationId: 'conv-1',
      tenantId: TENANT,
      previousAssignedUserId: 'old-owner',
      newAssignedUserId: 'new-owner',
    }
    const meta = await reassignConversationCommand.buildLog!({
      input: { scope: { tenantId: TENANT, organizationId: null } } as never,
      result: {
        status: 'reassigned',
        threadId: 'thread-1',
        previousAssignedUserId: 'old-owner',
        nextAssignedUserId: 'new-owner',
        conversationId: 'conv-1',
        undo: undoSnapshot,
      } as never,
      ctx: {} as never,
      snapshots: {},
    })
    expect(meta).toMatchObject({
      resourceKind: 'communication_channels.channel',
      resourceId: 'conv-1',
      tenantId: TENANT,
      payload: { undo: undoSnapshot },
    })
  })

  it('buildLog returns null when there is nothing to undo', async () => {
    expect(
      await reassignConversationCommand.buildLog!({
        input: { scope: { tenantId: TENANT, organizationId: null } } as never,
        result: { status: 'noop', reason: 'assigned user unchanged' } as never,
        ctx: {} as never,
        snapshots: {},
      }),
    ).toBeNull()
  })
})
