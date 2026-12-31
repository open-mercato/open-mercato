/** @jest-environment node */
import { asValue, createContainer } from 'awilix'
import { ALL_ORGANIZATIONS_COOKIE_VALUE, SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/shared/lib/scope/cookies'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { GET as getProfile } from '../route'
import { PUT as changePassword } from '../password/route'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback: string) => fallback,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_A_ID = '22222222-2222-4222-8222-222222222222'
const ORG_B_ID = '33333333-3333-4333-8333-333333333333'
const ORG_C_ID = '44444444-4444-4444-8444-444444444444'
const USER_ID = '55555555-5555-4555-8555-555555555555'

const EXISTING_ORGS = new Map<string, { id: string; descendantIds: string[] }>([
  [ORG_A_ID, { id: ORG_A_ID, descendantIds: [] }],
  [ORG_B_ID, { id: ORG_B_ID, descendantIds: [] }],
  [ORG_C_ID, { id: ORG_C_ID, descendantIds: [] }],
])

const loadAcl = jest.fn()
const find = jest.fn()
const getUserMethods = jest.fn()
const execute = jest.fn()
const consume = jest.fn()
const reset = jest.fn()

function buildContainer() {
  const container = createContainer()
  container.register({
    em: asValue({ find }),
    rbacService: asValue({ loadAcl }),
    mfaService: asValue({ getUserMethods }),
    commandBus: asValue({ execute }),
    rateLimiterService: asValue({ consume, delete: reset }),
  })
  return container as Awaited<ReturnType<typeof createRequestContainer>>
}

function cookieHeader(selectedOrgId?: string) {
  return selectedOrgId ? { cookie: `${SELECTED_ORGANIZATION_COOKIE}=${selectedOrgId}` } : undefined
}

