/** @jest-environment node */

import { registerMutationGuards } from '@open-mercato/shared/lib/crud/mutation-guard-store'
import {
  CLEAR_SELECTED_ORG_COOKIE,
  assertExplicitBodyScopeAllowed,
  assertExplicitBodyScopeMatches,
  buildCrudErrorResponse,
  buildScopedCommandContext,
  isOrganizationAllowedByScope,
  resolveAuthorizedMultiOrgScope,
  resolveAuthorizedSingleOrgScope,
  resolveSuperAdminHomeOrgForTenant,
  throwIfSelectionRejected,
} from '../lib/authorizedOrgScope'
import { calendarOrganizationId, commandOrganizationId } from '../lib/organization'
import { GET as listConnections, PUT as updateConnection } from '../api/connections/route'
import { POST as runConnection } from '../api/connections/run/route'
import { GET as listEvents } from '../api/events/route'
import { GET as getEvent } from '../api/events/[id]/route'
import { POST as promoteEvent } from '../api/events/[id]/promote/route'
import { GET as getInteractionLink, PUT as updateInteractionLink } from '../api/interactions/[interactionId]/link/route'
import { GET as getSettings, PUT as updateSettings } from '../api/settings/route'
import { GET as listProviders } from '../api/providers/route'
import { GET as listSetups } from '../api/setups/route'
import { POST as retrySetup } from '../api/setups/retry/route'
import {
  clearCalendarProviderAdaptersForTest,
  registerCalendarProviderAdapter,
} from '../lib/provider/registry'
import { FakeCalendarProviderAdapter } from '../lib/provider/fake-adapter'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '12121212-1212-4121-8121-121212121212'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const ORG_C = '44444444-4444-4444-8444-444444444444'
const USER_ID = '55555555-5555-4555-8555-555555555555'
const CONN_ID = '66666666-6666-4666-8666-666666666666'
const EVENT_ID = '77777777-7777-4777-8777-777777777777'
const INTERACTION_ID = '88888888-8888-4888-8888-888888888888'
const CHANNEL_ID = '99999999-9999-4999-8999-999999999999'

const mockGetAuthFromRequest = jest.fn()
const mockResolveOrganizationScopeForRequest = jest.fn()
const mockResolveAuthorizedOrganizationIdForRequest = jest.fn()
const mockIsSelectionRejectedByFeatureScope = jest.fn()
const mockFind = jest.fn()
const mockFindOne = jest.fn()
const mockFindAndCount = jest.fn()
const mockNativeUpdate = jest.fn()
const mockExecute = jest.fn()
const mockDescribeForUser = jest.fn()
const mockReadChannelRow = jest.fn()
const mockReadChannelRowsByIds = jest.fn()
const mockBuildAllowedChannelScopeCondition = jest.fn()
const mockReadConnectionCounts = jest.fn()
const mockEnqueueInboundSync = jest.fn()
const mockEnqueueLifecycleReconcile = jest.fn()
const mockGetChannelAdapter = jest.fn()
const mockIsEnabled = jest.fn()
const mockUserHasAllFeatures = jest.fn()
const mockResolveOAuthClientCredentials = jest.fn()
const mockFindWithDecryption = jest.fn()
const mockFindOneWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrganizationScopeForRequest(...args),
  resolveAuthorizedOrganizationIdForRequest: (...args: unknown[]) => mockResolveAuthorizedOrganizationIdForRequest(...args),
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => mockIsSelectionRejectedByFeatureScope(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    t: (key: string) => key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

jest.mock('@open-mercato/core/modules/communication_channels/lib/registry', () => ({
  getChannelAdapter: (...args: unknown[]) => mockGetChannelAdapter(...args),
}))

jest.mock('@open-mercato/core/modules/communication_channels/lib/oauth-client-config', () => ({
  resolveOAuthClientCredentials: (...args: unknown[]) => mockResolveOAuthClientCredentials(...args),
}))

jest.mock('@open-mercato/core/modules/communication_channels/lib/automatic-sync', () => ({
  isAutomaticSyncAvailable: () => true,
}))

jest.mock('../lib/channel-reader', () => ({
  readChannelRow: (...args: unknown[]) => mockReadChannelRow(...args),
  readChannelRowsByIds: (...args: unknown[]) => mockReadChannelRowsByIds(...args),
  buildAllowedChannelScopeCondition: (...args: unknown[]) => mockBuildAllowedChannelScopeCondition(...args),
}))

jest.mock('../lib/connection-counts', () => ({
  readConnectionCounts: (...args: unknown[]) => mockReadConnectionCounts(...args),
}))

jest.mock('../lib/lifecycle', () => ({
  runHubReadCommittedTx: async (
    _em: unknown,
    run: (trx: { findOne: typeof mockFindOne; flush: jest.Mock }) => Promise<unknown>,
  ) => run({ findOne: mockFindOne, flush: jest.fn(async () => {}) }),
  deriveSetupState: () => 'setting_up',
}))

jest.mock('../lib/queues', () => ({
  enqueueInboundSync: (...args: unknown[]) => mockEnqueueInboundSync(...args),
  enqueueLifecycleReconcile: (...args: unknown[]) => mockEnqueueLifecycleReconcile(...args),
}))

jest.mock('../commands/connection', () => ({}))
jest.mock('../commands/settings', () => ({
  DEFAULT_CALENDAR_SYNC_SETTINGS: {
    autoCreateEnabled: false,
    autoCreateExcludedDomains: [],
    autoCreateMaxAttendees: 15,
  },
}))
jest.mock('../commands/promote', () => ({}))
jest.mock('../commands/event-link', () => ({}))

const mockEm = {
  fork: jest.fn(),
  find: (...args: unknown[]) => mockFind(...args),
  findOne: (...args: unknown[]) => mockFindOne(...args),
  findAndCount: (...args: unknown[]) => mockFindAndCount(...args),
  nativeUpdate: (...args: unknown[]) => mockNativeUpdate(...args),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (key: string) => {
      if (key === 'em') return mockEm
      if (key === 'commandBus') return { execute: mockExecute }
      if (key === 'customerInteractionAccess') return { describeForUser: mockDescribeForUser }
      if (key === 'integrationStateService') return { isEnabled: mockIsEnabled }
      if (key === 'rbacService') return { userHasAllFeatures: mockUserHasAllFeatures }
      if (key === 'integrationCredentialsService') return { resolve: jest.fn() }
      return undefined
    },
  }),
}))

