/** @jest-environment node */

import { DELETE as deleteChannel } from '../api/delete/channels/[id]/route'
import { DELETE as adminDeleteChannel } from '../api/delete/admin/channels/[id]/route'
import { POST as setPrimary } from '../api/post/channels/[id]/set-primary/route'
import { POST as pollNow } from '../api/post/channels/[id]/poll-now/route'
import { POST as testSend } from '../api/post/channels/[id]/test-send/route'
import { POST as importHistory } from '../api/post/channels/[id]/import-history/route'
import { POST as disconnectChannel } from '../api/post/channels/[id]/disconnect/route'
import { POST as pushRegisterRoute } from '../api/post/channels/[id]/push/register/route'
import { POST as connectCredentials } from '../api/post/channels/connect/credentials/route'
import { POST as connectTenantCredentials } from '../api/post/channels/connect/tenant-credentials/route'
import { PUT as setVisibility } from '../api/put/channels/[id]/visibility/route'
import { GET as getInboundSourcesRoute } from '../api/get/channels/[id]/inbound-sources/route'
import { PUT as putInboundSourcesRoute } from '../api/put/channels/[id]/inbound-sources/route'
import { PUT as assignThread } from '../api/put/threads/[threadId]/assign/route'
import { POST as sendAsUserRoute } from '../api/post/send-as-user/route'
import { CommunicationChannel, ChannelThreadMapping } from '../data/entities'
import {
  isOutOfScopeOrglessPersonalChannel,
  resolveChannelRequestOrgScope,
} from '../lib/request-org-scope'

const TENANT_ID = '123e4567-e89b-12d3-a456-426614174001'
const OTHER_TENANT_ID = '123e4567-e89b-12d3-a456-426614174099'
const HOME_ORG_ID = '223e4567-e89b-12d3-a456-426614174001'
const OTHER_ORG_ID = '223e4567-e89b-12d3-a456-426614174002'
const THIRD_ORG_ID = '223e4567-e89b-12d3-a456-426614174003'
const USER_ID = '323e4567-e89b-12d3-a456-426614174001'
const OTHER_USER_ID = '323e4567-e89b-12d3-a456-426614174002'
const HOME_CHANNEL_ID = '423e4567-e89b-12d3-a456-426614174001'
const OTHER_CHANNEL_ID = '423e4567-e89b-12d3-a456-426614174002'
const TENANT_WIDE_CHANNEL_ID = '423e4567-e89b-12d3-a456-426614174003'
const ORGLESS_PERSONAL_CHANNEL_ID = '423e4567-e89b-12d3-a456-426614174004'
const HOME_THREAD_ID = '523e4567-e89b-12d3-a456-426614174001'
const OTHER_THREAD_ID = '523e4567-e89b-12d3-a456-426614174002'

type ChannelRecord = {
  id: string
  tenantId: string
  organizationId: string | null
  userId: string | null
  deletedAt: Date | null
  providerKey: string
  channelType: string
  displayName: string
  isActive: boolean
  status: string
  capabilities: Record<string, unknown> | null
  credentialsRef: string | null
}

type ThreadMappingRecord = {
  id: string
  messageThreadId: string
  tenantId: string
  organizationId: string | null
  channelId: string
}

import polishDict from '../i18n/pl.json'

const mockGetAuthFromRequest = jest.fn()
const mockResolveTranslations = jest.fn(async () => ({
  t: (_key: string, fallback?: string) => fallback ?? _key,
  translate: (_key: string, fallback?: string) => fallback ?? _key,
}))
const mockLoadAcl = jest.fn()
const mockResolveFeatureOrganizationAccess = jest.fn()
const mockCommandExecute = jest.fn()
const mockValidateGuard = jest.fn()
const mockAfterSuccess = jest.fn()
const mockPollEnqueue = jest.fn()
const mockQueueImportHistory = jest.fn()
const mockPushRegister = jest.fn()
const mockGetInboundSources = jest.fn()
const mockLoadInboundSourcesUserFeatures = jest.fn()
const mockSendAsUser = jest.fn()
const mockGetChannelAdapter = jest.fn()
const mockRefreshCredentials = jest.fn()

const channelStore: ChannelRecord[] = []
const mappingStore: ThreadMappingRecord[] = []

const organizationRows = [
  { id: HOME_ORG_ID, descendantIds: [] },
  { id: OTHER_ORG_ID, descendantIds: [] },
  { id: THIRD_ORG_ID, descendantIds: [] },
]

function matchesOrganizationFilter(orgId: string | null, expected: unknown): boolean {
  if (expected === undefined) return true
  if (expected !== null && typeof expected === 'object' && '$in' in (expected as object)) {
    const ids = (expected as { $in: unknown }).$in
    return Array.isArray(ids) && ids.includes(orgId)
  }
  return orgId === expected
}

function matchesOrganizationScope(orgId: string | null, where: Record<string, unknown>): boolean {
  if (Array.isArray(where.$or)) {
    return where.$or.some((branch) => {
      const clause = branch as Record<string, unknown>
      return 'organizationId' in clause && matchesOrganizationFilter(orgId, clause.organizationId)
    })
  }
  return matchesOrganizationFilter(orgId, where.organizationId)
}

const mockEm = {
  fork: jest.fn(() => mockEm),
  find: jest.fn(async (_entity: unknown, filter: Record<string, unknown>) => {
    const requested = (filter?.id as { $in?: unknown } | undefined)?.$in
    if (!Array.isArray(requested)) return organizationRows
    return organizationRows.filter((org) => requested.includes(org.id))
  }),
}

const mockAdapters: Record<string, Record<string, unknown>> = {
  imap: {
    providerKey: 'imap',
    channelType: 'email',
    capabilities: { realtimePush: false, recipientFormat: 'email' },
    convertOutbound: jest.fn(async () => ({ content: 'converted' })),
    sendMessage: jest.fn(async () => ({ status: 'sent', externalMessageId: 'ext-1' })),
  },
  fcm: {
    providerKey: 'fcm',
    channelType: 'push',
    channelScope: 'tenant',
    capabilities: { realtimePush: true },
  },
}

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return mockEm
    if (token === 'rbacService') {
      return {
        loadAcl: mockLoadAcl,
        resolveFeatureOrganizationAccess: mockResolveFeatureOrganizationAccess,
      }
    }
    if (token === 'commandBus') return { execute: mockCommandExecute }
    if (token === 'channelAdapterRegistry') return { get: (key: string) => mockAdapters[key] }
    if (token === 'cache') return { has: async () => false, set: async () => {} }
    if (token === 'externalEmailBudget') return { reserve: async () => null }
    throw new Error(`[internal] unexpected DI token ${token}`)
  }),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: () => mockResolveTranslations(),
  detectLocale: async () => 'en',
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(
    async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === CommunicationChannel) {
        return (
          channelStore.find((record) => {
            if (where.id !== undefined && record.id !== where.id) return false
            if (where.tenantId !== undefined && record.tenantId !== where.tenantId) return false
            if (where.userId !== undefined && record.userId !== where.userId) return false
            if (where.deletedAt !== undefined && record.deletedAt !== where.deletedAt) return false
            return matchesOrganizationScope(record.organizationId, where)
          }) ?? null
        )
      }
      if (entity === ChannelThreadMapping) {
        return (
          mappingStore.find((record) => {
            if (where.messageThreadId !== undefined && record.messageThreadId !== where.messageThreadId) {
              return false
            }
            if (where.tenantId !== undefined && record.tenantId !== where.tenantId) return false
            return matchesOrganizationScope(record.organizationId, where)
          }) ?? null
        )
      }
      return null
    },
  ),
}))

jest.mock('../lib/route-mutation-guard', () => ({
  validateRouteMutationGuard: (...args: unknown[]) => mockValidateGuard(...args),
}))

jest.mock('../lib/queue', () => ({
  COMMUNICATION_CHANNELS_QUEUES: { poll: 'communication-channels-poll' },
  getCommunicationChannelsQueue: () => ({ enqueue: (...args: unknown[]) => mockPollEnqueue(...args) }),
}))

jest.mock('../lib/adapter-registry-singleton', () => ({
  getChannelAdapter: (...args: unknown[]) => mockGetChannelAdapter(...args),
}))

jest.mock('../lib/credential-refresh', () => ({
  refreshCredentialsIfNeeded: (...args: unknown[]) => mockRefreshCredentials(...args),
}))