describe('Security profile routes authorized organization scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    find.mockImplementation(async (_entity: unknown, where: { id?: { $in?: string[] } }) => {
      const requested = where?.id?.$in ?? []
      return requested
        .map((id) => EXISTING_ORGS.get(id))
        .filter((entry): entry is { id: string; descendantIds: string[] } => Boolean(entry))
    })
    loadAcl.mockResolvedValue({ isSuperAdmin: false, organizations: [ORG_A_ID, ORG_B_ID] })
    getUserMethods.mockResolvedValue([])
    consume.mockResolvedValue({ allowed: true })
    execute.mockResolvedValue({ result: { ok: true } })
    jest.mocked(findOneWithDecryption).mockResolvedValue({
      id: USER_ID,
      email: 'alice@example.test',
      passwordHash: 'hashed',
    } as never)
    jest.mocked(createRequestContainer).mockImplementation(async () => buildContainer())
  })

  test('passes authorized selected organization B into decryption and password command contexts', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_A_ID,
      roles: ['employee'],
    })

    const profileRes = await getProfile(new Request('http://localhost/api/security/profile', {
      method: 'GET',
      headers: cookieHeader(ORG_B_ID),
    }))
    expect(profileRes.status).toBe(200)
    expect(findOneWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { id: USER_ID, deletedAt: null },
      undefined,
      { tenantId: TENANT_ID, organizationId: ORG_B_ID },
    )

    const passwordRes = await changePassword(new Request('http://localhost/api/security/profile/password', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        ...cookieHeader(ORG_B_ID),
      },
      body: JSON.stringify({ currentPassword: 'CurrentPass1!', newPassword: 'StrongPass2!' }),
    }))
    expect(passwordRes.status).toBe(200)
    expect(execute).toHaveBeenCalledWith('security.password.change', {
      input: { currentPassword: 'CurrentPass1!', newPassword: 'StrongPass2!' },
      ctx: expect.objectContaining({
        auth: expect.objectContaining({ sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_B_ID }),
        selectedOrganizationId: ORG_B_ID,
        organizationIds: [ORG_B_ID],
      }),
    })
  })

  test('never falls back to unauthorized home org A when user only has access to org B', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_A_ID,
      roles: ['employee'],
    })
    loadAcl.mockResolvedValue({ isSuperAdmin: false, organizations: [ORG_B_ID] })

    const profileRes = await getProfile(new Request('http://localhost/api/security/profile', { method: 'GET' }))
    expect(profileRes.status).toBe(200)
    expect(findOneWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { id: USER_ID, deletedAt: null },
      undefined,
      { tenantId: TENANT_ID, organizationId: ORG_B_ID },
    )
  })

  test('fails closed with 422 organization_selection_invalid (clearing cookie on GET only) for unauthorized org selection', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_A_ID,
      roles: ['employee'],
    })

    const profileRes = await getProfile(new Request('http://localhost/api/security/profile', {
      method: 'GET',
      headers: cookieHeader(ORG_C_ID),
    }))
    expect(profileRes.status).toBe(422)
    expect(await profileRes.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(profileRes.headers.get('set-cookie')).toContain(`${SELECTED_ORGANIZATION_COOKIE}=;`)
    expect(findOneWithDecryption).not.toHaveBeenCalled()

    const passwordRes = await changePassword(new Request('http://localhost/api/security/profile/password', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        ...cookieHeader(ORG_C_ID),
      },
      body: JSON.stringify({ currentPassword: 'CurrentPass1!', newPassword: 'StrongPass2!' }),
    }))
    expect(passwordRes.status).toBe(422)
    expect(await passwordRes.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(passwordRes.headers.get('set-cookie')).toBeNull()
    expect(consume).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  test('fails closed with 403 on explicitly empty organization scope', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_A_ID,
      roles: ['employee'],
    })
    loadAcl.mockResolvedValue({ isSuperAdmin: false, organizations: [] })

    const profileRes = await getProfile(new Request('http://localhost/api/security/profile', { method: 'GET' }))
    expect(profileRes.status).toBe(403)
    expect(findOneWithDecryption).not.toHaveBeenCalled()

    const passwordRes = await changePassword(new Request('http://localhost/api/security/profile/password', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ currentPassword: 'CurrentPass1!', newPassword: 'StrongPass2!' }),
    }))
    expect(passwordRes.status).toBe(403)
    expect(execute).not.toHaveBeenCalled()
  })

  test('preserves superadmin All-Organizations null semantics and rejects invalid concrete selection', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: null,
      actorOrgId: ORG_A_ID,
      isSuperAdmin: true,
      roles: ['superadmin'],
    })
    loadAcl.mockResolvedValue({ isSuperAdmin: true, organizations: null })

    const profileRes = await getProfile(new Request('http://localhost/api/security/profile', {
      method: 'GET',
      headers: cookieHeader(ALL_ORGANIZATIONS_COOKIE_VALUE),
    }))
    expect(profileRes.status).toBe(200)
    expect(findOneWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { id: USER_ID, deletedAt: null },
      undefined,
      { tenantId: TENANT_ID, organizationId: null },
    )

    const missingOrgId = '99999999-9999-4999-8999-999999999999'
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: missingOrgId,
      actorOrgId: ORG_A_ID,
      isSuperAdmin: true,
      roles: ['superadmin'],
    })
    const invalidRes = await getProfile(new Request('http://localhost/api/security/profile', {
      method: 'GET',
      headers: cookieHeader(missingOrgId),
    }))
    expect(invalidRes.status).toBe(422)
    expect(await invalidRes.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(invalidRes.headers.get('set-cookie')).toContain(`${SELECTED_ORGANIZATION_COOKIE}=;`)
  })

  test('fails closed on invalid org scope before payload validation on PUT /api/security/profile/password and rethrows transient DB errors', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_A_ID,
      roles: ['employee'],
    })

    const badBodyWithInvalidOrg = await changePassword(new Request('http://localhost/api/security/profile/password', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        ...cookieHeader(ORG_C_ID),
      },
      body: JSON.stringify({ currentPassword: '', newPassword: 'short' }),
    }))
    expect(badBodyWithInvalidOrg.status).toBe(422)
    expect(await badBodyWithInvalidOrg.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(consume).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()

    const transientError = Object.assign(new Error('connection terminated unexpectedly'), { code: '57P01' })
    loadAcl.mockRejectedValueOnce(transientError)
    await expect(changePassword(new Request('http://localhost/api/security/profile/password', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ currentPassword: 'CurrentPass1!', newPassword: 'StrongPass2!' }),
    }))).rejects.toThrow('connection terminated unexpectedly')
  })

  test('fails closed with 403 on delegated outsideScope and 409 on write-adjusted selection', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_A_ID,
      roles: ['employee'],
    })

    const outsideContainer = createContainer()
    outsideContainer.register({
      em: asValue({ find }),
      rbacService: asValue({
        loadAcl,
        resolveEffectiveOrganization: async () => ({
          organizationId: ORG_B_ID,
          allowedOrganizationIds: [ORG_B_ID],
          outsideScope: true,
        }),
      }),
      mfaService: asValue({ getUserMethods }),
      commandBus: asValue({ execute }),
      rateLimiterService: asValue({ consume, delete: reset }),
    })
    jest.mocked(createRequestContainer).mockResolvedValueOnce(
      outsideContainer as Awaited<ReturnType<typeof createRequestContainer>>,
    )
    const outsideRes = await getProfile(new Request('http://localhost/api/security/profile', {
      method: 'GET',
      headers: cookieHeader(ORG_C_ID),
    }))
    expect(outsideRes.status).toBe(403)
    expect(await outsideRes.json()).toMatchObject({ code: 'organization_outside_scope' })

    const adjustedContainer = createContainer()
    adjustedContainer.register({
      em: asValue({ find }),
      rbacService: asValue({
        loadAcl,
        resolveEffectiveOrganization: async () => ({
          organizationId: ORG_B_ID,
          allowedOrganizationIds: [ORG_B_ID],
          adjusted: true,
        }),
      }),
      mfaService: asValue({ getUserMethods }),
      commandBus: asValue({ execute }),
      rateLimiterService: asValue({ consume, delete: reset }),
    })
    jest.mocked(createRequestContainer).mockResolvedValueOnce(
      adjustedContainer as Awaited<ReturnType<typeof createRequestContainer>>,
    )
    const adjustedRes = await changePassword(new Request('http://localhost/api/security/profile/password', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        ...cookieHeader(ORG_A_ID),
      },
      body: JSON.stringify({ currentPassword: 'CurrentPass1!', newPassword: 'StrongPass2!' }),
    }))
    expect(adjustedRes.status).toBe(409)
    expect(await adjustedRes.json()).toMatchObject({ code: 'organization_selection_adjusted' })
    expect(execute).not.toHaveBeenCalled()
  })
})
