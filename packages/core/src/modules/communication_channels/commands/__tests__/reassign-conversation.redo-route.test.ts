/** @jest-environment node */

const mockFindOne = jest.fn()
const mockFind = jest.fn()
const mockGetAuth = jest.fn()
const mockFlush = jest.fn(async () => undefined)
const mockRbac = { userHasAllFeatures: jest.fn(), loadAcl: jest.fn() }
const mockLogs = { findById: jest.fn(), latestUndoneForActor: jest.fn(), markRedone: jest.fn() }
const mockCommandBus = { execute: jest.fn() }
const mockEm: { flush: typeof mockFlush; transactional: jest.Mock } = {
  flush: mockFlush,
  transactional: jest.fn(async (callback: (tem: unknown) => Promise<unknown>) => callback(mockEm)),
}

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOne(...args),
  findWithDecryption: (...args: unknown[]) => mockFind(...args),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuth(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => {
      if (token === 'rbacService') return mockRbac
      if (token === 'actionLogService') return mockLogs
      if (token === 'commandBus') return mockCommandBus
      if (token === 'em') return { fork: () => mockEm }
      return null
    },
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveFeatureCheckContext: jest.fn(async () => ({
    organizationId: '77777777-7777-4777-8777-777777777777',
    scope: { allowedIds: null },
  })),
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    selectedId: '77777777-7777-4777-8777-777777777777',
    filterIds: ['77777777-7777-4777-8777-777777777777'],
    allowedIds: null,
  })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback: string) => fallback,
  }),
}))

jest.mock('../../events', () => ({
  emitCommunicationChannelsEvent: jest.fn(async () => undefined),
}))

import { emitCommunicationChannelsEvent } from '../../events'
import { POST as redoRoute } from '@open-mercato/core/modules/audit_logs/api/audit-logs/actions/redo/route'
import reassignConversationCommand from '../reassign-conversation'

const TENANT = '22222222-2222-4222-8222-222222222222'
const ORG = '77777777-7777-4777-8777-777777777777'
const THREAD = '11111111-1111-4111-8111-111111111111'
const ASSIGNEE = 'aaaaaaaa-3333-4333-8333-333333333333'
const OWNER = '55555555-5555-4555-8555-555555555555'
const OTHER_ADMIN = '66666666-6666-4666-8666-666666666666'

const MAPPING_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const CONVERSATION_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const undoneLog = {
  id: 'log-undone',
  commandId: 'communication_channels.conversation.reassign',
  actorUserId: OWNER,
  tenantId: TENANT,
  organizationId: ORG,
  executionState: 'undone',
  commandPayload: {
    undo: {
      threadMappingId: MAPPING_ID,
      conversationId: CONVERSATION_ID,
      tenantId: TENANT,
      previousAssignedUserId: null,
      newAssignedUserId: ASSIGNEE,
    },
    __redoInput: {
      threadId: THREAD,
      assignedUserId: ASSIGNEE,
      scope: { tenantId: TENANT, organizationId: ORG },
    },
  },
}

function seedPersonalMailboxLookups(options: { granted: boolean; assigneeExists?: boolean }): void {
  const mapping = { id: MAPPING_ID, assignedUserId: null, externalConversationId: CONVERSATION_ID, channelId: 'channel-1', tenantId: TENANT, organizationId: ORG }
  mockFindOne
    .mockResolvedValueOnce(mapping)
    .mockResolvedValueOnce(mapping)
    .mockResolvedValueOnce({ id: 'channel-1', userId: OWNER })
  if (options.granted) {
    mockFindOne.mockResolvedValueOnce(options.assigneeExists === false ? null : { id: ASSIGNEE })
    mockFind
      .mockResolvedValueOnce([mapping])
      .mockResolvedValueOnce([{ id: CONVERSATION_ID, assignedUserId: null }])
      .mockResolvedValueOnce([mapping])
  }
}

function redoRequest(): Request {
  return new Request('http://localhost/api/audit_logs/audit-logs/actions/redo', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ logId: undoneLog.id }),
  })
}