jest.mock('../commands/queue-import-history', () => ({
  getQueueImportHistorySchema: () => ({
    omit: () => ({
      safeParse: (value: unknown) => ({ success: true, data: value ?? {} }),
    }),
  }),
  queueImportHistory: (...args: unknown[]) => mockQueueImportHistory(...args),
}))

jest.mock('../commands/push-register', () => ({
  pushRegister: (...args: unknown[]) => mockPushRegister(...args),
}))

jest.mock('../commands/set-inbound-sources', () => ({
  COMMUNICATION_CHANNELS_SET_INBOUND_SOURCES_COMMAND_ID: 'communication_channels.channel.set_inbound_sources',
  getInboundSources: (...args: unknown[]) => mockGetInboundSources(...args),
}))

jest.mock('../lib/inbound-sources-route', () => ({
  checkInboundSourcesRateLimit: async () => null,
  loadInboundSourcesUserFeatures: (...args: unknown[]) => mockLoadInboundSourcesUserFeatures(...args),
}))

jest.mock('../lib/send-as-user', () => ({
  ...jest.requireActual('../lib/send-as-user'),
  sendAsUser: (...args: unknown[]) => mockSendAsUser(...args),
}))

function makeRequest(
  method: string,
  path: string,
  opts: { selectedOrgId?: string; body?: Record<string, unknown> } = {},
): Request {
  const headers: Record<string, string> = {}
  if (opts.selectedOrgId) {
    headers.cookie = `om_selected_org=${encodeURIComponent(opts.selectedOrgId)}`
  }
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json'
  }
  return new Request(`http://localhost${path}`, {
    method,
    headers,
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  })
}

function makeChannel(overrides: Partial<ChannelRecord>): ChannelRecord {
  return {
    id: HOME_CHANNEL_ID,
    tenantId: TENANT_ID,
    organizationId: HOME_ORG_ID,
    userId: USER_ID,
    deletedAt: null,
    providerKey: 'imap',
    channelType: 'email',
    displayName: 'Mailbox',
    isActive: true,
    status: 'connected',
    capabilities: { realtimePush: false },
    credentialsRef: null,
    ...overrides,
  }
}

const DEFAULT_AUTH = {
  sub: USER_ID,
  tenantId: TENANT_ID,
  orgId: HOME_ORG_ID,
  isSuperAdmin: false,
  roles: ['admin'],
}

const ALL_FEATURES = [
  'communication_channels.view',
  'communication_channels.manage',
  'communication_channels.admin',
  'communication_channels.assign',
  'communication_channels.connect_user_channel',
  'communication_channels.connect_tenant_channel',
  'communication_channels.share_own_channel',
  'communication_channels.channel.import_history',
  'communication_channels.channel.push.manage',
  'communication_channels.channel.inbound_sources.manage',
]

