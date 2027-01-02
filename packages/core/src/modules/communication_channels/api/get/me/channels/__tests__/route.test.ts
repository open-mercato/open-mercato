/** @jest-environment node */

// Regression for https://github.com/open-mercato/open-mercato/issues/4980 — the
// profile grid had no capability information in its row payload, so it fell back
// to `providerKey === 'gmail'` and labelled every other provider "Polling only".
// The serializer now ships the two adapter facts the column actually needs.

const tenantId = '11111111-1111-4111-8111-111111111111'
const otherTenantId = '99999999-9999-4999-8999-999999999999'
const organizationId = '22222222-2222-4222-8222-222222222222'
const selectedOrgId = '44444444-4444-4444-8444-444444444444'
const secondOrgId = '55555555-5555-4555-8555-555555555555'
const userId = '33333333-3333-4333-8333-333333333333'

const findWithDecryptionMock = jest.fn()
const getAuthFromRequestMock = jest.fn()
const resolveOrganizationScopeForRequestMock = jest.fn()
const isSelectionRejectedByFeatureScopeMock = jest.fn()
const adapterGetMock = jest.fn()
const scheduleActiveMock = jest.fn()
const scheduleExistsMock = jest.fn()
const reportErrorMock = jest.fn()

const em = { fork: () => em }

function defaultResolve(name: string) {
  if (name === 'em') return em
  if (name === 'channelAdapterRegistry') return { get: adapterGetMock }
  if (name === 'schedulerService') return { isActive: scheduleActiveMock, exists: scheduleExistsMock }
  throw new Error(`Unexpected container resolve: ${name}`)
}

const hasRegistrationMock = jest.fn((name: string) => name === 'schedulerService')

type TestService = ReturnType<typeof defaultResolve> | { exists: typeof scheduleExistsMock }
const container = { resolve: jest.fn<TestService, [string]>(defaultResolve), hasRegistration: hasRegistrationMock }

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => getAuthFromRequestMock(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => resolveOrganizationScopeForRequestMock(...args),
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => isSelectionRejectedByFeatureScopeMock(...args),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: reportErrorMock }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
}))

import { GET } from '../route'
import { bindVerifiedReadUser } from '@open-mercato/shared/lib/ai/session-user'
import { pollTickScheduleId } from '../../../../../lib/automatic-sync'

type SerializedChannel = {
  providerKey: string
  supportsRealtimePush: boolean
  supportsPushRegistration: boolean
  supportsAttachments: boolean
  pushStatus: string | null
  pushExpiresAt: string | null
  pushExpired: boolean
}

function channel(providerKey: string, capabilities: Record<string, unknown> | null) {
  return {
    id: `channel-${providerKey}`,
    providerKey,
    channelType: providerKey === 'discord' ? 'chat' : 'email',
    displayName: `${providerKey} channel`,
    externalIdentifier: null,
    isPrimary: false,
    isActive: true,
    status: 'connected',
    lastError: null,
    pollIntervalSeconds: capabilities?.realtimePush === false ? 300 : null,
    lastPolledAt: null,
    channelState: null,
    capabilities,
    createdAt: null,
  }
}

async function invoke(): Promise<SerializedChannel[]> {
  const response = await GET(new Request('http://localhost/api/communication_channels/me/channels'))
  expect(response.status).toBe(200)
  const body = (await response.json()) as { items: SerializedChannel[] }
  return body.items
}

