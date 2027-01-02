/** @jest-environment node */
import { asValue, createContainer } from 'awilix'
import { ALL_ORGANIZATIONS_COOKIE_VALUE, SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/shared/lib/scope/cookies'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { POST as initiateSudo } from '../route'
import { POST as verifySudo } from '../verify/route'
import { GET as listSudoConfigs } from '../configs/route'

jest.mock('@open-mercato/core/bootstrap', () => ({
  getCachedRateLimiterService: () => null,
}))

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

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_A_ID = '22222222-2222-4222-8222-222222222222'
const ORG_B_ID = '33333333-3333-4333-8333-333333333333'
const ORG_C_ID = '44444444-4444-4444-8444-444444444444'
const USER_ID = '55555555-5555-4555-8555-555555555555'
const SESSION_ID = '66666666-6666-4666-8666-666666666666'

const EXISTING_ORGS = new Map<string, { id: string; descendantIds: string[] }>([
  [ORG_A_ID, { id: ORG_A_ID, descendantIds: [] }],
  [ORG_B_ID, { id: ORG_B_ID, descendantIds: [] }],
  [ORG_C_ID, { id: ORG_C_ID, descendantIds: [] }],
])

const initiate = jest.fn()
const verify = jest.fn()
const listConfigs = jest.fn()
const loadAcl = jest.fn()
const find = jest.fn()

function buildContainer() {
  const container = createContainer()
  container.register({
    em: asValue({ find }),
    rbacService: asValue({ loadAcl }),
    sudoChallengeService: asValue({ initiate, verify, listConfigs }),
  })
  return container as Awaited<ReturnType<typeof createRequestContainer>>
}

function cookieHeader(selectedOrgId?: string) {
  return selectedOrgId ? { cookie: `${SELECTED_ORGANIZATION_COOKIE}=${selectedOrgId}` } : undefined
}

describe('Sudo routes authorized organization scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    find.mockImplementation(async (_entity: unknown, where: { id?: { $in?: string[] } }) => {
      const requested = where?.id?.$in ?? []
      return requested
        .map((id) => EXISTING_ORGS.get(id))
        .filter((entry): entry is { id: string; descendantIds: string[] } => Boolean(entry))
    })
    loadAcl.mockResolvedValue({ isSuperAdmin: false, organizations: [ORG_A_ID, ORG_B_ID] })
    initiate.mockResolvedValue({
      required: true,
      sessionId: SESSION_ID,
      method: 'password',
      expiresAt: new Date('2026-03-10T12:00:00.000Z'),
    })
    verify.mockResolvedValue({
      sudoToken: 'sudo-token',
      expiresAt: new Date('2026-03-10T12:05:00.000Z'),
    })
    listConfigs.mockResolvedValue([])
    jest.mocked(createRequestContainer).mockImplementation(async () => buildContainer())
  })

  test('evaluates sudo initiate and verify against authorized selected organization B instead of home organization A', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_A_ID,
      roles: ['employee'],
    })

    const initRes = await initiateSudo(new Request('http://localhost/api/security/sudo', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...cookieHeader(ORG_B_ID),
      },
      body: JSON.stringify({ targetIdentifier: 'security.sudo.manage' }),
    }))
    expect(initRes.status).toBe(200)
    expect(initiate).toHaveBeenCalledWith(USER_ID, 'security.sudo.manage', {
      tenantId: TENANT_ID,
      organizationId: ORG_B_ID,
    })

    const verifyRes = await verifySudo(new Request('http://localhost/api/security/sudo/verify', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...cookieHeader(ORG_B_ID),
      },
      body: JSON.stringify({
        sessionId: SESSION_ID,
        targetIdentifier: 'security.sudo.manage',
        methodType: 'password',
        payload: { password: 'Password1!' },
      }),
    }))
    expect(verifyRes.status).toBe(200)
    expect(verify).toHaveBeenCalledWith(
      SESSION_ID,
      'password',
      { password: 'Password1!' },
      {
        expectedUserId: USER_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_B_ID,
        targetIdentifier: 'security.sudo.manage',
      },
      expect.any(Request),
    )
  })

  test('never falls back to unauthorized home org A when user is only granted org B and sends no cookie', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_A_ID,
      roles: ['employee'],
    })
    loadAcl.mockResolvedValue({ isSuperAdmin: false, organizations: [ORG_B_ID] })

    const initRes = await initiateSudo(new Request('http://localhost/api/security/sudo', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ targetIdentifier: 'security.sudo.manage' }),
    }))
    expect(initRes.status).toBe(200)
    expect(initiate).toHaveBeenCalledWith(USER_ID, 'security.sudo.manage', {
      tenantId: TENANT_ID,
      organizationId: ORG_B_ID,
    })
  })

  test('fails closed with 422 organization_selection_invalid for unauthorized org selection and clears cookie on GET only', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_A_ID,
      roles: ['employee'],
    })

    const initRes = await initiateSudo(new Request('http://localhost/api/security/sudo', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...cookieHeader(ORG_C_ID),
      },
      body: JSON.stringify({ targetIdentifier: 'security.sudo.manage' }),
    }))
    expect(initRes.status).toBe(422)
    expect(await initRes.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(initRes.headers.get('set-cookie')).toBeNull()
    expect(initiate).not.toHaveBeenCalled()

    const verifyRes = await verifySudo(new Request('http://localhost/api/security/sudo/verify', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...cookieHeader(ORG_C_ID),
      },
      body: JSON.stringify({
        sessionId: SESSION_ID,
        targetIdentifier: 'security.sudo.manage',
        methodType: 'password',
        payload: { password: 'Password1!' },
      }),
    }))
    expect(verifyRes.status).toBe(422)
    expect(await verifyRes.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(verifyRes.headers.get('set-cookie')).toBeNull()
    expect(verify).not.toHaveBeenCalled()

    const configsRes = await listSudoConfigs(new Request('http://localhost/api/security/sudo/configs', {
      method: 'GET',
      headers: cookieHeader(ORG_C_ID),
    }))
    expect(configsRes.status).toBe(422)
    expect(await configsRes.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(configsRes.headers.get('set-cookie')).toContain(`${SELECTED_ORGANIZATION_COOKIE}=;`)
    expect(listConfigs).not.toHaveBeenCalled()
  })

  test('fails closed with 403 on explicitly empty organization scope', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_A_ID,
      roles: ['employee'],
    })
    loadAcl.mockResolvedValue({ isSuperAdmin: false, organizations: [] })

    const initRes = await initiateSudo(new Request('http://localhost/api/security/sudo', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ targetIdentifier: 'security.sudo.manage' }),
    }))
    expect(initRes.status).toBe(403)
    expect(initiate).not.toHaveBeenCalled()

    const verifyRes = await verifySudo(new Request('http://localhost/api/security/sudo/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: SESSION_ID,
        targetIdentifier: 'security.sudo.manage',
        methodType: 'password',
        payload: { password: 'Password1!' },
      }),
    }))
    expect(verifyRes.status).toBe(403)
    expect(verify).not.toHaveBeenCalled()
  })

  test('preserves superadmin All-Organizations null semantics and lets verify binding guard reject substituted superadmin tenant', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: null,
      actorOrgId: ORG_A_ID,
      isSuperAdmin: true,
      roles: ['superadmin'],
    })
    loadAcl.mockResolvedValue({ isSuperAdmin: true, organizations: null })

    const initRes = await initiateSudo(new Request('http://localhost/api/security/sudo', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...cookieHeader(ALL_ORGANIZATIONS_COOKIE_VALUE),
      },
      body: JSON.stringify({ targetIdentifier: 'security.sudo.manage' }),
    }))
    expect(initRes.status).toBe(200)
    expect(initiate).toHaveBeenCalledWith(USER_ID, 'security.sudo.manage', {
      tenantId: TENANT_ID,
      organizationId: null,
    })

    const fakeTenantId = '99999999-9999-4999-8999-999999999999'
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: USER_ID,
      tenantId: fakeTenantId,
      orgId: ORG_B_ID,
      actorTenantId: TENANT_ID,
      actorOrgId: ORG_A_ID,
      isSuperAdmin: true,
      roles: ['superadmin'],
    })
    verify.mockRejectedValueOnce(Object.assign(
      new Error('Unable to verify sudo challenge'),
      { statusCode: 403, name: 'SudoChallengeServiceError' },
    ))

    const substitutedRes = await verifySudo(new Request('http://localhost/api/security/sudo/verify', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...cookieHeader(ORG_B_ID),
      },
      body: JSON.stringify({
        sessionId: SESSION_ID,
        targetIdentifier: 'security.sudo.manage',
        methodType: 'password',
        payload: { password: 'WrongPassword1!' },
      }),
    }))
    expect(substitutedRes.status).toBe(403)
    expect(verify).toHaveBeenCalledWith(
      SESSION_ID,
      'password',
      { password: 'WrongPassword1!' },
      {
        expectedUserId: USER_ID,
        tenantId: fakeTenantId,
        organizationId: ORG_B_ID,
        targetIdentifier: 'security.sudo.manage',
      },
      expect.any(Request),
    )

    const missingOrgId = '88888888-8888-4888-8888-888888888888'
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: missingOrgId,
      actorOrgId: ORG_A_ID,
      isSuperAdmin: true,
      roles: ['superadmin'],
    })
    const invalidInitRes = await initiateSudo(new Request('http://localhost/api/security/sudo', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...cookieHeader(missingOrgId),
      },
      body: JSON.stringify({ targetIdentifier: 'security.sudo.manage' }),
    }))
    expect(invalidInitRes.status).toBe(422)
    expect(await invalidInitRes.json()).toMatchObject({ code: 'organization_selection_invalid' })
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
      sudoChallengeService: asValue({ initiate, verify, listConfigs }),
    })
    jest.mocked(createRequestContainer).mockResolvedValueOnce(
      outsideContainer as Awaited<ReturnType<typeof createRequestContainer>>,
    )
    const outsideRes = await initiateSudo(new Request('http://localhost/api/security/sudo', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...cookieHeader(ORG_C_ID),
      },
      body: JSON.stringify({ targetIdentifier: 'security.sudo.manage' }),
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
      sudoChallengeService: asValue({ initiate, verify, listConfigs }),
    })
    jest.mocked(createRequestContainer).mockResolvedValueOnce(
      adjustedContainer as Awaited<ReturnType<typeof createRequestContainer>>,
    )
    const adjustedRes = await initiateSudo(new Request('http://localhost/api/security/sudo', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...cookieHeader(ORG_A_ID),
      },
      body: JSON.stringify({ targetIdentifier: 'security.sudo.manage' }),
    }))
    expect(adjustedRes.status).toBe(409)
    expect(await adjustedRes.json()).toMatchObject({ code: 'organization_selection_adjusted' })
    expect(initiate).not.toHaveBeenCalled()
  })
})