describe('audit_logs redo of a personal-mailbox reassignment', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockFindOne.mockReset()
    mockFind.mockReset()
    mockRbac.userHasAllFeatures.mockResolvedValue(true)
    mockRbac.loadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: ['audit_logs.redo_self', 'audit_logs.redo_tenant', 'communication_channels.assign'],
      organizations: null,
    })
    mockLogs.findById.mockResolvedValue(undoneLog)
    mockLogs.latestUndoneForActor.mockResolvedValue(undoneLog)
    mockLogs.markRedone.mockResolvedValue(undefined)
    mockCommandBus.execute.mockImplementation(
      async (_commandId: string, options: { input: never; ctx: never; redoLogEntry: never }) => {
        const result = await reassignConversationCommand.redo!({
          input: options.input,
          ctx: options.ctx,
          logEntry: options.redoLogEntry,
        })
        return { result, logEntry: { id: 'log-redo', undoToken: 'redo-token', createdAt: new Date() } }
      },
    )
  })

  it('refuses a non-owner tenant redoer with a masked 404 and leaves the log undone', async () => {
    mockGetAuth.mockResolvedValue({ sub: OTHER_ADMIN, tenantId: TENANT, orgId: ORG })
    seedPersonalMailboxLookups({ granted: false })

    const res = await redoRoute(redoRequest())

    expect(res.status).toBe(404)
    await expect(res.json()).resolves.toEqual({ error: 'Thread not found' })
    expect(mockLogs.markRedone).not.toHaveBeenCalled()
    expect(mockFlush).not.toHaveBeenCalled()
  })

  it('lets the mailbox owner retry the same redo after a denied attempt', async () => {
    mockGetAuth.mockResolvedValueOnce({ sub: OTHER_ADMIN, tenantId: TENANT, orgId: ORG })
    seedPersonalMailboxLookups({ granted: false })
    expect((await redoRoute(redoRequest())).status).toBe(404)

    mockGetAuth.mockResolvedValueOnce({ sub: OWNER, tenantId: TENANT, orgId: ORG })
    seedPersonalMailboxLookups({ granted: true })
    const res = await redoRoute(redoRequest())

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({ ok: true, logId: 'log-redo', undoToken: 'redo-token' })
    expect(mockLogs.markRedone).toHaveBeenCalledTimes(1)
    expect(mockLogs.markRedone).toHaveBeenCalledWith(undoneLog.id)
    expect(mockFlush).toHaveBeenCalledTimes(1)
    expect(emitCommunicationChannelsEvent).toHaveBeenCalledTimes(1)
    expect(emitCommunicationChannelsEvent).toHaveBeenCalledWith(
      'communication_channels.conversation.reassigned',
      {
        channelId: 'channel-1', conversationId: CONVERSATION_ID, messageThreadId: THREAD,
        previousAssignedUserId: null, assignedUserId: ASSIGNEE, tenantId: TENANT, organizationId: ORG,
      },
      { persistent: true, tenantId: TENANT, organizationId: ORG },
    )
  })

  it.each([
    { mappingOwner: OTHER_ADMIN, conversationOwner: OTHER_ADMIN },
    { mappingOwner: ASSIGNEE, conversationOwner: ASSIGNEE },
    { mappingOwner: null, conversationOwner: OTHER_ADMIN },
  ])('returns 409 and leaves the log undone when the locked owners are $mappingOwner and $conversationOwner', async ({ mappingOwner, conversationOwner }) => {
    mockGetAuth.mockResolvedValue({ sub: OWNER, tenantId: TENANT, orgId: ORG })
    const mapping = { id: MAPPING_ID, assignedUserId: mappingOwner, externalConversationId: CONVERSATION_ID, channelId: 'channel-1', tenantId: TENANT, organizationId: ORG }
    const conversation = { id: CONVERSATION_ID, assignedUserId: conversationOwner }
    mockFindOne
      .mockResolvedValueOnce({ ...mapping, assignedUserId: null })
      .mockResolvedValueOnce({ ...mapping, assignedUserId: null })
      .mockResolvedValueOnce({ id: 'channel-1', userId: OWNER })
      .mockResolvedValueOnce({ id: ASSIGNEE })
    mockFind
      .mockResolvedValueOnce([mapping])
      .mockResolvedValueOnce([conversation])
      .mockResolvedValueOnce([mapping])

    const res = await redoRoute(redoRequest())

    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toMatchObject({ code: 'communication_channels.errors.reassignRedoConflict' })
    expect(mockLogs.markRedone).not.toHaveBeenCalled()
    expect(mockFlush).not.toHaveBeenCalled()
    expect(emitCommunicationChannelsEvent).not.toHaveBeenCalled()
    expect(mapping.assignedUserId).toBe(mappingOwner)
    expect(conversation.assignedUserId).toBe(conversationOwner)
  })

  it.each([
    { description: 'a missing snapshot', undo: undefined },
    { description: 'a snapshot without the restored owner', undo: { threadMappingId: MAPPING_ID, conversationId: CONVERSATION_ID } },
    { description: 'a snapshot with an invalid owner', undo: { ...undoneLog.commandPayload.undo, previousAssignedUserId: '' } },
    { description: 'a missing destination', undo: { ...undoneLog.commandPayload.undo, newAssignedUserId: undefined } },
    { description: 'an owner outside an incomplete nested snapshot', undo: {
      previousAssignedUserId: OTHER_ADMIN, undo: { threadMappingId: MAPPING_ID, conversationId: CONVERSATION_ID },
    } },
  ])('refuses redo with $description', async ({ undo }) => {
    mockGetAuth.mockResolvedValue({ sub: OWNER, tenantId: TENANT, orgId: ORG })
    mockLogs.findById.mockResolvedValue({
      ...undoneLog,
      commandPayload: { ...undoneLog.commandPayload, undo },
    })
    seedPersonalMailboxLookups({ granted: true })

    const res = await redoRoute(redoRequest())

    expect(res.status).toBe(409)
    expect(mockLogs.markRedone).not.toHaveBeenCalled()
    expect(mockFlush).not.toHaveBeenCalled()
  })

  it.each([OTHER_ADMIN, null])('rejects a replay target changed to %s', async (assignedUserId) => {
    mockGetAuth.mockResolvedValue({ sub: OWNER, tenantId: TENANT, orgId: ORG })
    mockLogs.findById.mockResolvedValue({
      ...undoneLog,
      commandPayload: {
        ...undoneLog.commandPayload,
        __redoInput: { ...undoneLog.commandPayload.__redoInput, assignedUserId },
      },
    })
    seedPersonalMailboxLookups({ granted: true })

    const res = await redoRoute(redoRequest())

    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toMatchObject({ code: 'communication_channels.errors.reassignRedoConflict' })
    expect(mockLogs.markRedone).not.toHaveBeenCalled()
    expect(mockFlush).not.toHaveBeenCalled()
    expect(emitCommunicationChannelsEvent).not.toHaveBeenCalled()
  })

  it.each([
    { tenantId: OTHER_ADMIN, organizationId: ORG },
    { tenantId: TENANT, organizationId: null },
  ])('masks replay outside the recorded scope before any mailbox lookup', async (scope) => {
    mockGetAuth.mockResolvedValue({ sub: OWNER, tenantId: TENANT, orgId: ORG })
    mockLogs.findById.mockResolvedValue({
      ...undoneLog,
      commandPayload: {
        ...undoneLog.commandPayload,
        __redoInput: { ...undoneLog.commandPayload.__redoInput, scope },
      },
    })
    seedPersonalMailboxLookups({ granted: true })

    const res = await redoRoute(redoRequest())

    expect(res.status).toBe(404)
    await expect(res.json()).resolves.toEqual({ error: 'Thread not found' })
    expect(mockFindOne).not.toHaveBeenCalled()
    expect(mockLogs.markRedone).not.toHaveBeenCalled()
    expect(emitCommunicationChannelsEvent).not.toHaveBeenCalled()
  })

  it('keeps the log undone if the original redo assignee no longer exists', async () => {
    mockGetAuth.mockResolvedValue({ sub: OWNER, tenantId: TENANT, orgId: ORG })
    seedPersonalMailboxLookups({ granted: true, assigneeExists: false })

    const res = await redoRoute(redoRequest())

    expect(res.status).toBe(409)
    expect(mockLogs.markRedone).not.toHaveBeenCalled()
    expect(mockFlush).not.toHaveBeenCalled()
  })

  it('keeps the log undone if the thread is no longer linked', async () => {
    mockGetAuth.mockResolvedValue({ sub: OWNER, tenantId: TENANT, orgId: ORG })
    mockFindOne.mockResolvedValueOnce(null).mockResolvedValueOnce(null)

    const res = await redoRoute(redoRequest())

    expect(res.status).toBe(404)
    expect(mockLogs.markRedone).not.toHaveBeenCalled()
    expect(mockFlush).not.toHaveBeenCalled()
  })
})