describe('communication_channels me/channels route', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    container.resolve.mockImplementation(defaultResolve)
    hasRegistrationMock.mockImplementation((name: string) => name === 'schedulerService')
    scheduleActiveMock.mockResolvedValue(true)
    scheduleExistsMock.mockResolvedValue(true)
    getAuthFromRequestMock.mockResolvedValue({ sub: userId, tenantId, orgId: organizationId })
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      tenantId,
      selectedId: organizationId,
      filterIds: [organizationId],
      allowedIds: [organizationId],
    })
    isSelectionRejectedByFeatureScopeMock.mockReturnValue(false)
    // Gmail is the one provider implementing `registerPush`; a gateway provider
    // such as Discord implements none but declares real-time push.
    adapterGetMock.mockImplementation((providerKey: string) =>
      providerKey === 'gmail' ? { registerPush: jest.fn() } : {},
    )
  })

  it('never queries a personal mailbox using raw key owner or acting-user metadata', async () => {
    getAuthFromRequestMock.mockResolvedValue({
      sub: 'api_key:key-1', isApiKey: true, keyId: 'key-1', userId, tenantId, orgId: organizationId,
    })
    await expect(invoke()).resolves.toEqual([])
    expect(findWithDecryptionMock).not.toHaveBeenCalled()
  })

  it('queries a verified session user’s mailbox with the current tenant and organization', async () => {
    const auth = { sub: 'api_key:key-1', isApiKey: true, keyId: 'key-1', userId, tenantId, orgId: organizationId }
    bindVerifiedReadUser(auth, { userId: auth.sub, principalApiKeyId: auth.keyId, apiKeyUserId: userId })
    getAuthFromRequestMock.mockResolvedValue(auth)
    findWithDecryptionMock.mockResolvedValue([])
    await invoke()
    expect(findWithDecryptionMock.mock.calls[0][2]).toEqual({ userId, tenantId, organizationId, deletedAt: null })
  })

  it('reports a realtimePush provider as push-driven and not push-registerable', async () => {
    findWithDecryptionMock.mockResolvedValue([channel('discord', { realtimePush: true })])

    const [row] = await invoke()

    expect(row.supportsRealtimePush).toBe(true)
    expect(row.supportsPushRegistration).toBe(false)
  })

  it('reports whether the adapter can send attachments', async () => {
    adapterGetMock.mockImplementation((providerKey: string) =>
      providerKey === 'gmail' ? { capabilities: { fileSharing: true } } : { capabilities: { fileSharing: false } },
    )
    findWithDecryptionMock.mockResolvedValue([channel('gmail', null), channel('discord', null)])

    const rows = await invoke()

    expect(rows.map((row) => row.supportsAttachments)).toEqual([true, false])
  })

  it('reports a polling provider as not push-driven', async () => {
    findWithDecryptionMock.mockResolvedValue([channel('imap', { realtimePush: false })])

    const [row] = await invoke()

    expect(row.supportsRealtimePush).toBe(false)
    expect(row.supportsPushRegistration).toBe(false)
  })

  it('keeps Gmail push-registerable while it stays hub-polled', async () => {
    findWithDecryptionMock.mockResolvedValue([channel('gmail', { realtimePush: false })])

    const [row] = await invoke()

    expect(row.supportsRealtimePush).toBe(false)
    expect(row.supportsPushRegistration).toBe(true)
  })

  it('defaults a channel with no stored capabilities to push-driven, matching the poll worker', async () => {
    findWithDecryptionMock.mockResolvedValue([channel('slack', null)])

    const [row] = await invoke()

    expect(row.supportsRealtimePush).toBe(true)
  })

  it('degrades to not-registerable when the adapter registry is unavailable', async () => {
    container.resolve.mockImplementation((name: string) => {
      if (name === 'em') return em
      throw new Error('registry missing')
    })
    findWithDecryptionMock.mockResolvedValue([channel('gmail', { realtimePush: false })])

    const [row] = await invoke()

    expect(row.supportsPushRegistration).toBe(false)
  })

  // Regression for https://github.com/open-mercato/open-mercato/issues/8804 — an app
  // without the scheduler module, or whose organization never got its poll tick, never
  // polls mailboxes, and the profile page must say so.
  async function readAutomaticSyncEnabled(): Promise<boolean> {
    const response = await GET(new Request('http://localhost/api/communication_channels/me/channels'))
    const body = (await response.json()) as { automaticSyncEnabled: boolean }
    return body.automaticSyncEnabled
  }

  it("reports automatic sync as enabled when the organization's poll tick is active", async () => {
    findWithDecryptionMock.mockResolvedValue([])

    expect(await readAutomaticSyncEnabled()).toBe(true)
    expect(scheduleActiveMock).toHaveBeenCalledWith(pollTickScheduleId(organizationId))
    expect(scheduleExistsMock).not.toHaveBeenCalled()
  })

  it('reports automatic sync as disabled when the scheduler module is not enabled', async () => {
    hasRegistrationMock.mockReturnValue(false)
    findWithDecryptionMock.mockResolvedValue([channel('imap', { realtimePush: false })])

    expect(await readAutomaticSyncEnabled()).toBe(false)
    expect(scheduleActiveMock).not.toHaveBeenCalled()
  })

  it("reports automatic sync as disabled when the organization's poll tick is missing, disabled, or deleted", async () => {
    scheduleActiveMock.mockResolvedValue(false)
    findWithDecryptionMock.mockResolvedValue([channel('imap', { realtimePush: false })])

    expect(await readAutomaticSyncEnabled()).toBe(false)
  })

  it('falls back to exists() on a scheduler that predates isActive()', async () => {
    container.resolve.mockImplementation((name: string) =>
      name === 'schedulerService' ? { exists: scheduleExistsMock } : defaultResolve(name),
    )
    scheduleExistsMock.mockResolvedValue(false)
    findWithDecryptionMock.mockResolvedValue([])

    expect(await readAutomaticSyncEnabled()).toBe(false)
    expect(scheduleExistsMock).toHaveBeenCalledWith(pollTickScheduleId(organizationId))
  })

  it('reports module availability without a schedule lookup when no organization is in scope', async () => {
    getAuthFromRequestMock.mockResolvedValue({ sub: userId, tenantId, orgId: null })
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      tenantId,
      selectedId: null,
      filterIds: null,
      allowedIds: null,
    })
    findWithDecryptionMock.mockResolvedValue([])

    expect(await readAutomaticSyncEnabled()).toBe(true)
    expect(scheduleActiveMock).not.toHaveBeenCalled()
  })

  it('keeps the page quiet and reports the error when the schedule lookup fails', async () => {
    scheduleActiveMock.mockRejectedValue(new Error('db down'))
    findWithDecryptionMock.mockResolvedValue([])

    expect(await readAutomaticSyncEnabled()).toBe(true)
    expect(reportErrorMock).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ code: 'communication_channels.automatic_sync_probe_failed' }),
    )
  })

  // Regression for https://github.com/open-mercato/open-mercato/issues/8943 — a
  // Gmail watch lapses after ~7 days, but `pushStatus` stays 'active' until a
  // register/renew call rewrites it, so the stored value alone hid the expiry.
  describe('push watch expiry', () => {
    const now = Date.parse('2026-11-06T12:00:00.000Z')
    const dayMs = 24 * 60 * 60 * 1000

    beforeEach(() => {
      jest.spyOn(Date, 'now').mockReturnValue(now)
    })

    afterEach(() => {
      jest.restoreAllMocks()
    })

    function gmailWithState(channelState: Record<string, unknown> | null) {
      return { ...channel('gmail', { realtimePush: false }), channelState }
    }

    it('flags an active watch whose expiration has passed as expired', async () => {
      const watchExpirationMs = now - 70 * dayMs
      findWithDecryptionMock.mockResolvedValue([
        gmailWithState({ pushStatus: 'active', watchExpirationMs }),
      ])

      const [row] = await invoke()

      expect(row.pushStatus).toBe('active')
      expect(row.pushExpired).toBe(true)
      expect(row.pushExpiresAt).toBe(new Date(watchExpirationMs).toISOString())
    })

    it('keeps an active watch that has not expired yet as live', async () => {
      const watchExpirationMs = now + 3 * dayMs
      findWithDecryptionMock.mockResolvedValue([
        gmailWithState({ pushStatus: 'active', watchExpirationMs }),
      ])

      const [row] = await invoke()

      expect(row.pushExpired).toBe(false)
      expect(row.pushExpiresAt).toBe(new Date(watchExpirationMs).toISOString())
    })

    it('does not flag expiry when no expiration is stored', async () => {
      findWithDecryptionMock.mockResolvedValue([gmailWithState({ pushStatus: 'active' })])

      const [row] = await invoke()

      expect(row.pushExpired).toBe(false)
      expect(row.pushExpiresAt).toBeNull()
    })

    it('leaves a failed registration to the failed state rather than calling it expired', async () => {
      findWithDecryptionMock.mockResolvedValue([
        gmailWithState({ pushStatus: 'failed', watchExpirationMs: now - dayMs }),
      ])

      const [row] = await invoke()

      expect(row.pushStatus).toBe('failed')
      expect(row.pushExpired).toBe(false)
    })
  })

  it('rejects an unauthenticated caller', async () => {
    getAuthFromRequestMock.mockResolvedValue(null)

    const response = await GET(new Request('http://localhost/api/communication_channels/me/channels'))

    expect(response.status).toBe(401)
    expect(resolveOrganizationScopeForRequestMock).not.toHaveBeenCalled()
    expect(findWithDecryptionMock).not.toHaveBeenCalled()
  })

  describe('authorized organization scope enforcement (#14891)', () => {
    it('scopes query, decryption, and automaticSyncEnabled to resolved selectedId instead of raw home auth.orgId', async () => {
      getAuthFromRequestMock.mockResolvedValue({ sub: userId, tenantId, orgId: organizationId })
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        tenantId,
        selectedId: selectedOrgId,
        filterIds: [selectedOrgId],
        allowedIds: [selectedOrgId],
      })
      findWithDecryptionMock.mockResolvedValue([channel('gmail', { realtimePush: false })])

      const req = new Request('http://localhost/api/communication_channels/me/channels', {
        headers: { cookie: `om_selected_org=${selectedOrgId}` },
      })
      const response = await GET(req)

      expect(response.status).toBe(200)
      expect(resolveOrganizationScopeForRequestMock).toHaveBeenCalledWith({
        container,
        auth: { sub: userId, tenantId, orgId: organizationId },
        request: req,
      })
      expect(findWithDecryptionMock).toHaveBeenCalledWith(
        em,
        expect.anything(),
        {
          tenantId,
          organizationId: selectedOrgId,
          userId,
          deletedAt: null,
        },
        { orderBy: { createdAt: 'desc' } },
        { tenantId, organizationId: selectedOrgId },
      )
      expect(scheduleActiveMock).toHaveBeenCalledWith(pollTickScheduleId(selectedOrgId))
      expect(scheduleActiveMock).not.toHaveBeenCalledWith(pollTickScheduleId(organizationId))
    })

    it('uses the sole allowed organization when selectedId is null and home org is outside scope', async () => {
      getAuthFromRequestMock.mockResolvedValue({ sub: userId, tenantId, orgId: organizationId })
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        tenantId,
        selectedId: null,
        filterIds: [selectedOrgId],
        allowedIds: [selectedOrgId],
      })
      findWithDecryptionMock.mockResolvedValue([])

      const response = await GET(new Request('http://localhost/api/communication_channels/me/channels'))

      expect(response.status).toBe(200)
      expect(findWithDecryptionMock).toHaveBeenCalledWith(
        em,
        expect.anything(),
        {
          tenantId,
          organizationId: selectedOrgId,
          userId,
          deletedAt: null,
        },
        { orderBy: { createdAt: 'desc' } },
        { tenantId, organizationId: selectedOrgId },
      )
      expect(scheduleActiveMock).toHaveBeenCalledWith(pollTickScheduleId(selectedOrgId))
      expect(scheduleActiveMock).not.toHaveBeenCalledWith(pollTickScheduleId(organizationId))
    })

    it('scopes to $in for a finite multi-organization scope and never probes raw auth.orgId', async () => {
      getAuthFromRequestMock.mockResolvedValue({ sub: userId, tenantId, orgId: organizationId })
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        tenantId,
        selectedId: null,
        filterIds: [selectedOrgId, secondOrgId],
        allowedIds: [selectedOrgId, secondOrgId],
      })
      findWithDecryptionMock.mockResolvedValue([])

      const response = await GET(new Request('http://localhost/api/communication_channels/me/channels'))

      expect(response.status).toBe(200)
      expect(findWithDecryptionMock).toHaveBeenCalledWith(
        em,
        expect.anything(),
        {
          tenantId,
          organizationId: { $in: [selectedOrgId, secondOrgId] },
          userId,
          deletedAt: null,
        },
        { orderBy: { createdAt: 'desc' } },
        { tenantId, organizationId: null },
      )
      expect(scheduleActiveMock).not.toHaveBeenCalled()
    })

    it('scopes to selected parent + descendant filterIds while probing selectedId for automaticSyncEnabled', async () => {
      getAuthFromRequestMock.mockResolvedValue({ sub: userId, tenantId, orgId: organizationId })
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        tenantId,
        selectedId: selectedOrgId,
        filterIds: [selectedOrgId, secondOrgId],
        allowedIds: [selectedOrgId, secondOrgId],
      })
      findWithDecryptionMock.mockResolvedValue([])

      const response = await GET(new Request('http://localhost/api/communication_channels/me/channels'))

      expect(response.status).toBe(200)
      expect(findWithDecryptionMock).toHaveBeenCalledWith(
        em,
        expect.anything(),
        {
          tenantId,
          organizationId: { $in: [selectedOrgId, secondOrgId] },
          userId,
          deletedAt: null,
        },
        { orderBy: { createdAt: 'desc' } },
        { tenantId, organizationId: selectedOrgId },
      )
      expect(scheduleActiveMock).toHaveBeenCalledWith(pollTickScheduleId(selectedOrgId))
    })

    it('omits organizationId filter under unrestricted All Organizations and does not fall back to auth.orgId', async () => {
      getAuthFromRequestMock.mockResolvedValue({ sub: userId, tenantId, orgId: organizationId })
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        tenantId,
        selectedId: null,
        filterIds: null,
        allowedIds: null,
      })
      findWithDecryptionMock.mockResolvedValue([])

      const response = await GET(
        new Request('http://localhost/api/communication_channels/me/channels', {
          headers: { cookie: 'om_selected_org=__all__' },
        }),
      )

      expect(response.status).toBe(200)
      expect(findWithDecryptionMock).toHaveBeenCalledWith(
        em,
        expect.anything(),
        {
          tenantId,
          userId,
          deletedAt: null,
        },
        { orderBy: { createdAt: 'desc' } },
        { tenantId, organizationId: null },
      )
      expect(scheduleActiveMock).not.toHaveBeenCalled()
    })

    it('returns 422 organization_selection_invalid and expires om_selected_org on selectionRejected', async () => {
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        tenantId,
        selectedId: null,
        filterIds: [organizationId],
        allowedIds: [organizationId],
        selectionRejected: true,
      })

      const response = await GET(
        new Request('http://localhost/api/communication_channels/me/channels', {
          headers: { cookie: `om_selected_org=${secondOrgId}` },
        }),
      )

      expect(response.status).toBe(422)
      await expect(response.json()).resolves.toEqual({
        error: 'Your selected organization is no longer available. Please re-select an organization and try again.',
        code: 'organization_selection_invalid',
      })
      expect(response.headers.get('set-cookie')).toBe('om_selected_org=; Path=/; Max-Age=0; SameSite=Lax')
      expect(findWithDecryptionMock).not.toHaveBeenCalled()
      expect(scheduleActiveMock).not.toHaveBeenCalled()
    })

    it('returns 403 without clearing om_selected_org when selection is rejected by feature scope', async () => {
      const featureRejectedScope = {
        tenantId,
        selectedId: null,
        filterIds: [],
        allowedIds: [selectedOrgId],
        selectionRejected: true,
      }
      resolveOrganizationScopeForRequestMock.mockResolvedValue(featureRejectedScope)
      isSelectionRejectedByFeatureScopeMock.mockImplementation((scope) => scope === featureRejectedScope)

      const response = await GET(
        new Request('http://localhost/api/communication_channels/me/channels', {
          headers: { cookie: `om_selected_org=${organizationId}` },
        }),
      )

      expect(response.status).toBe(403)
      await expect(response.json()).resolves.toEqual({ error: 'Forbidden' })
      expect(response.headers.get('set-cookie')).toBeNull()
      expect(findWithDecryptionMock).not.toHaveBeenCalled()
      expect(scheduleActiveMock).not.toHaveBeenCalled()
    })

    it('fails closed with 403 on explicitly empty allowedIds even when selectionRejected is also true', async () => {
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        tenantId,
        selectedId: null,
        filterIds: [],
        allowedIds: [],
        selectionRejected: true,
      })

      const response = await GET(new Request('http://localhost/api/communication_channels/me/channels'))

      expect(response.status).toBe(403)
      await expect(response.json()).resolves.toEqual({ error: 'Forbidden' })
      expect(response.headers.get('set-cookie')).toBeNull()
      expect(findWithDecryptionMock).not.toHaveBeenCalled()
      expect(scheduleActiveMock).not.toHaveBeenCalled()
    })

    it('fails closed with 403 on explicitly empty filterIds', async () => {
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        tenantId,
        selectedId: null,
        filterIds: [],
        allowedIds: [selectedOrgId],
      })

      const response = await GET(new Request('http://localhost/api/communication_channels/me/channels'))

      expect(response.status).toBe(403)
      await expect(response.json()).resolves.toEqual({ error: 'Forbidden' })
      expect(findWithDecryptionMock).not.toHaveBeenCalled()
    })

    it('fails closed with 403 on missing or mismatched tenantId', async () => {
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
        tenantId: null,
        selectedId: selectedOrgId,
        filterIds: [selectedOrgId],
        allowedIds: [selectedOrgId],
      })
      const missingTenantRes = await GET(new Request('http://localhost/api/communication_channels/me/channels'))
      expect(missingTenantRes.status).toBe(403)

      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
        tenantId: otherTenantId,
        selectedId: selectedOrgId,
        filterIds: [selectedOrgId],
        allowedIds: [selectedOrgId],
      })
      const mismatchedTenantRes = await GET(new Request('http://localhost/api/communication_channels/me/channels'))
      expect(mismatchedTenantRes.status).toBe(403)
      expect(findWithDecryptionMock).not.toHaveBeenCalled()
    })

    it('fails closed with 403 when selectedId is outside allowedIds or filterIds', async () => {
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
        tenantId,
        selectedId: organizationId,
        filterIds: [organizationId],
        allowedIds: [selectedOrgId],
      })
      const outsideAllowed = await GET(new Request('http://localhost/api/communication_channels/me/channels'))
      expect(outsideAllowed.status).toBe(403)

      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
        tenantId,
        selectedId: organizationId,
        filterIds: [selectedOrgId],
        allowedIds: [organizationId, selectedOrgId],
      })
      const outsideFilter = await GET(new Request('http://localhost/api/communication_channels/me/channels'))
      expect(outsideFilter.status).toBe(403)
      expect(findWithDecryptionMock).not.toHaveBeenCalled()
    })

    it('reuses context.auth from the dispatcher without calling getAuthFromRequest again', async () => {
      const dispatcherAuth = { sub: userId, tenantId, orgId: organizationId }
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        tenantId,
        selectedId: selectedOrgId,
        filterIds: [selectedOrgId],
        allowedIds: [selectedOrgId],
      })
      findWithDecryptionMock.mockResolvedValue([])

      const req = new Request('http://localhost/api/communication_channels/me/channels', {
        headers: { cookie: `om_selected_org=${selectedOrgId}` },
      })
      const response = await GET(req, { auth: dispatcherAuth as never })

      expect(response.status).toBe(200)
      expect(getAuthFromRequestMock).not.toHaveBeenCalled()
      expect(resolveOrganizationScopeForRequestMock).toHaveBeenCalledWith({
        container,
        auth: dispatcherAuth,
        request: req,
      })
    })

    it('fails closed with 403 when filterIds and allowedIds have an empty intersection', async () => {
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        tenantId,
        selectedId: null,
        filterIds: [organizationId],
        allowedIds: [selectedOrgId],
      })

      const response = await GET(new Request('http://localhost/api/communication_channels/me/channels'))

      expect(response.status).toBe(403)
      await expect(response.json()).resolves.toEqual({ error: 'Forbidden' })
      expect(findWithDecryptionMock).not.toHaveBeenCalled()
    })

    it('enforces organization scope fail-closed responses before the unverified API key short-circuit', async () => {
      getAuthFromRequestMock.mockResolvedValue({
        sub: 'api_key:key-1',
        isApiKey: true,
        keyId: 'key-1',
        userId,
        tenantId,
        orgId: organizationId,
      })

      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
        tenantId,
        selectedId: null,
        filterIds: [],
        allowedIds: [],
      })
      const emptyScopeRes = await GET(new Request('http://localhost/api/communication_channels/me/channels'))
      expect(emptyScopeRes.status).toBe(403)

      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
        tenantId,
        selectedId: null,
        filterIds: [organizationId],
        allowedIds: [organizationId],
        selectionRejected: true,
      })
      const rejectedRes = await GET(
        new Request('http://localhost/api/communication_channels/me/channels', {
          headers: { cookie: `om_selected_org=${secondOrgId}` },
        }),
      )
      expect(rejectedRes.status).toBe(422)
      await expect(rejectedRes.json()).resolves.toEqual({
        error: 'Your selected organization is no longer available. Please re-select an organization and try again.',
        code: 'organization_selection_invalid',
      })
      expect(rejectedRes.headers.get('set-cookie')).toBe('om_selected_org=; Path=/; Max-Age=0; SameSite=Lax')
      expect(findWithDecryptionMock).not.toHaveBeenCalled()
      expect(scheduleActiveMock).not.toHaveBeenCalled()
    })

    it('scopes a verified session API key read to resolved selectedId instead of raw auth.orgId', async () => {
      const auth = {
        sub: 'api_key:key-1',
        isApiKey: true,
        keyId: 'key-1',
        userId,
        tenantId,
        orgId: organizationId,
      }
      bindVerifiedReadUser(auth, { userId: auth.sub, principalApiKeyId: auth.keyId, apiKeyUserId: userId })
      getAuthFromRequestMock.mockResolvedValue(auth)
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        tenantId,
        selectedId: selectedOrgId,
        filterIds: [selectedOrgId],
        allowedIds: [selectedOrgId],
      })
      findWithDecryptionMock.mockResolvedValue([])

      const response = await GET(
        new Request('http://localhost/api/communication_channels/me/channels', {
          headers: { cookie: `om_selected_org=${selectedOrgId}` },
        }),
      )

      expect(response.status).toBe(200)
      expect(findWithDecryptionMock).toHaveBeenCalledWith(
        em,
        expect.anything(),
        {
          tenantId,
          organizationId: selectedOrgId,
          userId,
          deletedAt: null,
        },
        { orderBy: { createdAt: 'desc' } },
        { tenantId, organizationId: selectedOrgId },
      )
      expect(scheduleActiveMock).toHaveBeenCalledWith(pollTickScheduleId(selectedOrgId))
      expect(scheduleActiveMock).not.toHaveBeenCalledWith(pollTickScheduleId(organizationId))
    })
  })
})
