/** @jest-environment node */

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '99999999-9999-4999-8999-999999999999'
const HOME_ORG_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_ORG_ID = '33333333-3333-4333-8333-333333333333'
const THIRD_ORG_ID = '44444444-4444-4444-8444-444444444444'
const USER_ID = '55555555-5555-4555-8555-555555555555'
const OTHER_USER_ID = '66666666-6666-4666-8666-666666666666'
const CHANNEL_ID = '77777777-7777-4777-8777-777777777777'

const findOneWithDecryptionMock = jest.fn()
const resolveOrganizationScopeForRequestMock = jest.fn()
const isSelectionRejectedByFeatureScopeMock = jest.fn()
const loadAclMock = jest.fn()
const reportTelemetryErrorMock = jest.fn()

const em = { fork: () => em }
const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'em') return em
    if (name === 'rbacService') return { loadAcl: loadAclMock }
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => reportTelemetryErrorMock(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => resolveOrganizationScopeForRequestMock(...args),
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => isSelectionRejectedByFeatureScopeMock(...args),
}))

import { loadDiscordChannelForRequest } from '../channel-access'

function makeRequest(method: 'GET' | 'PUT' = 'PUT', selectedOrgId?: string): Request {
  const headers: Record<string, string> = {}
  if (selectedOrgId) {
    headers.cookie = `om_selected_org=${encodeURIComponent(selectedOrgId)}`
  }
  return new Request(`http://localhost/api/channel_discord/channels/${CHANNEL_ID}/ai-auto-reply`, {
    method,
    headers,
  })
}

function makeChannel(overrides: Partial<{
  id: string
  organizationId: string | null
  userId: string | null
  displayName: string
}> = {}) {
  return {
    id: CHANNEL_ID,
    organizationId: OTHER_ORG_ID,
    userId: USER_ID,
    displayName: 'Discord bot',
    ...overrides,
  }
}