const translate = (_key: string, fallback?: string) => fallback ?? _key

function makeReq(
  path: string,
  options?: { method?: string; cookie?: string; body?: unknown },
): Request {
  const headers: Record<string, string> = {}
  if (options?.cookie) headers.Cookie = options.cookie
  if (options?.body !== undefined) headers['Content-Type'] = 'application/json'
  return new Request(`https://app.example.test${path}`, {
    method: options?.method ?? 'GET',
    headers,
    ...(options?.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  })
}

describe('calendar_sync authorized organization scope helpers and routes', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    registerMutationGuards([])
    clearCalendarProviderAdaptersForTest()
    mockEm.fork.mockReturnValue(mockEm)
    mockGetAuthFromRequest.mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_A,
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: ORG_B,
      filterIds: [ORG_B],
      allowedIds: [ORG_B],
    })
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
    mockFind.mockResolvedValue([])
    mockFindOne.mockResolvedValue(null)
    mockFindAndCount.mockResolvedValue([[], 0])
    mockFindWithDecryption.mockResolvedValue([])
    mockFindOneWithDecryption.mockResolvedValue(null)
    mockReadChannelRow.mockResolvedValue(null)
    mockReadChannelRowsByIds.mockResolvedValue(new Map())
    mockBuildAllowedChannelScopeCondition.mockImplementation((allowedOrganizationIds: readonly string[]) => ({
      __channelScopeSubquery: [...allowedOrganizationIds],
    }))
    mockReadConnectionCounts.mockResolvedValue({ failures: new Map(), privacy: new Map() })
    mockDescribeForUser.mockResolvedValue({ visible: true, baseKind: 'meeting' })
    mockIsEnabled.mockResolvedValue(true)
    mockUserHasAllFeatures.mockResolvedValue(true)
    mockResolveOAuthClientCredentials.mockResolvedValue({ clientId: 'cid', clientSecret: 'csec' })
    mockExecute.mockResolvedValue({
      result: {
        id: CONN_ID,
        interactionId: INTERACTION_ID,
        created: true,
        autoCreateEnabled: true,
        autoCreateExcludedDomains: [],
        autoCreateMaxAttendees: 15,
        updatedAt: '2026-01-01T00:00:00.000Z',
        turnedAutoCreateOn: false,
      },
    })
  })

  afterEach(() => {
    registerMutationGuards([])
    clearCalendarProviderAdaptersForTest()
  })

  describe('lib/organization.ts', () => {
    it('never falls back to home auth.orgId when selectedId is null', () => {
      expect(
        calendarOrganizationId(
          { tenantId: TENANT_ID, selectedId: null, filterIds: null, allowedIds: null },
          { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_A },
        ),
      ).toBeNull()
      expect(
        calendarOrganizationId(
          { tenantId: TENANT_ID, selectedId: null, filterIds: [ORG_A, ORG_B], allowedIds: [ORG_A, ORG_B] },
          { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_A },
        ),
      ).toBeNull()
      expect(
        calendarOrganizationId(
          { tenantId: null, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_A] },
          { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_A },
        ),
      ).toBeNull()
      expect(
        calendarOrganizationId(
          { tenantId: TENANT_ID, selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B] },
          { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_A },
        ),
      ).toBe(ORG_B)
    })

    it('rejects null scope or mismatched selectedOrganizationId in commandOrganizationId', () => {
      expect(() =>
        commandOrganizationId({
          container: {} as never,
          auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_A },
          organizationScope: null,
          selectedOrganizationId: ORG_A,
          organizationIds: [ORG_A],
        }),
      ).toThrow()

      expect(() =>
        commandOrganizationId({
          container: {} as never,
          auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_A },
          organizationScope: { tenantId: TENANT_ID, selectedId: null, filterIds: null, allowedIds: null },
          selectedOrganizationId: null,
          organizationIds: null,
        }),
      ).toThrow()

      expect(
        isOrganizationAllowedByScope(
          { tenantId: TENANT_ID, selectedId: null, filterIds: null, allowedIds: null },
          '__all__',
        ),
      ).toBe(false)
      expect(
        calendarOrganizationId(
          { tenantId: TENANT_ID, selectedId: '__all__', filterIds: null, allowedIds: null },
          { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_A },
        ),
      ).toBeNull()
      expect(() =>
        commandOrganizationId({
          container: {} as never,
          auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_A },
          selectedOrganizationId: '__all__',
          organizationIds: null,
        }),
      ).toThrow()
    })
  })

  describe('lib/authorizedOrgScope.ts', () => {
    it('throws 422 with Set-Cookie clear on GET and without Set-Cookie on POST/PUT', () => {
      const rejectedScope = {
        tenantId: TENANT_ID,
        selectedId: null,
        filterIds: [],
        allowedIds: [ORG_A],
        selectionRejected: true,
      }
      let getErr: unknown
      try {
        throwIfSelectionRejected(rejectedScope, makeReq('/api/calendar_sync/settings', { method: 'GET' }), translate)
      } catch (err) {
        getErr = err
      }
      const getRes = buildCrudErrorResponse(getErr as never)
      expect(getRes.status).toBe(422)
      expect(getRes.headers.get('set-cookie')).toBe(CLEAR_SELECTED_ORG_COOKIE)

      let putErr: unknown
      try {
        throwIfSelectionRejected(rejectedScope, makeReq('/api/calendar_sync/settings', { method: 'PUT' }), translate)
      } catch (err) {
        putErr = err
      }
      const putRes = buildCrudErrorResponse(putErr as never)
      expect(putRes.status).toBe(422)
      expect(putRes.headers.get('set-cookie')).toBeNull()
    })

    it('throws 403 on feature-rejected selection without clearing cookie', () => {
      const rejectedScope = {
        tenantId: TENANT_ID,
        selectedId: null,
        filterIds: [],
        allowedIds: [ORG_B],
        selectionRejected: true,
      }
      mockIsSelectionRejectedByFeatureScope.mockReturnValue(true)
      let err: unknown
      try {
        throwIfSelectionRejected(rejectedScope, makeReq('/api/calendar_sync/settings', { method: 'GET' }), translate)
      } catch (caught) {
        err = caught
      }
      const res = buildCrudErrorResponse(err as never)
      expect(res.status).toBe(403)
      expect(res.headers.get('set-cookie')).toBeNull()
    })

    it('rejects __all__ cookie on single-org resolution with 400 organization_scope_required', async () => {
      await expect(
        resolveAuthorizedSingleOrgScope({
          scope: { tenantId: TENANT_ID, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_A] },
          auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_A },
          request: makeReq('/api/calendar_sync/settings', { cookie: 'om_selected_org=__all__' }),
          translate,
        }),
      ).rejects.toMatchObject({ status: 400, body: { code: 'organization_scope_required' } })
    })

    it('builds narrowed CommandRuntimeContext with scopedAuth.orgId = authorized selected org', async () => {
      const resolved = await resolveAuthorizedSingleOrgScope({
        scope: { tenantId: TENANT_ID, selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_A, ORG_B] },
        auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_A },
        request: makeReq('/api/calendar_sync/settings', { method: 'PUT', cookie: `om_selected_org=${ORG_B}` }),
        translate,
      })
      const ctx = buildScopedCommandContext({
        container: {} as never,
        resolved,
        request: makeReq('/api/calendar_sync/settings', { method: 'PUT' }),
      })
      expect(ctx.auth?.orgId).toBe(ORG_B)
      expect(ctx.selectedOrganizationId).toBe(ORG_B)
      expect(ctx.organizationIds).toEqual([ORG_B])
      expect(ctx.organizationScope?.selectedId).toBe(ORG_B)
      expect(ctx.organizationScope?.allowedIds).toEqual([ORG_B])
      expect(ctx.organizationScope?.filterIds).toEqual([ORG_B])
    })

    it('rejects forged body organizationId/organization_id/tenantId/tenant_id', () => {
      expect(() =>
        assertExplicitBodyScopeMatches({ organizationId: ORG_A }, { organizationId: ORG_B, tenantId: TENANT_ID }, translate),
      ).toThrow(expect.objectContaining({ status: 403 }))
      expect(() =>
        assertExplicitBodyScopeMatches({ organization_id: ORG_A }, { organizationId: ORG_B, tenantId: TENANT_ID }, translate),
      ).toThrow(expect.objectContaining({ status: 403 }))
      expect(() =>
        assertExplicitBodyScopeMatches({ tenantId: OTHER_TENANT_ID }, { organizationId: ORG_B, tenantId: TENANT_ID }, translate),
      ).toThrow(expect.objectContaining({ status: 403 }))
      expect(() =>
        assertExplicitBodyScopeMatches({ tenant_id: OTHER_TENANT_ID }, { organizationId: ORG_B, tenantId: TENANT_ID }, translate),
      ).toThrow(expect.objectContaining({ status: 403 }))
      expect(() =>
        assertExplicitBodyScopeAllowed(
          { organizationId: ORG_C },
          { tenantId: TENANT_ID, organizationId: ORG_B, allowedOrganizationIds: [ORG_B] },
          translate,
        ),
      ).toThrow(expect.objectContaining({ status: 403 }))
    })

    it('resolves multi-org scope as empty when explicitly empty', () => {
      const resolved = resolveAuthorizedMultiOrgScope({
        scope: { tenantId: TENANT_ID, selectedId: null, filterIds: [], allowedIds: [] },
        auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_A },
        request: makeReq('/api/calendar_sync/connections'),
        translate,
        emptyScopeBehavior: 'empty',
      })
      expect(resolved.isEmpty).toBe(true)
      expect(resolved.organizationIds).toEqual([])
      expect(resolved.scopedAuth.orgId).toBeNull()
    })
  })

  describe('GET & PUT /api/calendar_sync/connections', () => {
    it('does not fall back to home auth.orgId in providerAvailable or selectedOrganizationId on multi-org GET', async () => {
      registerCalendarProviderAdapter(new FakeCalendarProviderAdapter({ providerKey: 'google_calendar' }))
      mockGetChannelAdapter.mockReturnValue({
        providerKey: 'google_calendar',
        channelType: 'calendar',
        buildOAuthAuthorizeUrl: jest.fn(),
      })
      mockResolveOrganizationScopeForRequest.mockResolvedValue({
        tenantId: TENANT_ID,
        selectedId: null,
        filterIds: [ORG_B],
        allowedIds: [ORG_B],
      })
      mockFindAndCount.mockResolvedValue([
        [
          {
            id: CONN_ID,
            channelId: CHANNEL_ID,
            providerKey: 'google_calendar',
            organizationId: null,
            externalCalendarId: 'primary',
            status: 'active',
            shareEventDetails: false,
            importInteractionType: 'meeting',
            pushDefaultEnabled: false,
            notifyAttendeesDefault: false,
            settingsUpdatedAt: new Date('2026-01-01T00:00:00.000Z'),
          },
        ],
        1,
      ])

      const res = await listConnections(makeReq('/api/calendar_sync/connections', { cookie: 'om_selected_org=__all__' }))
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.selectedOrganizationId).toBeNull()
      expect(mockIsEnabled).toHaveBeenCalledWith('channel_google_calendar', {
        tenantId: TENANT_ID,
        organizationId: ORG_B,
      })
      expect(mockIsEnabled).not.toHaveBeenCalledWith('channel_google_calendar', {
        tenantId: TENANT_ID,
        organizationId: ORG_A,
      })
    })

    it('rejects __all__ on GET ?scope=organization with 400 and returns 422 + cookie clear on rejected selection', async () => {
      const allRes = await listConnections(
        makeReq('/api/calendar_sync/connections?scope=organization', { cookie: 'om_selected_org=__all__' }),
      )
      expect(allRes.status).toBe(400)
      expect(await allRes.json()).toMatchObject({ code: 'organization_scope_required' })

      mockResolveOrganizationScopeForRequest.mockResolvedValue({
        tenantId: TENANT_ID,
        selectedId: null,
        filterIds: [],
        allowedIds: [ORG_B],
        selectionRejected: true,
      })
      const rejRes = await listConnections(makeReq('/api/calendar_sync/connections', { cookie: `om_selected_org=${ORG_C}` }))
      expect(rejRes.status).toBe(422)
      expect(rejRes.headers.get('set-cookie')).toBe(CLEAR_SELECTED_ORG_COOKIE)
    })

    it('passes narrowed CommandRuntimeContext on PUT and rejects __all__, rejected cookie, and forged body orgId', async () => {
      mockFindOne.mockResolvedValue({ id: CONN_ID })
      const okRes = await updateConnection(
        makeReq('/api/calendar_sync/connections', {
          method: 'PUT',
          cookie: `om_selected_org=${ORG_B}`,
          body: { id: CONN_ID, shareEventDetails: true },
        }),
      )
      expect(okRes.status).toBe(200)
      expect(mockExecute).toHaveBeenCalledWith(
        'calendar_sync.connection.update',
        expect.objectContaining({
          ctx: expect.objectContaining({
            auth: expect.objectContaining({ orgId: ORG_B, tenantId: TENANT_ID }),
            selectedOrganizationId: ORG_B,
            organizationIds: [ORG_B],
            organizationScope: expect.objectContaining({ selectedId: ORG_B, allowedIds: [ORG_B], filterIds: [ORG_B] }),
          }),
        }),
      )

      const forgedRes = await updateConnection(
        makeReq('/api/calendar_sync/connections', {
          method: 'PUT',
          cookie: `om_selected_org=${ORG_B}`,
          body: { id: CONN_ID, shareEventDetails: true, organizationId: ORG_A },
        }),
      )
      expect(forgedRes.status).toBe(403)

      const allRes = await updateConnection(
        makeReq('/api/calendar_sync/connections', {
          method: 'PUT',
          cookie: 'om_selected_org=__all__',
          body: { id: CONN_ID, shareEventDetails: true },
        }),
      )
      expect(allRes.status).toBe(400)

      mockResolveOrganizationScopeForRequest.mockResolvedValue({
        tenantId: TENANT_ID,
        selectedId: null,
        filterIds: [],
        allowedIds: [ORG_B],
        selectionRejected: true,
      })
      const rejRes = await updateConnection(
        makeReq('/api/calendar_sync/connections', {
          method: 'PUT',
          cookie: `om_selected_org=${ORG_C}`,
          body: { id: CONN_ID, shareEventDetails: true },
        }),
      )
      expect(rejRes.status).toBe(422)
      expect(rejRes.headers.get('set-cookie')).toBeNull()
    })
  })

  describe('POST /api/calendar_sync/connections/run', () => {
    it('enforces single-org scope, rejects __all__, empty scope, rejected cookie, and forged body orgId', async () => {
      const forgedRes = await runConnection(
        makeReq('/api/calendar_sync/connections/run', {
          method: 'POST',
          cookie: `om_selected_org=${ORG_B}`,
          body: { id: CONN_ID, mode: 'incremental', organizationId: ORG_A },
        }),
      )
      expect(forgedRes.status).toBe(403)

      const allRes = await runConnection(
        makeReq('/api/calendar_sync/connections/run', {
          method: 'POST',
          cookie: 'om_selected_org=__all__',
          body: { id: CONN_ID, mode: 'incremental' },
        }),
      )
      expect(allRes.status).toBe(400)

      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
        tenantId: TENANT_ID,
        selectedId: null,
        filterIds: [],
        allowedIds: [],
      })
      const emptyRes = await runConnection(
        makeReq('/api/calendar_sync/connections/run', {
          method: 'POST',
          body: { id: CONN_ID, mode: 'incremental' },
        }),
      )
      expect(emptyRes.status).toBe(403)

      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
        tenantId: TENANT_ID,
        selectedId: null,
        filterIds: [],
        allowedIds: [ORG_B],
        selectionRejected: true,
      })
      const rejRes = await runConnection(
        makeReq('/api/calendar_sync/connections/run', {
          method: 'POST',
          cookie: `om_selected_org=${ORG_C}`,
          body: { id: CONN_ID, mode: 'incremental' },
        }),
      )
      expect(rejRes.status).toBe(422)
      expect(rejRes.headers.get('set-cookie')).toBeNull()
    })
  })

  describe('GET /api/calendar_sync/events, GET /events/[id], POST /events/[id]/promote', () => {
    it('enforces 422 + cookie clear, 403 empty/feature-rejected, and 400 __all__ on GET /events and GET /events/[id]', async () => {
      const qs = 'from=2026-01-01T00:00:00.000Z&to=2026-01-02T00:00:00.000Z'
      expect((await listEvents(makeReq(`/api/calendar_sync/events?${qs}`, { cookie: 'om_selected_org=__all__' }))).status).toBe(400)
      expect((await getEvent(makeReq(`/api/calendar_sync/events/${EVENT_ID}`, { cookie: 'om_selected_org=__all__' }), { params: { id: EVENT_ID } })).status).toBe(400)

      mockResolveOrganizationScopeForRequest.mockResolvedValue({
        tenantId: TENANT_ID,
        selectedId: null,
        filterIds: [],
        allowedIds: [ORG_B],
        selectionRejected: true,
      })
      const rejList = await listEvents(makeReq(`/api/calendar_sync/events?${qs}`, { cookie: `om_selected_org=${ORG_C}` }))
      expect(rejList.status).toBe(422)
      expect(rejList.headers.get('set-cookie')).toBe(CLEAR_SELECTED_ORG_COOKIE)

      const rejDetail = await getEvent(makeReq(`/api/calendar_sync/events/${EVENT_ID}`, { cookie: `om_selected_org=${ORG_C}` }), { params: { id: EVENT_ID } })
      expect(rejDetail.status).toBe(422)
      expect(rejDetail.headers.get('set-cookie')).toBe(CLEAR_SELECTED_ORG_COOKIE)

      mockResolveOrganizationScopeForRequest.mockResolvedValue({
        tenantId: TENANT_ID,
        selectedId: null,
        filterIds: [],
        allowedIds: [],
      })
      expect((await listEvents(makeReq(`/api/calendar_sync/events?${qs}`))).status).toBe(403)
      expect((await getEvent(makeReq(`/api/calendar_sync/events/${EVENT_ID}`), { params: { id: EVENT_ID } })).status).toBe(403)
    })

    it('passes narrowed CommandRuntimeContext on POST /events/[id]/promote and rejects forged body orgId and __all__', async () => {
      const okRes = await promoteEvent(
        makeReq(`/api/calendar_sync/events/${EVENT_ID}/promote`, {
          method: 'POST',
          cookie: `om_selected_org=${ORG_B}`,
          body: {},
        }),
        { params: { id: EVENT_ID } },
      )
      expect(okRes.status).toBe(200)
      expect(mockExecute).toHaveBeenCalledWith(
        'calendar_sync.external_event.promote',
        expect.objectContaining({
          ctx: expect.objectContaining({
            auth: expect.objectContaining({ orgId: ORG_B }),
            selectedOrganizationId: ORG_B,
            organizationIds: [ORG_B],
          }),
        }),
      )

      const forgedRes = await promoteEvent(
        makeReq(`/api/calendar_sync/events/${EVENT_ID}/promote`, {
          method: 'POST',
          cookie: `om_selected_org=${ORG_B}`,
          body: { organizationId: ORG_A },
        }),
        { params: { id: EVENT_ID } },
      )
      expect(forgedRes.status).toBe(403)

      const allRes = await promoteEvent(
        makeReq(`/api/calendar_sync/events/${EVENT_ID}/promote`, {
          method: 'POST',
          cookie: 'om_selected_org=__all__',
          body: {},
        }),
        { params: { id: EVENT_ID } },
      )
      expect(allRes.status).toBe(400)
    })
  })

  describe('GET & PUT /api/calendar_sync/interactions/[interactionId]/link', () => {
    it('enforces single-org scope, 422 + GET cookie clear, __all__ 400, narrowed ctx, and body org forgery rejection', async () => {
      const getOk = await getInteractionLink(
        makeReq(`/api/calendar_sync/interactions/${INTERACTION_ID}/link`, { cookie: `om_selected_org=${ORG_B}` }),
        { params: { interactionId: INTERACTION_ID } },
      )
      expect(getOk.status).toBe(200)
      expect(mockDescribeForUser).toHaveBeenCalledWith({
        interactionId: INTERACTION_ID,
        userId: USER_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_B,
      })

      const putOk = await updateInteractionLink(
        makeReq(`/api/calendar_sync/interactions/${INTERACTION_ID}/link`, {
          method: 'PUT',
          cookie: `om_selected_org=${ORG_B}`,
          body: { interactionId: INTERACTION_ID, connectionId: CONN_ID, pushEnabled: true },
        }),
        { params: { interactionId: INTERACTION_ID } },
      )
      expect(putOk.status).toBe(200)
      expect(mockExecute).toHaveBeenCalledWith(
        'calendar_sync.event_link.update',
        expect.objectContaining({
          ctx: expect.objectContaining({
            auth: expect.objectContaining({ orgId: ORG_B }),
            selectedOrganizationId: ORG_B,
            organizationIds: [ORG_B],
          }),
        }),
      )

      const putForged = await updateInteractionLink(
        makeReq(`/api/calendar_sync/interactions/${INTERACTION_ID}/link`, {
          method: 'PUT',
          cookie: `om_selected_org=${ORG_B}`,
          body: { interactionId: INTERACTION_ID, connectionId: CONN_ID, pushEnabled: true, organizationId: ORG_A },
        }),
        { params: { interactionId: INTERACTION_ID } },
      )
      expect(putForged.status).toBe(403)

      expect(
        (await getInteractionLink(
          makeReq(`/api/calendar_sync/interactions/${INTERACTION_ID}/link`, { cookie: 'om_selected_org=__all__' }),
          { params: { interactionId: INTERACTION_ID } },
        )).status,
      ).toBe(400)

      mockResolveOrganizationScopeForRequest.mockResolvedValue({
        tenantId: TENANT_ID,
        selectedId: null,
        filterIds: [],
        allowedIds: [ORG_B],
        selectionRejected: true,
      })
      const rejGet = await getInteractionLink(
        makeReq(`/api/calendar_sync/interactions/${INTERACTION_ID}/link`, { cookie: `om_selected_org=${ORG_C}` }),
        { params: { interactionId: INTERACTION_ID } },
      )
      expect(rejGet.status).toBe(422)
      expect(rejGet.headers.get('set-cookie')).toBe(CLEAR_SELECTED_ORG_COOKIE)
    })
  })

  describe('GET & PUT /api/calendar_sync/settings', () => {
    const validSettings = {
      autoCreateEnabled: true,
      autoCreateExcludedDomains: ['example.com'],
      autoCreateMaxAttendees: 10,
    }

    it('uses authorized Org B (never home Org A), clears cookie on GET 422, rejects __all__ and forged body orgId', async () => {
      const getRes = await getSettings(makeReq('/api/calendar_sync/settings', { cookie: `om_selected_org=${ORG_B}` }))
      expect(getRes.status).toBe(200)
      expect(mockFindOne).toHaveBeenCalledWith(expect.any(Function), {
        tenantId: TENANT_ID,
        organizationId: ORG_B,
        deletedAt: null,
      })

      const putRes = await updateSettings(
        makeReq('/api/calendar_sync/settings', {
          method: 'PUT',
          cookie: `om_selected_org=${ORG_B}`,
          body: validSettings,
        }),
      )
      expect(putRes.status).toBe(200)
      expect(mockExecute).toHaveBeenCalledWith(
        'calendar_sync.settings.update',
        expect.objectContaining({
          ctx: expect.objectContaining({
            auth: expect.objectContaining({ orgId: ORG_B }),
            selectedOrganizationId: ORG_B,
            organizationIds: [ORG_B],
          }),
        }),
      )

      const forgedRes = await updateSettings(
        makeReq('/api/calendar_sync/settings', {
          method: 'PUT',
          cookie: `om_selected_org=${ORG_B}`,
          body: { ...validSettings, organization_id: ORG_A },
        }),
      )
      expect(forgedRes.status).toBe(403)

      expect((await getSettings(makeReq('/api/calendar_sync/settings', { cookie: 'om_selected_org=__all__' }))).status).toBe(400)
      expect((await updateSettings(makeReq('/api/calendar_sync/settings', { method: 'PUT', cookie: 'om_selected_org=__all__', body: validSettings }))).status).toBe(400)

      mockResolveOrganizationScopeForRequest.mockResolvedValue({
        tenantId: TENANT_ID,
        selectedId: null,
        filterIds: [],
        allowedIds: [ORG_B],
        selectionRejected: true,
      })
      const rejGet = await getSettings(makeReq('/api/calendar_sync/settings', { cookie: `om_selected_org=${ORG_C}` }))
      expect(rejGet.status).toBe(422)
      expect(rejGet.headers.get('set-cookie')).toBe(CLEAR_SELECTED_ORG_COOKIE)

      const rejPut = await updateSettings(
        makeReq('/api/calendar_sync/settings', { method: 'PUT', cookie: `om_selected_org=${ORG_C}`, body: validSettings }),
      )
      expect(rejPut.status).toBe(422)
      expect(rejPut.headers.get('set-cookie')).toBeNull()
    })
  })

  describe('GET /api/calendar_sync/providers, GET /setups, POST /setups/retry', () => {
    it('returns 422 + cookie clear on rejected selection for GET /providers and GET /setups and never falls back to home orgId', async () => {
      registerCalendarProviderAdapter(new FakeCalendarProviderAdapter({ providerKey: 'google_calendar' }))
      mockGetChannelAdapter.mockReturnValue({
        providerKey: 'google_calendar',
        channelType: 'calendar',
        buildOAuthAuthorizeUrl: jest.fn(),
      })

      mockResolveOrganizationScopeForRequest.mockResolvedValue({
        tenantId: TENANT_ID,
        selectedId: null,
        filterIds: [ORG_B, ORG_C],
        allowedIds: [ORG_B, ORG_C],
      })
      const providersMultiRes = await listProviders(makeReq('/api/calendar_sync/providers', { cookie: 'om_selected_org=__all__' }))
      expect(providersMultiRes.status).toBe(200)
      expect(mockIsEnabled).not.toHaveBeenCalledWith('channel_google_calendar', {
        tenantId: TENANT_ID,
        organizationId: ORG_A,
      })

      mockResolveOrganizationScopeForRequest.mockResolvedValue({
        tenantId: TENANT_ID,
        selectedId: null,
        filterIds: [],
        allowedIds: [ORG_B],
        selectionRejected: true,
      })
      const rejProviders = await listProviders(makeReq('/api/calendar_sync/providers', { cookie: `om_selected_org=${ORG_C}` }))
      expect(rejProviders.status).toBe(422)
      expect(rejProviders.headers.get('set-cookie')).toBe(CLEAR_SELECTED_ORG_COOKIE)

      const rejSetups = await listSetups(makeReq('/api/calendar_sync/setups', { cookie: `om_selected_org=${ORG_C}` }))
      expect(rejSetups.status).toBe(422)
      expect(rejSetups.headers.get('set-cookie')).toBe(CLEAR_SELECTED_ORG_COOKIE)
    })

    it('filters out setups backed by out-of-scope channels in GET /setups and rejects forged body orgId on POST /setups/retry', async () => {
      const outOfScopeChannelId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
      mockFindWithDecryption
        .mockResolvedValueOnce([
          {
            channelId: CHANNEL_ID,
            organizationId: ORG_B,
            attempts: 1,
            createdAt: new Date('2026-01-01T00:00:00.000Z'),
          },
          {
            channelId: outOfScopeChannelId,
            organizationId: null,
            attempts: 1,
            createdAt: new Date('2026-01-01T00:01:00.000Z'),
          },
        ])
        .mockResolvedValueOnce([])
      mockReadChannelRowsByIds.mockResolvedValue(
        new Map([
          [CHANNEL_ID, { id: CHANNEL_ID, organizationId: ORG_B, providerKey: 'google_calendar', externalIdentifier: 'b@example.test' }],
          [outOfScopeChannelId, { id: outOfScopeChannelId, organizationId: ORG_A, providerKey: 'google_calendar', externalIdentifier: 'a@example.test' }],
        ]),
      )

      const setupsRes = await listSetups(makeReq('/api/calendar_sync/setups', { cookie: `om_selected_org=${ORG_B}` }))
      expect(setupsRes.status).toBe(200)
      const setupsBody = await setupsRes.json()
      expect(setupsBody.setups).toHaveLength(1)
      expect(setupsBody.setups[0].channelId).toBe(CHANNEL_ID)
      expect(mockFind).not.toHaveBeenCalled()

      const forgedRetry = await retrySetup(
        makeReq('/api/calendar_sync/setups/retry', {
          method: 'POST',
          cookie: `om_selected_org=${ORG_B}`,
          body: { channelId: CHANNEL_ID, organizationId: ORG_A },
        }),
      )
      expect(forgedRetry.status).toBe(403)
    })

    it('applies the DB channel scope subquery via findWithDecryption in GET /setups and paginates mixed allowed/null-org/missing channels at limit=1', async () => {
      const allowedOrgBChannelId = CHANNEL_ID
      const nullOrgChannelId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
      const missingChannelId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
      const t1 = new Date('2026-01-01T00:00:00.000Z')
      const t2 = new Date('2026-01-01T00:01:00.000Z')
      const t3 = new Date('2026-01-01T00:02:00.000Z')

      // Page 1 (limit=1 fetches limit+1=2 rows from DB after subquery excludes disallowed channels)
      mockFindWithDecryption
        .mockResolvedValueOnce([
          { channelId: allowedOrgBChannelId, organizationId: ORG_B, attempts: 1, createdAt: t1 },
          { channelId: nullOrgChannelId, organizationId: null, attempts: 1, createdAt: t2 },
        ])
        .mockResolvedValueOnce([])
      mockReadChannelRowsByIds.mockResolvedValueOnce(
        new Map([
          [allowedOrgBChannelId, { id: allowedOrgBChannelId, organizationId: ORG_B, providerKey: 'google_calendar', externalIdentifier: 'b@example.test' }],
        ]),
      )

      const page1Res = await listSetups(makeReq('/api/calendar_sync/setups?limit=1', { cookie: `om_selected_org=${ORG_B}` }))
      expect(page1Res.status).toBe(200)
      const page1 = await page1Res.json()
      expect(page1.setups.map((s: { channelId: string }) => s.channelId)).toEqual([allowedOrgBChannelId])
      expect(typeof page1.nextCursor).toBe('string')
      expect(mockBuildAllowedChannelScopeCondition).toHaveBeenCalledWith([ORG_B])
      expect(mockFind).not.toHaveBeenCalled()
      expect(mockFindWithDecryption).toHaveBeenNthCalledWith(
        1,
        mockEm,
        expect.any(Function),
        expect.objectContaining({
          tenantId: TENANT_ID,
          userId: USER_ID,
          $and: expect.arrayContaining([
            { __channelScopeSubquery: [ORG_B] },
          ]),
        }),
        expect.objectContaining({ limit: 2 }),
        { tenantId: TENANT_ID, organizationId: ORG_B },
      )
      expect(mockFindWithDecryption).toHaveBeenNthCalledWith(
        2,
        mockEm,
        expect.any(Function),
        expect.objectContaining({
          tenantId: TENANT_ID,
          userId: USER_ID,
          organizationId: null,
          deletedAt: null,
          $and: [{ __channelScopeSubquery: [ORG_B] }],
        }),
        expect.objectContaining({ orderBy: { createdAt: 'ASC' } }),
        { tenantId: TENANT_ID, organizationId: ORG_B },
      )

      // Page 2 (null-org channel)
      mockFindWithDecryption
        .mockResolvedValueOnce([
          { channelId: nullOrgChannelId, organizationId: null, attempts: 1, createdAt: t2 },
          { channelId: missingChannelId, organizationId: null, attempts: 1, createdAt: t3 },
        ])
        .mockResolvedValueOnce([])
      mockReadChannelRowsByIds.mockResolvedValueOnce(
        new Map([
          [nullOrgChannelId, { id: nullOrgChannelId, organizationId: null, providerKey: 'google_calendar', externalIdentifier: 'null@example.test' }],
        ]),
      )

      const page2Res = await listSetups(
        makeReq(`/api/calendar_sync/setups?limit=1&cursor=${encodeURIComponent(page1.nextCursor)}`, { cookie: `om_selected_org=${ORG_B}` }),
      )
      expect(page2Res.status).toBe(200)
      const page2 = await page2Res.json()
      expect(page2.setups.map((s: { channelId: string }) => s.channelId)).toEqual([nullOrgChannelId])
      expect(typeof page2.nextCursor).toBe('string')

      // Page 3 (missing channel — terminal page)
      mockFindWithDecryption
        .mockResolvedValueOnce([
          { channelId: missingChannelId, organizationId: null, attempts: 1, createdAt: t3 },
        ])
        .mockResolvedValueOnce([])
      mockReadChannelRowsByIds.mockResolvedValueOnce(new Map())

      const page3Res = await listSetups(
        makeReq(`/api/calendar_sync/setups?limit=1&cursor=${encodeURIComponent(page2.nextCursor)}`, { cookie: `om_selected_org=${ORG_B}` }),
      )
      expect(page3Res.status).toBe(200)
      const page3 = await page3Res.json()
      expect(page3.setups.map((s: { channelId: string }) => s.channelId)).toEqual([missingChannelId])
      expect(page3.nextCursor).toBeUndefined()
    })

    it('builds a parameterized NOT EXISTS subquery in buildAllowedChannelScopeCondition with UUID sanitization', () => {
      const { Raw } = jest.requireActual('@mikro-orm/core') as typeof import('@mikro-orm/core')
      const { buildAllowedChannelScopeCondition } = jest.requireActual('../lib/channel-reader') as typeof import('../lib/channel-reader')
      const condition = buildAllowedChannelScopeCondition([` ${ORG_B} `, ORG_B, 'not-a-uuid', ORG_C])
      const allKeys: Array<string | symbol> = [...Object.keys(condition), ...Object.getOwnPropertySymbols(condition)]
      expect(allKeys).toHaveLength(1)
      const fragment = Raw.getKnownFragment(allKeys[0] as symbol)
      expect(fragment).toBeDefined()
      const sqlText = typeof fragment?.sql === 'function' ? fragment.sql('c0') : String(fragment?.sql ?? '')
      expect(sqlText).toContain('not exists')
      expect(sqlText).toContain('"communication_channels"')
      expect(fragment?.params).toEqual([`{${ORG_B},${ORG_C}}`])

      // Empty or all-invalid list compiles to empty uuid[] literal (fail-closed)
      const emptyCondition = buildAllowedChannelScopeCondition(['invalid-org'])
      const emptyKeys: Array<string | symbol> = [
        ...Object.keys(emptyCondition),
        ...Object.getOwnPropertySymbols(emptyCondition),
      ]
      expect(emptyKeys).toHaveLength(1)
      const emptyFragment = Raw.getKnownFragment(emptyKeys[0] as symbol)
      expect(emptyFragment?.params).toEqual(['{}'])
    })

    it('rejects unresolved sentinel on superadmin, __all__ selectedId, and narrows multi-org body organizationId on POST /setups/retry', async () => {
      // Unresolved scope sentinel (tenantId: null) on superadmin with auth.tenantId set -> 400
      mockGetAuthFromRequest.mockResolvedValueOnce({
        sub: USER_ID,
        tenantId: TENANT_ID,
        orgId: ORG_A,
        isSuperAdmin: true,
      })
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
        tenantId: null,
        selectedId: null,
        filterIds: null,
        allowedIds: null,
      })
      const unresolvedRes = await retrySetup(
        makeReq('/api/calendar_sync/setups/retry', {
          method: 'POST',
          body: { channelId: CHANNEL_ID },
        }),
      )
      expect(unresolvedRes.status).toBe(400)
      expect(await unresolvedRes.json()).toMatchObject({ code: 'organization_scope_required' })

      // Synthetic __all__ selectedId -> 403
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
        tenantId: TENANT_ID,
        selectedId: '__all__',
        filterIds: null,
        allowedIds: null,
      })
      const allSelectedRes = await retrySetup(
        makeReq('/api/calendar_sync/setups/retry', {
          method: 'POST',
          body: { channelId: CHANNEL_ID },
        }),
      )
      expect(allSelectedRes.status).toBe(403)

      // Multi-org [ORG_A, ORG_B] under __all__ with explicit body organizationId: ORG_B masks channel in ORG_A with 404
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
        tenantId: TENANT_ID,
        selectedId: null,
        filterIds: [ORG_A, ORG_B],
        allowedIds: [ORG_A, ORG_B],
      })
      mockReadChannelRow.mockResolvedValueOnce({
        id: CHANNEL_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_A,
        userId: USER_ID,
        providerKey: 'google_calendar',
        status: 'connected',
        deletedAt: null,
      })
      const crossOrgBodyRes = await retrySetup(
        makeReq('/api/calendar_sync/setups/retry', {
          method: 'POST',
          cookie: 'om_selected_org=__all__',
          body: { channelId: CHANNEL_ID, organizationId: ORG_B },
        }),
      )
      expect(crossOrgBodyRes.status).toBe(404)
    })
  })

  describe('superadmin tenant switching, __all__ body forgery, and non-object JSON guards', () => {
    it('does not pair a superadmin home org from Tenant A with switched Tenant B on GET /providers, GET /setups, or GET /settings', async () => {
      registerCalendarProviderAdapter(new FakeCalendarProviderAdapter({ providerKey: 'google_calendar' }))
      mockGetChannelAdapter.mockReturnValue({
        providerKey: 'google_calendar',
        channelType: 'calendar',
        buildOAuthAuthorizeUrl: jest.fn(),
      })
      const switchedSuperAdmin = {
        sub: USER_ID,
        tenantId: TENANT_ID,
        actorTenantId: TENANT_ID,
        orgId: ORG_A,
        actorOrgId: ORG_A,
        isSuperAdmin: true,
      }
      expect(resolveSuperAdminHomeOrgForTenant(switchedSuperAdmin, OTHER_TENANT_ID)).toBeNull()
      expect(resolveSuperAdminHomeOrgForTenant(switchedSuperAdmin, TENANT_ID)).toBe(ORG_A)

      mockGetAuthFromRequest.mockResolvedValue(switchedSuperAdmin)
      mockResolveOrganizationScopeForRequest.mockResolvedValue({
        tenantId: OTHER_TENANT_ID,
        selectedId: null,
        filterIds: null,
        allowedIds: null,
      })

      const providersRes = await listProviders(makeReq('/api/calendar_sync/providers'))
      expect(providersRes.status).toBe(200)
      expect(mockIsEnabled).not.toHaveBeenCalledWith('channel_google_calendar', {
        tenantId: OTHER_TENANT_ID,
        organizationId: ORG_A,
      })

      const settingsRes = await getSettings(makeReq('/api/calendar_sync/settings'))
      expect(settingsRes.status).toBe(400)
      expect(await settingsRes.json()).toMatchObject({ code: 'organization_scope_required' })
    })

    it('supports superadmin with tenantId: null + switched scope.tenantId on POST /setups/retry and rejects forged body orgId under __all__', async () => {
      mockGetAuthFromRequest.mockResolvedValue({
        sub: USER_ID,
        tenantId: null,
        orgId: null,
        isSuperAdmin: true,
      })
      mockResolveOrganizationScopeForRequest
        .mockResolvedValueOnce({
          tenantId: OTHER_TENANT_ID,
          selectedId: null,
          filterIds: null,
          allowedIds: null,
        })
        .mockResolvedValueOnce({
          tenantId: OTHER_TENANT_ID,
          selectedId: null,
          filterIds: [],
          allowedIds: null,
          selectionRejected: true,
        })

      const forgedUnderAllRes = await retrySetup(
        makeReq('/api/calendar_sync/setups/retry', {
          method: 'POST',
          cookie: 'om_selected_org=__all__',
          body: { channelId: CHANNEL_ID, organizationId: ORG_C },
        }),
      )
      expect(forgedUnderAllRes.status).toBe(403)

      // Conflicting organizationId and organization_id rejected with 403
      mockGetAuthFromRequest.mockResolvedValue({
        sub: USER_ID,
        tenantId: TENANT_ID,
        orgId: ORG_A,
      })
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
        tenantId: TENANT_ID,
        selectedId: null,
        filterIds: [ORG_A, ORG_B],
        allowedIds: [ORG_A, ORG_B],
      })
      const conflictRes = await retrySetup(
        makeReq('/api/calendar_sync/setups/retry', {
          method: 'POST',
          body: { channelId: CHANNEL_ID, organizationId: ORG_A, organization_id: ORG_B },
        }),
      )
      expect(conflictRes.status).toBe(403)

      // Superadmin with tenantId: null succeeds on switched tenant channel when body has no forged orgId
      mockGetAuthFromRequest.mockResolvedValue({
        sub: USER_ID,
        tenantId: null,
        orgId: null,
        isSuperAdmin: true,
      })
      mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
        tenantId: OTHER_TENANT_ID,
        selectedId: ORG_B,
        filterIds: [ORG_B],
        allowedIds: null,
      })
      mockReadChannelRow.mockResolvedValue({
        id: CHANNEL_ID,
        tenantId: OTHER_TENANT_ID,
        organizationId: ORG_B,
        userId: USER_ID,
        providerKey: 'google_calendar',
        status: 'connected',
        deletedAt: null,
      })
      mockFindOne
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          channelId: CHANNEL_ID,
          tenantId: OTHER_TENANT_ID,
          organizationId: ORG_B,
          userId: USER_ID,
          lastError: null,
        })
      const okSwitchedRes = await retrySetup(
        makeReq('/api/calendar_sync/setups/retry', {
          method: 'POST',
          cookie: `om_selected_org=${ORG_B}`,
          body: { channelId: CHANNEL_ID },
        }),
      )
      expect(okSwitchedRes.status).toBe(200)
      expect(mockReadChannelRow).toHaveBeenCalledWith(expect.anything(), CHANNEL_ID, OTHER_TENANT_ID)
    })

    it('rejects non-object JSON payloads on POST /events/[id]/promote and POST /setups/retry with 400', async () => {
      for (const payload of [[], null, 'str', 123]) {
        const promoteRes = await promoteEvent(
          makeReq(`/api/calendar_sync/events/${EVENT_ID}/promote`, {
            method: 'POST',
            cookie: `om_selected_org=${ORG_B}`,
            body: payload,
          }),
          { params: { id: EVENT_ID } },
        )
        expect(promoteRes.status).toBe(400)

        const retryRes = await retrySetup(
          makeReq('/api/calendar_sync/setups/retry', {
            method: 'POST',
            cookie: `om_selected_org=${ORG_B}`,
            body: payload,
          }),
        )
        expect(retryRes.status).toBe(400)
      }
      expect(mockExecute).not.toHaveBeenCalled()
    })
  })
})