describe('communication_channels mutating/action routes follow selected organization (#5077)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    channelStore.length = 0
    mappingStore.length = 0
    channelStore.push(
      makeChannel({ id: HOME_CHANNEL_ID, organizationId: HOME_ORG_ID, userId: USER_ID }),
      makeChannel({ id: OTHER_CHANNEL_ID, organizationId: OTHER_ORG_ID, userId: USER_ID }),
      makeChannel({
        id: TENANT_WIDE_CHANNEL_ID,
        organizationId: null,
        userId: null,
        providerKey: 'imap',
        channelType: 'email',
      }),
      makeChannel({
        id: ORGLESS_PERSONAL_CHANNEL_ID,
        organizationId: null,
        userId: USER_ID,
        channelType: 'email',
      }),
    )
    mappingStore.push(
      {
        id: '623e4567-e89b-12d3-a456-426614174001',
        messageThreadId: HOME_THREAD_ID,
        tenantId: TENANT_ID,
        organizationId: HOME_ORG_ID,
        channelId: HOME_CHANNEL_ID,
      },
      {
        id: '623e4567-e89b-12d3-a456-426614174002',
        messageThreadId: OTHER_THREAD_ID,
        tenantId: TENANT_ID,
        organizationId: OTHER_ORG_ID,
        channelId: OTHER_CHANNEL_ID,
      },
    )

    mockGetAuthFromRequest.mockResolvedValue(DEFAULT_AUTH)
    mockLoadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: ALL_FEATURES,
      organizations: [HOME_ORG_ID, OTHER_ORG_ID],
    })
    mockResolveFeatureOrganizationAccess.mockResolvedValue({ unrestricted: true })
    mockLoadInboundSourcesUserFeatures.mockResolvedValue(['communication_channels.connect_user_channel'])
    mockValidateGuard.mockResolvedValue({ afterSuccess: mockAfterSuccess })
    mockCommandExecute.mockResolvedValue({
      result: { status: 'deleted', channelId: OTHER_CHANNEL_ID },
    })
    mockPollEnqueue.mockResolvedValue(undefined)
    mockQueueImportHistory.mockResolvedValue({ progressJobId: 'job-1', totalCountHint: 10 })
    mockPushRegister.mockResolvedValue({ channelId: OTHER_CHANNEL_ID, pushStatus: 'active' })
    mockGetInboundSources.mockResolvedValue({ channelId: OTHER_CHANNEL_ID, supported: true })
    mockSendAsUser.mockResolvedValue({
      ok: true,
      messageId: 'msg-1',
      threadId: OTHER_THREAD_ID,
      channelId: OTHER_CHANNEL_ID,
      providerKey: 'imap',
    })
    mockGetChannelAdapter.mockImplementation((key: string) => mockAdapters[key])
    mockRefreshCredentials.mockImplementation(async ({ credentials }) => ({ credentials }))
  })

  describe('resolveChannelRequestOrgScope helper', () => {
    it('never falls back to an auth.orgId outside allowedIds and selects sole allowed org', async () => {
      mockLoadAcl.mockResolvedValueOnce({
        isSuperAdmin: false,
        features: ALL_FEATURES,
        organizations: [OTHER_ORG_ID],
      })
      const result = await resolveChannelRequestOrgScope({
        container: mockContainer as never,
        auth: DEFAULT_AUTH,
        request: makeRequest('POST', '/api/communication_channels/channels/connect/credentials'),
      })
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.organizationId).toBe(OTHER_ORG_ID)
        expect(result.isEmpty).toBe(false)
      }
    })

    it('restricts org-less personal channels for restricted multi-org callers with null organizationId', async () => {
      mockLoadAcl.mockResolvedValueOnce({
        isSuperAdmin: false,
        features: ALL_FEATURES,
        organizations: [OTHER_ORG_ID, THIRD_ORG_ID],
      })
      const result = await resolveChannelRequestOrgScope({
        container: mockContainer as never,
        auth: DEFAULT_AUTH,
        request: makeRequest('POST', '/api/communication_channels/channels/connect/credentials'),
      })
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.organizationId).toBeNull()
        expect(result.restrictOrglessPersonal).toBe(true)
        expect(
          isOutOfScopeOrglessPersonalChannel(
            { organizationId: null, channelType: 'email', userId: USER_ID },
            result,
          ),
        ).toBe(true)
        expect(
          isOutOfScopeOrglessPersonalChannel(
            { organizationId: null, channelType: 'calendar', userId: USER_ID },
            result,
          ),
        ).toBe(false)
      }
    })

    it('returns null organizationId when an unrestricted principal explicitly selects __all__', async () => {
      mockLoadAcl.mockResolvedValueOnce({
        isSuperAdmin: true,
        features: ['*'],
        organizations: null,
      })
      const result = await resolveChannelRequestOrgScope({
        container: mockContainer as never,
        auth: { ...DEFAULT_AUTH, isSuperAdmin: true, orgId: HOME_ORG_ID },
        request: makeRequest('POST', '/api/communication_channels/channels/connect/credentials', {
          selectedOrgId: '__all__',
        }),
      })
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.organizationId).toBeNull()
        expect(result.restrictOrglessPersonal).toBe(false)
      }
    })

    it('rejects a tenant mismatch from scope resolution with 400', async () => {
      mockLoadAcl.mockResolvedValueOnce({
        isSuperAdmin: true,
        features: ['*'],
        organizations: null,
      })
      const result = await resolveChannelRequestOrgScope({
        container: mockContainer as never,
        auth: { ...DEFAULT_AUTH, isSuperAdmin: true, tenantId: TENANT_ID },
        request: new Request('http://localhost/api/communication_channels/channels', {
          method: 'POST',
          headers: { cookie: `om_selected_tenant=${OTHER_TENANT_ID}` },
        }),
      })
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.response.status).toBe(400)
      }
    })
  })

  describe('the 5 routes named in #5077 + DELETE', () => {
    it('set-primary targets selected org channel and masks home-org channel as 404', async () => {
      mockCommandExecute.mockResolvedValue({
        result: { status: 'set', channelId: OTHER_CHANNEL_ID, previousPrimaryChannelId: null },
      })

      const okRes = await setPrimary(
        makeRequest('POST', `/api/communication_channels/channels/${OTHER_CHANNEL_ID}/set-primary`, {
          selectedOrgId: OTHER_ORG_ID,
        }),
        { params: { id: OTHER_CHANNEL_ID } },
      )
      expect(okRes.status).toBe(200)
      expect(mockValidateGuard).toHaveBeenCalledWith(
        expect.objectContaining({
          auth: expect.objectContaining({ orgId: OTHER_ORG_ID }),
        }),
      )
      expect(mockCommandExecute).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          input: expect.objectContaining({
            channelId: OTHER_CHANNEL_ID,
            scope: { tenantId: TENANT_ID, organizationId: OTHER_ORG_ID },
          }),
          ctx: expect.objectContaining({
            selectedOrganizationId: OTHER_ORG_ID,
            organizationIds: [OTHER_ORG_ID],
          }),
        }),
      )

      mockCommandExecute.mockClear()
      const deniedRes = await setPrimary(
        makeRequest('POST', `/api/communication_channels/channels/${HOME_CHANNEL_ID}/set-primary`, {
          selectedOrgId: OTHER_ORG_ID,
        }),
        { params: { id: HOME_CHANNEL_ID } },
      )
      expect(deniedRes.status).toBe(404)
      expect(mockCommandExecute).not.toHaveBeenCalled()
    })

    it('poll-now targets selected org channel, checks RBAC in channel org, and masks home-org as 404', async () => {
      const okRes = await pollNow(
        makeRequest('POST', `/api/communication_channels/channels/${OTHER_CHANNEL_ID}/poll-now`, {
          selectedOrgId: OTHER_ORG_ID,
        }),
        { params: { id: OTHER_CHANNEL_ID } },
      )
      expect(okRes.status).toBe(202)
      expect(mockValidateGuard).toHaveBeenCalledWith(
        expect.objectContaining({
          auth: expect.objectContaining({ orgId: OTHER_ORG_ID }),
        }),
      )
      expect(mockLoadAcl).toHaveBeenLastCalledWith(USER_ID, {
        tenantId: TENANT_ID,
        organizationId: OTHER_ORG_ID,
      })
      expect(mockPollEnqueue).toHaveBeenCalledWith(
        expect.objectContaining({
          channelId: OTHER_CHANNEL_ID,
          scope: { tenantId: TENANT_ID, organizationId: OTHER_ORG_ID },
        }),
      )

      mockPollEnqueue.mockClear()
      const deniedRes = await pollNow(
        makeRequest('POST', `/api/communication_channels/channels/${HOME_CHANNEL_ID}/poll-now`, {
          selectedOrgId: OTHER_ORG_ID,
        }),
        { params: { id: HOME_CHANNEL_ID } },
      )
      expect(deniedRes.status).toBe(404)
      expect(mockPollEnqueue).not.toHaveBeenCalled()

      const orglessRes = await pollNow(
        makeRequest('POST', `/api/communication_channels/channels/${ORGLESS_PERSONAL_CHANNEL_ID}/poll-now`, {
          selectedOrgId: OTHER_ORG_ID,
        }),
        { params: { id: ORGLESS_PERSONAL_CHANNEL_ID } },
      )
      expect(orglessRes.status).toBe(404)
    })

    it('test-send targets selected org channel, checks RBAC in channel org, and masks home-org as 404', async () => {
      const okRes = await testSend(
        makeRequest('POST', `/api/communication_channels/channels/${OTHER_CHANNEL_ID}/test-send`, {
          selectedOrgId: OTHER_ORG_ID,
          body: { to: 'qa@example.com' },
        }),
        { params: { id: OTHER_CHANNEL_ID } },
      )
      expect(okRes.status).toBe(200)
      expect(mockLoadAcl).toHaveBeenLastCalledWith(USER_ID, {
        tenantId: TENANT_ID,
        organizationId: OTHER_ORG_ID,
      })

      const deniedRes = await testSend(
        makeRequest('POST', `/api/communication_channels/channels/${HOME_CHANNEL_ID}/test-send`, {
          selectedOrgId: OTHER_ORG_ID,
          body: { to: 'qa@example.com' },
        }),
        { params: { id: HOME_CHANNEL_ID } },
      )
      expect(deniedRes.status).toBe(404)
    })

    it('import-history targets selected org channel and masks home-org channel as 404', async () => {
      const okRes = await importHistory(
        makeRequest('POST', `/api/communication_channels/channels/${OTHER_CHANNEL_ID}/import-history`, {
          selectedOrgId: OTHER_ORG_ID,
          body: { sinceDays: 7, maxMessages: 10 },
        }),
        { params: { id: OTHER_CHANNEL_ID } },
      )
      expect(okRes.status).toBe(202)
      expect(mockQueueImportHistory).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: { tenantId: TENANT_ID, organizationId: OTHER_ORG_ID, userId: USER_ID },
        }),
      )

      mockQueueImportHistory.mockClear()
      const deniedRes = await importHistory(
        makeRequest('POST', `/api/communication_channels/channels/${HOME_CHANNEL_ID}/import-history`, {
          selectedOrgId: OTHER_ORG_ID,
          body: { sinceDays: 7, maxMessages: 10 },
        }),
        { params: { id: HOME_CHANNEL_ID } },
      )
      expect(deniedRes.status).toBe(404)
      expect(mockQueueImportHistory).not.toHaveBeenCalled()
    })

    it('connect/credentials creates under selected org, rejects forged org with 400, and denies empty scope with 403', async () => {
      mockCommandExecute.mockResolvedValue({
        result: { status: 'connected', channelId: OTHER_CHANNEL_ID, externalIdentifier: 'u@example.com' },
      })

      const okRes = await connectCredentials(
        makeRequest('POST', '/api/communication_channels/channels/connect/credentials', {
          selectedOrgId: OTHER_ORG_ID,
          body: { providerKey: 'imap', displayName: 'Other org', credentials: { email: 'u@example.com' } },
        }),
      )
      expect(okRes.status).toBe(201)
      expect(mockValidateGuard).toHaveBeenCalledWith(
        expect.objectContaining({
          auth: expect.objectContaining({ orgId: OTHER_ORG_ID }),
        }),
      )
      expect(mockCommandExecute).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          input: expect.objectContaining({
            scope: { tenantId: TENANT_ID, organizationId: OTHER_ORG_ID },
          }),
          ctx: expect.objectContaining({
            selectedOrganizationId: OTHER_ORG_ID,
            organizationIds: [OTHER_ORG_ID],
          }),
        }),
      )

      mockCommandExecute.mockClear()
      const rejectedRes = await connectCredentials(
        makeRequest('POST', '/api/communication_channels/channels/connect/credentials', {
          selectedOrgId: THIRD_ORG_ID,
          body: { providerKey: 'imap', displayName: 'Forged', credentials: {} },
        }),
      )
      expect(rejectedRes.status).toBe(400)
      expect(mockCommandExecute).not.toHaveBeenCalled()

      mockLoadAcl.mockResolvedValueOnce({
        isSuperAdmin: false,
        features: ALL_FEATURES,
        organizations: [],
      })
      const emptyRes = await connectCredentials(
        makeRequest('POST', '/api/communication_channels/channels/connect/credentials', {
          body: { providerKey: 'imap', displayName: 'Empty', credentials: {} },
        }),
      )
      expect(emptyRes.status).toBe(403)
      expect(mockCommandExecute).not.toHaveBeenCalled()

      mockLoadAcl.mockResolvedValueOnce({
        isSuperAdmin: false,
        features: ALL_FEATURES,
        organizations: [OTHER_ORG_ID, THIRD_ORG_ID],
      })
      const ambiguousRes = await connectCredentials(
        makeRequest('POST', '/api/communication_channels/channels/connect/credentials', {
          body: { providerKey: 'imap', displayName: 'Ambiguous', credentials: {} },
        }),
      )
      expect(ambiguousRes.status).toBe(400)
      expect(mockCommandExecute).not.toHaveBeenCalled()
    })

    it('DELETE /channels/[id] masks empty org scope as 404 and rejected selection as 400', async () => {
      mockLoadAcl.mockResolvedValueOnce({
        isSuperAdmin: false,
        features: ALL_FEATURES,
        organizations: [],
      })
      const emptyRes = await deleteChannel(
        makeRequest('DELETE', `/api/communication_channels/channels/${HOME_CHANNEL_ID}`),
        { params: { id: HOME_CHANNEL_ID } },
      )
      expect(emptyRes.status).toBe(404)

      const rejectedRes = await deleteChannel(
        makeRequest('DELETE', `/api/communication_channels/channels/${HOME_CHANNEL_ID}`, {
          selectedOrgId: THIRD_ORG_ID,
        }),
        { params: { id: HOME_CHANNEL_ID } },
      )
      expect(rejectedRes.status).toBe(400)
    })
  })

  describe('additional mutating and paired channel/thread routes', () => {
    it('admin DELETE allows tenant-wide channel from selected org for unrestricted admin and masks out-of-scope org channel', async () => {
      mockLoadAcl.mockResolvedValue({
        isSuperAdmin: false,
        features: ALL_FEATURES,
        organizations: null,
      })
      const okRes = await adminDeleteChannel(
        makeRequest('DELETE', `/api/communication_channels/admin/channels/${TENANT_WIDE_CHANNEL_ID}`, {
          selectedOrgId: OTHER_ORG_ID,
        }),
        { params: { id: TENANT_WIDE_CHANNEL_ID } },
      )
      expect(okRes.status).toBe(204)
      expect(mockLoadAcl).toHaveBeenLastCalledWith(USER_ID, {
        tenantId: TENANT_ID,
        organizationId: OTHER_ORG_ID,
      })

      mockLoadAcl.mockResolvedValue({
        isSuperAdmin: false,
        features: ALL_FEATURES,
        organizations: [HOME_ORG_ID, OTHER_ORG_ID],
      })
      channelStore.push(
        makeChannel({
          id: '423e4567-e89b-12d3-a456-426614174010',
          organizationId: HOME_ORG_ID,
          userId: null,
        }),
      )
      const deniedRes = await adminDeleteChannel(
        makeRequest('DELETE', '/api/communication_channels/admin/channels/423e4567-e89b-12d3-a456-426614174010', {
          selectedOrgId: OTHER_ORG_ID,
        }),
        { params: { id: '423e4567-e89b-12d3-a456-426614174010' } },
      )
      expect(deniedRes.status).toBe(404)
    })

    it('disconnect scopes to selected org and masks home-org channel as 404', async () => {
      mockCommandExecute.mockResolvedValue({ result: { status: 'disconnected' } })
      const okRes = await disconnectChannel(
        makeRequest('POST', `/api/communication_channels/channels/${OTHER_CHANNEL_ID}/disconnect`, {
          selectedOrgId: OTHER_ORG_ID,
        }),
        { params: { id: OTHER_CHANNEL_ID } },
      )
      expect(okRes.status).toBe(204)
      expect(mockCommandExecute).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          input: expect.objectContaining({
            channelId: OTHER_CHANNEL_ID,
            scope: { tenantId: TENANT_ID, organizationId: OTHER_ORG_ID },
          }),
        }),
      )

      const deniedRes = await disconnectChannel(
        makeRequest('POST', `/api/communication_channels/channels/${HOME_CHANNEL_ID}/disconnect`, {
          selectedOrgId: OTHER_ORG_ID,
        }),
        { params: { id: HOME_CHANNEL_ID } },
      )
      expect(deniedRes.status).toBe(404)

      const CALENDAR_CHANNEL_ID = '423e4567-e89b-12d3-a456-426614174012'
      channelStore.push(
        makeChannel({
          id: CALENDAR_CHANNEL_ID,
          organizationId: null,
          userId: USER_ID,
          channelType: 'calendar',
          providerKey: 'google_calendar',
        }),
      )
      mockCommandExecute.mockResolvedValue({ result: { status: 'disconnected' } })
      const calendarRes = await disconnectChannel(
        makeRequest('POST', `/api/communication_channels/channels/${CALENDAR_CHANNEL_ID}/disconnect`, {
          selectedOrgId: OTHER_ORG_ID,
        }),
        { params: { id: CALENDAR_CHANNEL_ID } },
      )
      expect(calendarRes.status).toBe(204)
    })

    it('import-history and push/register mask non-manageable tenant-wide channels as 404 before 400 when orgId is null', async () => {
      mockGetAuthFromRequest.mockResolvedValue({
        ...DEFAULT_AUTH,
        orgId: null,
        isSuperAdmin: true,
        roles: ['superadmin'],
      })
      mockLoadAcl.mockResolvedValue({
        isSuperAdmin: false,
        features: ['communication_channels.connect_user_channel'],
        organizations: null,
      })

      const importRes = await importHistory(
        makeRequest('POST', `/api/communication_channels/channels/${TENANT_WIDE_CHANNEL_ID}/import-history`, {
          body: { sinceDays: 7, maxMessages: 10 },
        }),
        { params: { id: TENANT_WIDE_CHANNEL_ID } },
      )
      expect(importRes.status).toBe(404)
      expect(mockQueueImportHistory).not.toHaveBeenCalled()

      const pushRes = await pushRegisterRoute(
        makeRequest('POST', `/api/communication_channels/channels/${TENANT_WIDE_CHANNEL_ID}/push/register`),
        { params: { id: TENANT_WIDE_CHANNEL_ID } },
      )
      expect(pushRes.status).toBe(404)
      expect(mockPushRegister).not.toHaveBeenCalled()
    })

    it('push/register scopes to selected org and masks home-org channel as 404', async () => {
      const okRes = await pushRegisterRoute(
        makeRequest('POST', `/api/communication_channels/channels/${OTHER_CHANNEL_ID}/push/register`, {
          selectedOrgId: OTHER_ORG_ID,
        }),
        { params: { id: OTHER_CHANNEL_ID } },
      )
      expect(okRes.status).toBe(202)
      expect(mockPushRegister).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: { tenantId: TENANT_ID, organizationId: OTHER_ORG_ID, userId: USER_ID },
        }),
      )

      const deniedRes = await pushRegisterRoute(
        makeRequest('POST', `/api/communication_channels/channels/${HOME_CHANNEL_ID}/push/register`, {
          selectedOrgId: OTHER_ORG_ID,
        }),
        { params: { id: HOME_CHANNEL_ID } },
      )
      expect(deniedRes.status).toBe(404)
    })

    it('connect/tenant-credentials uses selected org for unrestricted admin and denies empty scope with 403', async () => {
      mockLoadAcl.mockResolvedValue({
        isSuperAdmin: false,
        features: ALL_FEATURES,
        organizations: null,
      })
      mockCommandExecute.mockResolvedValue({
        result: { status: 'connected', channelId: TENANT_WIDE_CHANNEL_ID, externalIdentifier: null },
      })
      const okRes = await connectTenantCredentials(
        makeRequest('POST', '/api/communication_channels/channels/connect/tenant-credentials', {
          selectedOrgId: OTHER_ORG_ID,
          body: { providerKey: 'fcm', displayName: 'FCM', credentials: {} },
        }),
      )
      expect(okRes.status).toBe(201)
      expect(mockCommandExecute).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          input: expect.objectContaining({
            userId: null,
            scope: { tenantId: TENANT_ID, organizationId: OTHER_ORG_ID },
          }),
        }),
      )

      mockLoadAcl.mockResolvedValueOnce({
        isSuperAdmin: false,
        features: ALL_FEATURES,
        organizations: [],
      })
      const emptyRes = await connectTenantCredentials(
        makeRequest('POST', '/api/communication_channels/channels/connect/tenant-credentials', {
          body: { providerKey: 'fcm', displayName: 'FCM', credentials: {} },
        }),
      )
      expect(emptyRes.status).toBe(403)
    })

    it('visibility PUT targets selected org channel and masks home-org or non-owned channel as 404', async () => {
      mockCommandExecute.mockResolvedValue({
        result: { status: 'set', channelId: OTHER_CHANNEL_ID, previousVisibility: 'private' },
      })
      const okRes = await setVisibility(
        makeRequest('PUT', `/api/communication_channels/channels/${OTHER_CHANNEL_ID}/visibility`, {
          selectedOrgId: OTHER_ORG_ID,
          body: { visibility: 'shared' },
        }),
        { params: { id: OTHER_CHANNEL_ID } },
      )
      expect(okRes.status).toBe(200)
      expect(mockValidateGuard).toHaveBeenCalledWith(
        expect.objectContaining({
          auth: expect.objectContaining({ orgId: OTHER_ORG_ID }),
        }),
      )
      expect(mockCommandExecute).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          input: expect.objectContaining({
            channelId: OTHER_CHANNEL_ID,
            scope: { tenantId: TENANT_ID, organizationId: OTHER_ORG_ID },
          }),
        }),
      )

      const deniedRes = await setVisibility(
        makeRequest('PUT', `/api/communication_channels/channels/${HOME_CHANNEL_ID}/visibility`, {
          selectedOrgId: OTHER_ORG_ID,
          body: { visibility: 'shared' },
        }),
        { params: { id: HOME_CHANNEL_ID } },
      )
      expect(deniedRes.status).toBe(404)

      channelStore.push(
        makeChannel({
          id: '423e4567-e89b-12d3-a456-426614174011',
          organizationId: OTHER_ORG_ID,
          userId: OTHER_USER_ID,
        }),
      )
      const nonOwnerRes = await setVisibility(
        makeRequest('PUT', '/api/communication_channels/channels/423e4567-e89b-12d3-a456-426614174011/visibility', {
          selectedOrgId: OTHER_ORG_ID,
          body: { visibility: 'shared' },
        }),
        { params: { id: '423e4567-e89b-12d3-a456-426614174011' } },
      )
      expect(nonOwnerRes.status).toBe(404)
    })

    it('inbound-sources GET/PUT target selected org channel and mask home-org channel as 404', async () => {
      mockCommandExecute.mockResolvedValue({
        result: {
          channelId: OTHER_CHANNEL_ID,
          channelOrganizationId: OTHER_ORG_ID,
          previousSources: null,
          inboundSources: ['INBOX'],
          version: 'v1',
          unchanged: false,
        },
      })
      const getOk = await getInboundSourcesRoute(
        makeRequest('GET', `/api/communication_channels/channels/${OTHER_CHANNEL_ID}/inbound-sources`, {
          selectedOrgId: OTHER_ORG_ID,
        }),
        { params: { id: OTHER_CHANNEL_ID }, auth: DEFAULT_AUTH },
      )
      expect(getOk.status).toBe(200)
      expect(mockGetInboundSources).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: expect.objectContaining({ organizationId: OTHER_ORG_ID }),
        }),
      )

      const getDenied = await getInboundSourcesRoute(
        makeRequest('GET', `/api/communication_channels/channels/${HOME_CHANNEL_ID}/inbound-sources`, {
          selectedOrgId: OTHER_ORG_ID,
        }),
        { params: { id: HOME_CHANNEL_ID }, auth: DEFAULT_AUTH },
      )
      expect(getDenied.status).toBe(404)

      const putOk = await putInboundSourcesRoute(
        makeRequest('PUT', `/api/communication_channels/channels/${OTHER_CHANNEL_ID}/inbound-sources`, {
          selectedOrgId: OTHER_ORG_ID,
          body: { inboundSources: ['INBOX'] },
        }),
        { params: { id: OTHER_CHANNEL_ID }, auth: DEFAULT_AUTH },
      )
      expect(putOk.status).toBe(200)
      expect(mockCommandExecute).toHaveBeenCalledWith(
        'communication_channels.channel.set_inbound_sources',
        expect.objectContaining({
          input: expect.objectContaining({
            scope: expect.objectContaining({ organizationId: OTHER_ORG_ID }),
          }),
        }),
      )

      const putDenied = await putInboundSourcesRoute(
        makeRequest('PUT', `/api/communication_channels/channels/${HOME_CHANNEL_ID}/inbound-sources`, {
          selectedOrgId: OTHER_ORG_ID,
          body: { inboundSources: ['INBOX'] },
        }),
        { params: { id: HOME_CHANNEL_ID }, auth: DEFAULT_AUTH },
      )
      expect(putDenied.status).toBe(404)
    })

    it('threads/[threadId]/assign targets selected org mapping and masks home-org thread as 404', async () => {
      mockCommandExecute.mockResolvedValue({
        result: {
          status: 'reassigned',
          threadId: OTHER_THREAD_ID,
          conversationId: 'conv-1',
          previousAssignedUserId: null,
          nextAssignedUserId: OTHER_USER_ID,
        },
      })
      const okRes = await assignThread(
        makeRequest('PUT', `/api/communication_channels/threads/${OTHER_THREAD_ID}/assign`, {
          selectedOrgId: OTHER_ORG_ID,
          body: { assignedUserId: OTHER_USER_ID },
        }),
        { params: { threadId: OTHER_THREAD_ID } },
      )
      expect(okRes.status).toBe(200)
      expect(mockValidateGuard).toHaveBeenCalledWith(
        expect.objectContaining({
          auth: expect.objectContaining({ orgId: OTHER_ORG_ID }),
        }),
      )
      expect(mockCommandExecute).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          input: expect.objectContaining({
            threadId: OTHER_THREAD_ID,
            scope: { tenantId: TENANT_ID, organizationId: OTHER_ORG_ID },
          }),
        }),
      )

      const deniedRes = await assignThread(
        makeRequest('PUT', `/api/communication_channels/threads/${HOME_THREAD_ID}/assign`, {
          selectedOrgId: OTHER_ORG_ID,
          body: { assignedUserId: OTHER_USER_ID },
        }),
        { params: { threadId: HOME_THREAD_ID } },
      )
      expect(deniedRes.status).toBe(404)
    })

    it('send-as-user scopes to selected org and masks home-org channel as 404', async () => {
      const okRes = await sendAsUserRoute(
        makeRequest('POST', '/api/communication_channels/send-as-user', {
          selectedOrgId: OTHER_ORG_ID,
          body: {
            userChannelId: OTHER_CHANNEL_ID,
            to: ['to@example.com'],
            subject: 'Hi',
            body: { plain: 'Hello' },
          },
        }),
      )
      expect(okRes.status).toBe(202)
      expect(mockSendAsUser).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ organizationId: OTHER_ORG_ID }),
        expect.anything(),
      )

      mockSendAsUser.mockClear()
      const deniedRes = await sendAsUserRoute(
        makeRequest('POST', '/api/communication_channels/send-as-user', {
          selectedOrgId: OTHER_ORG_ID,
          body: {
            userChannelId: HOME_CHANNEL_ID,
            to: ['to@example.com'],
            subject: 'Hi',
            body: { plain: 'Hello' },
          },
        }),
      )
      expect(deniedRes.status).toBe(404)
      expect(mockSendAsUser).not.toHaveBeenCalled()
    })

    it('super-admin with All organizations acts on non-home channel using the channel own org', async () => {
      mockGetAuthFromRequest.mockResolvedValue({
        ...DEFAULT_AUTH,
        orgId: null,
        isSuperAdmin: true,
        roles: ['superadmin'],
      })
      mockLoadAcl.mockResolvedValue({ isSuperAdmin: true, features: ['*'], organizations: null })
      mockCommandExecute.mockResolvedValue({
        result: { status: 'set', channelId: OTHER_CHANNEL_ID, previousPrimaryChannelId: null },
      })

      const res = await setPrimary(
        makeRequest('POST', `/api/communication_channels/channels/${OTHER_CHANNEL_ID}/set-primary`),
        { params: { id: OTHER_CHANNEL_ID } },
      )
      expect(res.status).toBe(200)
      expect(mockCommandExecute).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          input: expect.objectContaining({
            channelId: OTHER_CHANNEL_ID,
            scope: { tenantId: TENANT_ID, organizationId: OTHER_ORG_ID },
          }),
          ctx: expect.objectContaining({
            selectedOrganizationId: OTHER_ORG_ID,
          }),
        }),
      )
    })
  })

  describe('localized error responses (#5077)', () => {
    beforeEach(() => {
      const translatePl = (key: string, fallback?: string) =>
        (polishDict as Record<string, string>)[key] ?? fallback ?? key
      mockResolveTranslations.mockResolvedValue({
        t: translatePl,
        translate: translatePl,
      })
    })

    afterEach(() => {
      mockResolveTranslations.mockResolvedValue({
        t: (_key: string, fallback?: string) => fallback ?? _key,
        translate: (_key: string, fallback?: string) => fallback ?? _key,
      })
    })

    it('returns Polish error for rejected om_selected_org on send-as-user', async () => {
      const res = await sendAsUserRoute(
        makeRequest('POST', '/api/communication_channels/send-as-user', {
          selectedOrgId: 'not-a-uuid',
          body: {
            userChannelId: HOME_CHANNEL_ID,
            to: ['to@example.com'],
            subject: 'Hi',
            body: { plain: 'Hello' },
          },
        }),
      )
      expect(res.status).toBe(400)
      await expect(res.json()).resolves.toEqual({ error: polishDict['communication_channels.errors.invalidOrganizationScope'] })
    })

    it('returns Polish error for missing/out-of-scope channel across mutated routes', async () => {
      const unknownId = '999e4567-e89b-12d3-a456-426614174099'
      const expected = { error: polishDict['communication_channels.detail.notFound'] }

      const sendRes = await sendAsUserRoute(
        makeRequest('POST', '/api/communication_channels/send-as-user', {
          selectedOrgId: HOME_ORG_ID,
          body: {
            userChannelId: unknownId,
            to: ['to@example.com'],
            subject: 'Hi',
            body: { plain: 'Hello' },
          },
        }),
      )
      expect(sendRes.status).toBe(404)
      await expect(sendRes.json()).resolves.toEqual(expected)

      const delRes = await deleteChannel(
        makeRequest('DELETE', `/api/communication_channels/channels/${unknownId}`, { selectedOrgId: HOME_ORG_ID }),
        { params: { id: unknownId } },
      )
      expect(delRes.status).toBe(404)
      await expect(delRes.json()).resolves.toEqual(expected)

      const adminDelRes = await adminDeleteChannel(
        makeRequest('DELETE', `/api/communication_channels/admin/channels/${unknownId}`, { selectedOrgId: HOME_ORG_ID }),
        { params: { id: unknownId } },
      )
      expect(adminDelRes.status).toBe(404)
      await expect(adminDelRes.json()).resolves.toEqual(expected)

      const setPrimaryRes = await setPrimary(
        makeRequest('POST', `/api/communication_channels/channels/${unknownId}/set-primary`, { selectedOrgId: HOME_ORG_ID }),
        { params: { id: unknownId } },
      )
      expect(setPrimaryRes.status).toBe(404)
      await expect(setPrimaryRes.json()).resolves.toEqual(expected)

      const pollRes = await pollNow(
        makeRequest('POST', `/api/communication_channels/channels/${unknownId}/poll-now`, { selectedOrgId: HOME_ORG_ID }),
        { params: { id: unknownId } },
      )
      expect(pollRes.status).toBe(404)
      await expect(pollRes.json()).resolves.toEqual(expected)

      const testSendRes = await testSend(
        makeRequest('POST', `/api/communication_channels/channels/${unknownId}/test-send`, {
          selectedOrgId: HOME_ORG_ID,
          body: { to: 'qa@example.com' },
        }),
        { params: { id: unknownId } },
      )
      expect(testSendRes.status).toBe(404)
      await expect(testSendRes.json()).resolves.toEqual(expected)

      const importRes = await importHistory(
        makeRequest('POST', `/api/communication_channels/channels/${unknownId}/import-history`, {
          selectedOrgId: HOME_ORG_ID,
          body: { sinceDays: 1, maxMessages: 1 },
        }),
        { params: { id: unknownId } },
      )
      expect(importRes.status).toBe(404)
      await expect(importRes.json()).resolves.toEqual(expected)

      const pushRes = await pushRegisterRoute(
        makeRequest('POST', `/api/communication_channels/channels/${unknownId}/push/register`, { selectedOrgId: HOME_ORG_ID }),
        { params: { id: unknownId } },
      )
      expect(pushRes.status).toBe(404)
      await expect(pushRes.json()).resolves.toEqual(expected)

      const visRes = await setVisibility(
        makeRequest('PUT', `/api/communication_channels/channels/${unknownId}/visibility`, {
          selectedOrgId: HOME_ORG_ID,
          body: { visibility: 'shared' },
        }),
        { params: { id: unknownId } },
      )
      expect(visRes.status).toBe(404)
      await expect(visRes.json()).resolves.toEqual(expected)
    })

    it('returns Polish error for denied/ambiguous organization on connect routes', async () => {
      mockLoadAcl.mockResolvedValue({ isSuperAdmin: false, features: ['*'], organizations: [] })

      const credRes = await connectCredentials(
        makeRequest('POST', '/api/communication_channels/channels/connect/credentials', {
          body: { providerKey: 'imap', displayName: 'Test', credentials: {} },
        }),
      )
      expect(credRes.status).toBe(403)
      await expect(credRes.json()).resolves.toEqual({ error: polishDict['communication_channels.errors.organizationAccessDenied'] })

      const tenantRes = await connectTenantCredentials(
        makeRequest('POST', '/api/communication_channels/channels/connect/tenant-credentials', {
          body: { providerKey: 'fcm', displayName: 'Test', credentials: {} },
        }),
      )
      expect(tenantRes.status).toBe(403)
      await expect(tenantRes.json()).resolves.toEqual({ error: polishDict['communication_channels.errors.organizationAccessDenied'] })

      mockGetAuthFromRequest.mockResolvedValue({ ...DEFAULT_AUTH, orgId: THIRD_ORG_ID })
      mockLoadAcl.mockResolvedValue({ isSuperAdmin: false, features: ['*'], organizations: [HOME_ORG_ID, OTHER_ORG_ID] })
      const ambiguousRes = await connectCredentials(
        makeRequest('POST', '/api/communication_channels/channels/connect/credentials', {
          body: { providerKey: 'imap', displayName: 'Test', credentials: {} },
        }),
      )
      expect(ambiguousRes.status).toBe(400)
      await expect(ambiguousRes.json()).resolves.toEqual({ error: polishDict['communication_channels.errors.selectOrganizationToConnect'] })
    })

    it('returns Polish error for no organization scope on import-history and push/register', async () => {
      const orglessCalendarId = '423e4567-e89b-12d3-a456-426614174088'
      channelStore.push(
        makeChannel({
          id: orglessCalendarId,
          organizationId: null,
          channelType: 'calendar',
          userId: USER_ID,
        }),
      )
      mockGetAuthFromRequest.mockResolvedValue({ ...DEFAULT_AUTH, orgId: null, isSuperAdmin: true, roles: ['superadmin'] })
      mockLoadAcl.mockResolvedValue({ isSuperAdmin: true, features: ['*'], organizations: null })
      const expected = { error: polishDict['communication_channels.errors.noOrganizationScope'] }

      const importRes = await importHistory(
        makeRequest('POST', `/api/communication_channels/channels/${orglessCalendarId}/import-history`, {
          body: { sinceDays: 1, maxMessages: 1 },
        }),
        { params: { id: orglessCalendarId } },
      )
      expect(importRes.status).toBe(400)
      await expect(importRes.json()).resolves.toEqual(expected)

      const pushRes = await pushRegisterRoute(
        makeRequest('POST', `/api/communication_channels/channels/${orglessCalendarId}/push/register`),
        { params: { id: orglessCalendarId } },
      )
      expect(pushRes.status).toBe(400)
      await expect(pushRes.json()).resolves.toEqual(expected)
    })
  })

  describe('tenant-wide channel write access requires all organizations (#14666)', () => {
    const ORG_SCOPED_SHARED_CHANNEL_ID = '423e4567-e89b-12d3-a456-426614174077'

    beforeEach(() => {
      channelStore.push(
        makeChannel({
          id: ORG_SCOPED_SHARED_CHANNEL_ID,
          organizationId: OTHER_ORG_ID,
          userId: null,
          providerKey: 'imap',
          channelType: 'email',
        }),
      )
    })

    it('denies org-limited admin with 403 on connect/tenant-credentials without dispatching command', async () => {
      mockLoadAcl.mockResolvedValue({
        isSuperAdmin: false,
        features: ALL_FEATURES,
        organizations: [OTHER_ORG_ID],
      })

      for (const selectedOrgId of [OTHER_ORG_ID, '__all__']) {
        mockCommandExecute.mockClear()
        mockValidateGuard.mockClear()
        const res = await connectTenantCredentials(
          makeRequest('POST', '/api/communication_channels/channels/connect/tenant-credentials', {
            selectedOrgId,
            body: { providerKey: 'fcm', displayName: 'FCM', credentials: {} },
          }),
        )
        expect(res.status).toBe(403)
        expect(mockValidateGuard).not.toHaveBeenCalled()
        expect(mockCommandExecute).not.toHaveBeenCalled()
      }
    })

    it('denies org-limited admin with 403 on admin DELETE of an org-less channel without dispatching command', async () => {
      mockLoadAcl.mockResolvedValue({
        isSuperAdmin: false,
        features: ALL_FEATURES,
        organizations: [OTHER_ORG_ID],
      })

      for (const selectedOrgId of [OTHER_ORG_ID, '__all__']) {
        mockCommandExecute.mockClear()
        mockValidateGuard.mockClear()
        const res = await adminDeleteChannel(
          makeRequest('DELETE', `/api/communication_channels/admin/channels/${TENANT_WIDE_CHANNEL_ID}`, {
            selectedOrgId,
          }),
          { params: { id: TENANT_WIDE_CHANNEL_ID } },
        )
        expect(res.status).toBe(403)
        expect(mockValidateGuard).not.toHaveBeenCalled()
        expect(mockCommandExecute).not.toHaveBeenCalled()
      }
    })

    it('denies multi-org limited admin with 403 on tenant-wide connect and admin DELETE', async () => {
      mockLoadAcl.mockResolvedValue({
        isSuperAdmin: false,
        features: ALL_FEATURES,
        organizations: [HOME_ORG_ID, OTHER_ORG_ID],
      })

      const connectRes = await connectTenantCredentials(
        makeRequest('POST', '/api/communication_channels/channels/connect/tenant-credentials', {
          selectedOrgId: OTHER_ORG_ID,
          body: { providerKey: 'fcm', displayName: 'FCM', credentials: {} },
        }),
      )
      expect(connectRes.status).toBe(403)
      expect(mockCommandExecute).not.toHaveBeenCalled()

      const deleteRes = await adminDeleteChannel(
        makeRequest('DELETE', `/api/communication_channels/admin/channels/${TENANT_WIDE_CHANNEL_ID}`, {
          selectedOrgId: OTHER_ORG_ID,
        }),
        { params: { id: TENANT_WIDE_CHANNEL_ID } },
      )
      expect(deleteRes.status).toBe(403)
      expect(mockCommandExecute).not.toHaveBeenCalled()
    })

    it('allows unrestricted admin (organizations: null) with one selected org to connect and delete tenant-wide channel', async () => {
      mockLoadAcl.mockResolvedValue({
        isSuperAdmin: false,
        features: ALL_FEATURES,
        organizations: null,
      })
      mockCommandExecute.mockResolvedValueOnce({
        result: { status: 'connected', channelId: TENANT_WIDE_CHANNEL_ID, externalIdentifier: null },
      })

      const connectRes = await connectTenantCredentials(
        makeRequest('POST', '/api/communication_channels/channels/connect/tenant-credentials', {
          selectedOrgId: OTHER_ORG_ID,
          body: { providerKey: 'fcm', displayName: 'FCM rotated', credentials: {} },
        }),
      )
      expect(connectRes.status).toBe(201)

      mockCommandExecute.mockResolvedValueOnce({
        result: { status: 'deleted', channelId: TENANT_WIDE_CHANNEL_ID },
      })
      const deleteRes = await adminDeleteChannel(
        makeRequest('DELETE', `/api/communication_channels/admin/channels/${TENANT_WIDE_CHANNEL_ID}`, {
          selectedOrgId: OTHER_ORG_ID,
        }),
        { params: { id: TENANT_WIDE_CHANNEL_ID } },
      )
      expect(deleteRes.status).toBe(204)
    })

    it('still allows org-limited admin to delete a shared channel belonging to an allowed organization', async () => {
      mockLoadAcl.mockResolvedValue({
        isSuperAdmin: false,
        features: ALL_FEATURES,
        organizations: [OTHER_ORG_ID],
      })
      mockCommandExecute.mockResolvedValueOnce({
        result: { status: 'deleted', channelId: ORG_SCOPED_SHARED_CHANNEL_ID },
      })

      const res = await adminDeleteChannel(
        makeRequest('DELETE', `/api/communication_channels/admin/channels/${ORG_SCOPED_SHARED_CHANNEL_ID}`, {
          selectedOrgId: OTHER_ORG_ID,
        }),
        { params: { id: ORG_SCOPED_SHARED_CHANNEL_ID } },
      )
      expect(res.status).toBe(204)
      expect(mockCommandExecute).toHaveBeenCalledTimes(1)
    })

    it('denies split-role admin when resolveFeatureOrganizationAccess reports non-unrestricted feature scope', async () => {
      mockLoadAcl.mockResolvedValue({
        isSuperAdmin: false,
        features: ALL_FEATURES,
        organizations: null,
      })
      mockResolveFeatureOrganizationAccess.mockResolvedValue({ unrestricted: false })

      const connectRes = await connectTenantCredentials(
        makeRequest('POST', '/api/communication_channels/channels/connect/tenant-credentials', {
          selectedOrgId: OTHER_ORG_ID,
          body: { providerKey: 'fcm', displayName: 'FCM', credentials: {} },
        }),
      )
      expect(connectRes.status).toBe(403)
      expect(mockResolveFeatureOrganizationAccess).toHaveBeenCalledWith(
        USER_ID,
        ['communication_channels.connect_tenant_channel'],
        { tenantId: TENANT_ID },
      )

      const deleteRes = await adminDeleteChannel(
        makeRequest('DELETE', `/api/communication_channels/admin/channels/${TENANT_WIDE_CHANNEL_ID}`, {
          selectedOrgId: OTHER_ORG_ID,
        }),
        { params: { id: TENANT_WIDE_CHANNEL_ID } },
      )
      expect(deleteRes.status).toBe(403)
      expect(mockResolveFeatureOrganizationAccess).toHaveBeenLastCalledWith(
        USER_ID,
        ['communication_channels.admin', 'communication_channels.manage'],
        { tenantId: TENANT_ID },
      )
      expect(mockCommandExecute).not.toHaveBeenCalled()
    })

    it('fails closed with 403 when resolveFeatureOrganizationAccess throws', async () => {
      mockLoadAcl.mockResolvedValue({
        isSuperAdmin: false,
        features: ALL_FEATURES,
        organizations: null,
      })
      mockResolveFeatureOrganizationAccess.mockRejectedValueOnce(new Error('rbac outage'))

      const res = await connectTenantCredentials(
        makeRequest('POST', '/api/communication_channels/channels/connect/tenant-credentials', {
          selectedOrgId: OTHER_ORG_ID,
          body: { providerKey: 'fcm', displayName: 'FCM', credentials: {} },
        }),
      )
      expect(res.status).toBe(403)
      expect(mockCommandExecute).not.toHaveBeenCalled()
    })

    it('fails closed with 403 when rbacService is missing resolveFeatureOrganizationAccess', async () => {
      mockLoadAcl.mockResolvedValue({
        isSuperAdmin: false,
        features: ALL_FEATURES,
        organizations: null,
      })
      const originalResolve = mockContainer.resolve.getMockImplementation()
      mockContainer.resolve.mockImplementation((token: string) => {
        if (token === 'rbacService') return { loadAcl: mockLoadAcl }
        return originalResolve ? originalResolve(token) : undefined
      })
      try {
        const res = await connectTenantCredentials(
          makeRequest('POST', '/api/communication_channels/channels/connect/tenant-credentials', {
            selectedOrgId: OTHER_ORG_ID,
            body: { providerKey: 'fcm', displayName: 'FCM', credentials: {} },
          }),
        )
        expect(res.status).toBe(403)
        expect(mockCommandExecute).not.toHaveBeenCalled()
      } finally {
        if (originalResolve) mockContainer.resolve.mockImplementation(originalResolve)
      }
    })

    it('denies a stale JWT isSuperAdmin claim when fresh ACL is org-limited, and allows a live superadmin', async () => {
      mockGetAuthFromRequest.mockResolvedValue({
        ...DEFAULT_AUTH,
        isSuperAdmin: true,
        roles: ['superadmin'],
      })
      mockLoadAcl.mockResolvedValue({
        isSuperAdmin: false,
        features: ALL_FEATURES,
        organizations: [OTHER_ORG_ID],
      })

      const staleRes = await connectTenantCredentials(
        makeRequest('POST', '/api/communication_channels/channels/connect/tenant-credentials', {
          selectedOrgId: OTHER_ORG_ID,
          body: { providerKey: 'fcm', displayName: 'FCM', credentials: {} },
        }),
      )
      expect(staleRes.status).toBe(403)
      expect(mockCommandExecute).not.toHaveBeenCalled()

      mockLoadAcl.mockResolvedValue({
        isSuperAdmin: true,
        features: ['*'],
        organizations: null,
      })
      mockCommandExecute.mockResolvedValueOnce({
        result: { status: 'connected', channelId: TENANT_WIDE_CHANNEL_ID, externalIdentifier: null },
      })
      const liveSuperAdminRes = await connectTenantCredentials(
        makeRequest('POST', '/api/communication_channels/channels/connect/tenant-credentials', {
          selectedOrgId: OTHER_ORG_ID,
          body: { providerKey: 'fcm', displayName: 'FCM', credentials: {} },
        }),
      )
      expect(liveSuperAdminRes.status).toBe(201)
    })

    it('forwards api_key subject to resolveFeatureOrganizationAccess and denies org-scoped API keys with 403', async () => {
      const apiKeySubject = 'api_key:923e4567-e89b-12d3-a456-426614174099'
      mockGetAuthFromRequest.mockResolvedValue({
        ...DEFAULT_AUTH,
        sub: apiKeySubject,
        isApiKey: true,
        keyId: '923e4567-e89b-12d3-a456-426614174099',
      })
      mockLoadAcl.mockResolvedValue({
        isSuperAdmin: false,
        features: ALL_FEATURES,
        organizations: null,
      })
      mockResolveFeatureOrganizationAccess.mockResolvedValueOnce({ unrestricted: false })

      const res = await adminDeleteChannel(
        makeRequest('DELETE', `/api/communication_channels/admin/channels/${TENANT_WIDE_CHANNEL_ID}`, {
          selectedOrgId: OTHER_ORG_ID,
        }),
        { params: { id: TENANT_WIDE_CHANNEL_ID } },
      )
      expect(res.status).toBe(403)
      expect(mockResolveFeatureOrganizationAccess).toHaveBeenCalledWith(
        apiKeySubject,
        ['communication_channels.admin', 'communication_channels.manage'],
        { tenantId: TENANT_ID },
      )
      expect(mockCommandExecute).not.toHaveBeenCalled()
    })

    it('denies org-limited admin with 403 on poll-now, test-send, import-history, push/register, and PUT inbound-sources for org-less tenant-wide channel', async () => {
      mockLoadAcl.mockResolvedValue({
        isSuperAdmin: false,
        features: ALL_FEATURES,
        organizations: [OTHER_ORG_ID],
      })
      mockLoadInboundSourcesUserFeatures.mockResolvedValue(ALL_FEATURES)

      const pollRes = await pollNow(
        makeRequest('POST', `/api/communication_channels/channels/${TENANT_WIDE_CHANNEL_ID}/poll-now`, {
          selectedOrgId: OTHER_ORG_ID,
        }),
        { params: { id: TENANT_WIDE_CHANNEL_ID } },
      )
      expect(pollRes.status).toBe(403)
      expect(mockPollEnqueue).not.toHaveBeenCalled()

      const testSendRes = await testSend(
        makeRequest('POST', `/api/communication_channels/channels/${TENANT_WIDE_CHANNEL_ID}/test-send`, {
          selectedOrgId: OTHER_ORG_ID,
          body: { to: 'qa@example.com' },
        }),
        { params: { id: TENANT_WIDE_CHANNEL_ID } },
      )
      expect(testSendRes.status).toBe(403)

      const importRes = await importHistory(
        makeRequest('POST', `/api/communication_channels/channels/${TENANT_WIDE_CHANNEL_ID}/import-history`, {
          selectedOrgId: OTHER_ORG_ID,
          body: { sinceDays: 7, maxMessages: 10 },
        }),
        { params: { id: TENANT_WIDE_CHANNEL_ID } },
      )
      expect(importRes.status).toBe(403)
      expect(mockQueueImportHistory).not.toHaveBeenCalled()

      const pushRes = await pushRegisterRoute(
        makeRequest('POST', `/api/communication_channels/channels/${TENANT_WIDE_CHANNEL_ID}/push/register`, {
          selectedOrgId: OTHER_ORG_ID,
        }),
        { params: { id: TENANT_WIDE_CHANNEL_ID } },
      )
      expect(pushRes.status).toBe(403)
      expect(mockPushRegister).not.toHaveBeenCalled()

      const putInboundRes = await putInboundSourcesRoute(
        makeRequest('PUT', `/api/communication_channels/channels/${TENANT_WIDE_CHANNEL_ID}/inbound-sources`, {
          selectedOrgId: OTHER_ORG_ID,
          body: { inboundSources: ['INBOX'] },
        }),
        { params: { id: TENANT_WIDE_CHANNEL_ID }, auth: DEFAULT_AUTH },
      )
      expect(putInboundRes.status).toBe(403)
      expect(mockCommandExecute).not.toHaveBeenCalled()
    })

    it('allows unrestricted admin with selected org and allows org-limited admin on org-scoped shared channel across sibling mutating routes', async () => {
      mockLoadAcl.mockResolvedValue({
        isSuperAdmin: false,
        features: ALL_FEATURES,
        organizations: null,
      })
      mockLoadInboundSourcesUserFeatures.mockResolvedValue(ALL_FEATURES)
      mockCommandExecute.mockResolvedValue({
        result: {
          channelId: TENANT_WIDE_CHANNEL_ID,
          channelOrganizationId: null,
          previousSources: null,
          inboundSources: ['INBOX'],
          version: 'v1',
          unchanged: false,
        },
      })

      expect(
        (
          await pollNow(
            makeRequest('POST', `/api/communication_channels/channels/${TENANT_WIDE_CHANNEL_ID}/poll-now`, {
              selectedOrgId: OTHER_ORG_ID,
            }),
            { params: { id: TENANT_WIDE_CHANNEL_ID } },
          )
        ).status,
      ).toBe(202)
      expect(
        (
          await testSend(
            makeRequest('POST', `/api/communication_channels/channels/${TENANT_WIDE_CHANNEL_ID}/test-send`, {
              selectedOrgId: OTHER_ORG_ID,
              body: { to: 'qa@example.com' },
            }),
            { params: { id: TENANT_WIDE_CHANNEL_ID } },
          )
        ).status,
      ).toBe(200)
      expect(
        (
          await importHistory(
            makeRequest('POST', `/api/communication_channels/channels/${TENANT_WIDE_CHANNEL_ID}/import-history`, {
              selectedOrgId: OTHER_ORG_ID,
              body: { sinceDays: 7, maxMessages: 10 },
            }),
            { params: { id: TENANT_WIDE_CHANNEL_ID } },
          )
        ).status,
      ).toBe(202)
      expect(
        (
          await pushRegisterRoute(
            makeRequest('POST', `/api/communication_channels/channels/${TENANT_WIDE_CHANNEL_ID}/push/register`, {
              selectedOrgId: OTHER_ORG_ID,
            }),
            { params: { id: TENANT_WIDE_CHANNEL_ID } },
          )
        ).status,
      ).toBe(202)
      expect(
        (
          await putInboundSourcesRoute(
            makeRequest('PUT', `/api/communication_channels/channels/${TENANT_WIDE_CHANNEL_ID}/inbound-sources`, {
              selectedOrgId: OTHER_ORG_ID,
              body: { inboundSources: ['INBOX'] },
            }),
            { params: { id: TENANT_WIDE_CHANNEL_ID }, auth: DEFAULT_AUTH },
          )
        ).status,
      ).toBe(200)

      // Org-limited admin still manages an org-scoped shared channel belonging to their allowed org.
      mockLoadAcl.mockResolvedValue({
        isSuperAdmin: false,
        features: ALL_FEATURES,
        organizations: [OTHER_ORG_ID],
      })
      expect(
        (
          await pollNow(
            makeRequest('POST', `/api/communication_channels/channels/${ORG_SCOPED_SHARED_CHANNEL_ID}/poll-now`, {
              selectedOrgId: OTHER_ORG_ID,
            }),
            { params: { id: ORG_SCOPED_SHARED_CHANNEL_ID } },
          )
        ).status,
      ).toBe(202)
    })
  })
})