describe('loadDiscordChannelForRequest — authorized organization scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    isSelectionRejectedByFeatureScopeMock.mockReturnValue(false)
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: OTHER_ORG_ID,
      filterIds: [OTHER_ORG_ID],
      allowedIds: [HOME_ORG_ID, OTHER_ORG_ID],
    })
    findOneWithDecryptionMock.mockResolvedValue(makeChannel())
    loadAclMock.mockResolvedValue({
      isSuperAdmin: false,
      features: ['communication_channels.manage'],
      organizations: [HOME_ORG_ID, OTHER_ORG_ID],
    })
  })

  it('scopes lookup, decryption, and returned access to the selected organization instead of home auth.orgId', async () => {
    const req = makeRequest('PUT', OTHER_ORG_ID)
    const auth = { sub: USER_ID, tenantId: TENANT_ID, orgId: HOME_ORG_ID }

    const result = await loadDiscordChannelForRequest({
      container: container as never,
      req,
      auth,
      channelId: CHANNEL_ID,
      mode: 'manage',
    })

    expect('response' in result).toBe(false)
    if (!('response' in result)) {
      expect(result.rbacOrganizationId).toBe(OTHER_ORG_ID)
      expect(result.organizationIds).toEqual([OTHER_ORG_ID])
      expect(result.organizationScope).toEqual({
        tenantId: TENANT_ID,
        selectedId: OTHER_ORG_ID,
        filterIds: [OTHER_ORG_ID],
        allowedIds: [HOME_ORG_ID, OTHER_ORG_ID],
      })
    }

    const [, , where, , decryptionScope] = findOneWithDecryptionMock.mock.calls[0]
    expect(where).toMatchObject({
      id: CHANNEL_ID,
      tenantId: TENANT_ID,
      providerKey: 'discord',
      deletedAt: null,
      $or: [{ organizationId: { $in: [OTHER_ORG_ID] } }, { organizationId: null }],
    })
    expect(decryptionScope).toEqual({ tenantId: TENANT_ID, organizationId: OTHER_ORG_ID })
    // Personal channel management is strict owner-only and skips redundant ACL lookup.
    expect(loadAclMock).not.toHaveBeenCalled()
  })

  it('never falls back to home auth.orgId when home org is outside allowedIds (including shared-channel RBAC)', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [OTHER_ORG_ID],
      allowedIds: [OTHER_ORG_ID],
    })
    findOneWithDecryptionMock.mockResolvedValue(
      makeChannel({ organizationId: null, userId: null }),
    )

    const result = await loadDiscordChannelForRequest({
      container: container as never,
      req: makeRequest('PUT'),
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: HOME_ORG_ID },
      channelId: CHANNEL_ID,
      mode: 'manage',
    })

    expect('response' in result).toBe(false)
    if (!('response' in result)) {
      expect(result.rbacOrganizationId).toBe(OTHER_ORG_ID)
      expect(result.organizationIds).toEqual([OTHER_ORG_ID])
    }
    const [, , , , decryptionScope] = findOneWithDecryptionMock.mock.calls[0]
    expect(decryptionScope).toEqual({ tenantId: TENANT_ID, organizationId: OTHER_ORG_ID })
    expect(loadAclMock).toHaveBeenCalledWith(USER_ID, {
      tenantId: TENANT_ID,
      organizationId: OTHER_ORG_ID,
    })
  })

  it('anchors RBAC and returned rbacOrganizationId to the loaded channel organization for multi-org callers without falling back to home auth.orgId', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [OTHER_ORG_ID, THIRD_ORG_ID],
      allowedIds: [OTHER_ORG_ID, THIRD_ORG_ID],
    })
    findOneWithDecryptionMock.mockResolvedValue(
      makeChannel({ organizationId: THIRD_ORG_ID, userId: null }),
    )

    const result = await loadDiscordChannelForRequest({
      container: container as never,
      req: makeRequest('PUT'),
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: HOME_ORG_ID },
      channelId: CHANNEL_ID,
      mode: 'manage',
    })

    expect('response' in result).toBe(false)
    if (!('response' in result)) {
      expect(result.rbacOrganizationId).toBe(THIRD_ORG_ID)
      expect(result.organizationIds).toEqual([OTHER_ORG_ID, THIRD_ORG_ID])
    }
    const [, , , , decryptionScope] = findOneWithDecryptionMock.mock.calls[0]
    expect(decryptionScope).toEqual({ tenantId: TENANT_ID, organizationId: null })
    expect(loadAclMock).toHaveBeenCalledWith(USER_ID, {
      tenantId: TENANT_ID,
      organizationId: THIRD_ORG_ID,
    })
  })

  it('passes tenantWide: true to RBAC for tenant-wide shared channels when targetOrganizationId is null, preventing org-restricted role borrowing', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: null,
      allowedIds: null,
    })
    findOneWithDecryptionMock.mockResolvedValue(
      makeChannel({ organizationId: null, userId: null }),
    )

    const result = await loadDiscordChannelForRequest({
      container: container as never,
      req: makeRequest('PUT'),
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: HOME_ORG_ID },
      channelId: CHANNEL_ID,
      mode: 'manage',
    })

    expect('response' in result).toBe(false)
    if (!('response' in result)) {
      expect(result.rbacOrganizationId).toBeNull()
      expect(result.organizationIds).toBeNull()
    }
    const [, , where] = findOneWithDecryptionMock.mock.calls[0]
    expect(where).not.toHaveProperty('$or')
    expect(loadAclMock).toHaveBeenCalledWith(USER_ID, {
      tenantId: TENANT_ID,
      organizationId: null,
      tenantWide: true,
    })
  })

  it('honors acl.isSuperAdmin even when acl.features is empty on shared channel management', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: null,
      allowedIds: null,
    })
    findOneWithDecryptionMock.mockResolvedValue(
      makeChannel({ organizationId: null, userId: null }),
    )
    loadAclMock.mockResolvedValueOnce({
      isSuperAdmin: true,
      features: [],
      organizations: null,
    })

    const result = await loadDiscordChannelForRequest({
      container: container as never,
      req: makeRequest('PUT'),
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: HOME_ORG_ID },
      channelId: CHANNEL_ID,
      mode: 'manage',
    })

    expect('response' in result).toBe(false)
    expect(loadAclMock).toHaveBeenCalledWith(USER_ID, {
      tenantId: TENANT_ID,
      organizationId: null,
      tenantWide: true,
    })
  })

  it('rejects a stale or unauthorized organization selection with 422 and clears cookie on GET only', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [HOME_ORG_ID],
      allowedIds: [HOME_ORG_ID],
      selectionRejected: true,
    })

    const getRes = await loadDiscordChannelForRequest({
      container: container as never,
      req: makeRequest('GET', THIRD_ORG_ID),
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: HOME_ORG_ID },
      channelId: CHANNEL_ID,
      mode: 'read',
    })
    expect('response' in getRes).toBe(true)
    if ('response' in getRes) {
      expect(getRes.response.status).toBe(422)
      await expect(getRes.response.json()).resolves.toMatchObject({
        code: 'organization_selection_invalid',
      })
      expect(getRes.response.headers.get('set-cookie')).toContain('om_selected_org=;')
      expect(getRes.response.headers.get('set-cookie')).toContain('Max-Age=0')
    }

    const putRes = await loadDiscordChannelForRequest({
      container: container as never,
      req: makeRequest('PUT', THIRD_ORG_ID),
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: HOME_ORG_ID },
      channelId: CHANNEL_ID,
      mode: 'manage',
    })
    expect('response' in putRes).toBe(true)
    if ('response' in putRes) {
      expect(putRes.response.status).toBe(422)
      await expect(putRes.response.json()).resolves.toMatchObject({
        code: 'organization_selection_invalid',
      })
      expect(putRes.response.headers.get('set-cookie')).toBeNull()
    }

    expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
  })

  it('returns 403 when selection was rejected by feature scope', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [],
      allowedIds: [OTHER_ORG_ID],
      selectionRejected: true,
    })
    isSelectionRejectedByFeatureScopeMock.mockReturnValue(true)

    const result = await loadDiscordChannelForRequest({
      container: container as never,
      req: makeRequest('GET', HOME_ORG_ID),
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: HOME_ORG_ID },
      channelId: CHANNEL_ID,
      mode: 'read',
    })

    expect('response' in result).toBe(true)
    if ('response' in result) {
      expect(result.response.status).toBe(403)
      expect(result.response.headers.get('set-cookie')).toBeNull()
    }
    expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
  })

  it('returns 403 on explicitly empty organization scope without touching the database', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [],
      allowedIds: [],
    })

    const result = await loadDiscordChannelForRequest({
      container: container as never,
      req: makeRequest('PUT'),
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: HOME_ORG_ID },
      channelId: CHANNEL_ID,
      mode: 'manage',
    })

    expect('response' in result).toBe(true)
    if ('response' in result) {
      expect(result.response.status).toBe(403)
    }
    expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
  })

  it('returns 403 on tenant mismatch, null scope tenant, or missing scope tenant', async () => {
    for (const tenantId of [OTHER_TENANT_ID, null, undefined]) {
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
        tenantId,
        selectedId: OTHER_ORG_ID,
        filterIds: [OTHER_ORG_ID],
        allowedIds: [OTHER_ORG_ID],
      })

      const result = await loadDiscordChannelForRequest({
        container: container as never,
        req: makeRequest('PUT', OTHER_ORG_ID),
        auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: HOME_ORG_ID },
        channelId: CHANNEL_ID,
        mode: 'manage',
      })

      expect('response' in result).toBe(true)
      if ('response' in result) {
        expect(result.response.status).toBe(403)
      }
    }
    expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
  })

  it('returns 403 when selectedId is outside allowedIds or filterIds', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: HOME_ORG_ID,
      filterIds: [OTHER_ORG_ID],
      allowedIds: [OTHER_ORG_ID],
    })

    const result = await loadDiscordChannelForRequest({
      container: container as never,
      req: makeRequest('PUT', HOME_ORG_ID),
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: HOME_ORG_ID },
      channelId: CHANNEL_ID,
      mode: 'manage',
    })

    expect('response' in result).toBe(true)
    if ('response' in result) {
      expect(result.response.status).toBe(403)
    }
    expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
  })

  it('masks a channel belonging to an organization outside scopedOrganizationIds with 404', async () => {
    findOneWithDecryptionMock.mockResolvedValue(
      makeChannel({ organizationId: HOME_ORG_ID, userId: USER_ID }),
    )

    const result = await loadDiscordChannelForRequest({
      container: container as never,
      req: makeRequest('PUT', OTHER_ORG_ID),
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: HOME_ORG_ID },
      channelId: CHANNEL_ID,
      mode: 'manage',
    })

    expect('response' in result).toBe(true)
    if ('response' in result) {
      expect(result.response.status).toBe(404)
    }
  })

  it('masks another user’s personal channel and reports + masks shared channel ACL load failure with 404', async () => {
    findOneWithDecryptionMock.mockResolvedValueOnce(
      makeChannel({ organizationId: OTHER_ORG_ID, userId: OTHER_USER_ID }),
    )

    const personalResult = await loadDiscordChannelForRequest({
      container: container as never,
      req: makeRequest('PUT', OTHER_ORG_ID),
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: HOME_ORG_ID },
      channelId: CHANNEL_ID,
      mode: 'manage',
    })
    expect('response' in personalResult).toBe(true)
    if ('response' in personalResult) {
      expect(personalResult.response.status).toBe(404)
    }

    findOneWithDecryptionMock.mockResolvedValueOnce(
      makeChannel({ organizationId: OTHER_ORG_ID, userId: null }),
    )
    const aclError = new Error('rbac unavailable')
    loadAclMock.mockRejectedValueOnce(aclError)

    const sharedResult = await loadDiscordChannelForRequest({
      container: container as never,
      req: makeRequest('PUT', OTHER_ORG_ID),
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: HOME_ORG_ID },
      channelId: CHANNEL_ID,
      mode: 'manage',
    })
    expect('response' in sharedResult).toBe(true)
    if ('response' in sharedResult) {
      expect(sharedResult.response.status).toBe(404)
    }
    expect(reportTelemetryErrorMock).toHaveBeenCalledWith(aclError, {
      module: 'channel_discord',
      code: 'channel_discord.channel_access_acl_failed',
    })
  })

  it('returns 401 when auth is missing or has whitespace-only sub or tenantId', async () => {
    for (const auth of [
      { sub: null, tenantId: TENANT_ID, orgId: HOME_ORG_ID },
      { sub: '   ', tenantId: TENANT_ID, orgId: HOME_ORG_ID },
      { sub: USER_ID, tenantId: '   ', orgId: HOME_ORG_ID },
    ]) {
      const result = await loadDiscordChannelForRequest({
        container: container as never,
        req: makeRequest('GET'),
        auth,
        channelId: CHANNEL_ID,
        mode: 'read',
      })

      expect('response' in result).toBe(true)
      if ('response' in result) {
        expect(result.response.status).toBe(401)
      }
    }
    expect(resolveOrganizationScopeForRequestMock).not.toHaveBeenCalled()
  })
})
