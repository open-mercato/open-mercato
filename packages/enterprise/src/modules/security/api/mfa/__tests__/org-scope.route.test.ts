/** @jest-environment node */
import { randomBytes } from 'node:crypto'
import { asValue, createContainer } from 'awilix'
import { ALL_ORGANIZATIONS_COOKIE_VALUE, SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/shared/lib/scope/cookies'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveMfaRequestContext } from '../_shared'
import { GET as getMfaSummary } from '../route'
import { GET as getMfaProviders } from '../providers/route'
import { GET as lookupChallenge } from '../challenge/route'
import { POST as verifyChallenge } from '../verify/route'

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
const CHALLENGE_ID = '66666666-6666-4666-8666-666666666666'

const EXISTING_ORGS = new Map<string, { id: string; descendantIds: string[] }>([
  [ORG_A_ID, { id: ORG_A_ID, descendantIds: [] }],
  [ORG_B_ID, { id: ORG_B_ID, descendantIds: [] }],
  [ORG_C_ID, { id: ORG_C_ID, descendantIds: [] }],
])

const getAvailableProviders = jest.fn()
const getUserMethods = jest.fn()
const describeChallenge = jest.fn()
const verifyChallengeMock = jest.fn()
const loadAcl = jest.fn()
const find = jest.fn()

function buildContainer() {
  const container = createContainer()
  container.register({
    em: asValue({ find }),
    rbacService: asValue({ loadAcl }),
    mfaService: asValue({ getAvailableProviders, getUserMethods }),
    mfaVerificationService: asValue({
      describeChallenge,
      verifyChallenge: verifyChallengeMock,
    }),
  })
  return container as Awaited<ReturnType<typeof createRequestContainer>>
}

function cookieHeader(selectedOrgId?: string) {
  return selectedOrgId ? { cookie: `${SELECTED_ORGANIZATION_COOKIE}=${selectedOrgId}` } : undefined
}

describe('MFA routes authorized organization scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.replaceProperty(process, 'env', {
      ...process.env,
      JWT_SECRET: randomBytes(32).toString('hex'),
    })
    find.mockImplementation(async (_entity: unknown, where: { id?: { $in?: string[] } }) => {
      const requested = where?.id?.$in ?? []
      return requested
        .map((id) => EXISTING_ORGS.get(id))
        .filter((entry): entry is { id: string; descendantIds: string[] } => Boolean(entry))
    })
    loadAcl.mockResolvedValue({ isSuperAdmin: false, organizations: [ORG_A_ID, ORG_B_ID] })
    getAvailableProviders.mockResolvedValue([{ type: 'totp', label: 'Authenticator', icon: 'shield', allowMultiple: false }])
    getUserMethods.mockResolvedValue([])
    describeChallenge.mockResolvedValue({
      challengeId: CHALLENGE_ID,
      availableMethods: [{ type: 'totp', label: 'Authenticator', icon: 'shield' }],
    })
    verifyChallengeMock.mockResolvedValue(true)
    jest.mocked(createRequestContainer).mockImplementation(async () => buildContainer())
  })

  afterEach(() => jest.restoreAllMocks())

  test('uses authorized selected organization B instead of home organization A on /api/security/mfa and /api/security/mfa/providers', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_A_ID,
      roles: ['employee'],
    })

    const providersRes = await getMfaProviders(new Request('http://localhost/api/security/mfa/providers', {
      method: 'GET',
      headers: cookieHeader(ORG_B_ID),
    }))
    expect(providersRes.status).toBe(200)
    expect(getAvailableProviders).toHaveBeenCalledWith(TENANT_ID, ORG_B_ID)

    const summaryRes = await getMfaSummary(new Request('http://localhost/api/security/mfa', {
      method: 'GET',
      headers: cookieHeader(ORG_B_ID),
    }))
    expect(summaryRes.status).toBe(200)
    expect(getAvailableProviders).toHaveBeenLastCalledWith(TENANT_ID, ORG_B_ID)
  })

  test('never falls back to unauthorized home org A when user is only granted org B and sends no cookie', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_A_ID,
      roles: ['employee'],
    })
    loadAcl.mockResolvedValue({ isSuperAdmin: false, organizations: [ORG_B_ID] })

    const context = await resolveMfaRequestContext(new Request('http://localhost/api/security/mfa/providers', {
      method: 'GET',
    }))
    expect(context).not.toBeInstanceOf(Response)
    if (!(context instanceof Response)) {
      expect(context.organizationId).toBe(ORG_B_ID)
      expect(context.auth.orgId).toBe(ORG_B_ID)
      expect(context.commandContext.selectedOrganizationId).toBe(ORG_B_ID)
      expect(context.commandContext.organizationIds).toEqual([ORG_B_ID])
    }
  })

  test('fails closed with 422 organization_selection_invalid and clears stale cookie on GET for unauthorized org selection', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_A_ID,
      roles: ['employee'],
    })

    for (const [handler, url] of [
      [getMfaProviders, 'http://localhost/api/security/mfa/providers'],
      [getMfaSummary, 'http://localhost/api/security/mfa'],
    ] as const) {
      const response = await handler(new Request(url, {
        method: 'GET',
        headers: cookieHeader(ORG_C_ID),
      }))
      expect(response.status).toBe(422)
      expect(await response.json()).toMatchObject({ code: 'organization_selection_invalid' })
      expect(response.headers.get('set-cookie')).toContain(`${SELECTED_ORGANIZATION_COOKIE}=;`)
    }
    expect(getAvailableProviders).not.toHaveBeenCalled()
  })

  test('fails closed with 422 without clearing cookie on write methods for unauthorized org selection', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_A_ID,
      roles: ['employee'],
    })

    const result = await resolveMfaRequestContext(new Request('http://localhost/api/security/mfa/provider/totp', {
      method: 'POST',
      headers: cookieHeader(ORG_C_ID),
    }))
    expect(result).toBeInstanceOf(Response)
    if (result instanceof Response) {
      expect(result.status).toBe(422)
      expect(await result.json()).toMatchObject({ code: 'organization_selection_invalid' })
      expect(result.headers.get('set-cookie')).toBeNull()
    }
  })

  test('fails closed with 403 on explicitly empty organization scope', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_A_ID,
      roles: ['employee'],
    })
    loadAcl.mockResolvedValue({ isSuperAdmin: false, organizations: [] })

    const response = await getMfaProviders(new Request('http://localhost/api/security/mfa/providers', {
      method: 'GET',
    }))
    expect(response.status).toBe(403)
    expect(getAvailableProviders).not.toHaveBeenCalled()
  })

  test('preserves superadmin All-Organizations null semantics and rejects invalid concrete superadmin selection', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: null,
      actorOrgId: ORG_A_ID,
      isSuperAdmin: true,
      roles: ['superadmin'],
    })
    loadAcl.mockResolvedValue({ isSuperAdmin: true, organizations: null })

    const allOrgsRes = await getMfaProviders(new Request('http://localhost/api/security/mfa/providers', {
      method: 'GET',
      headers: cookieHeader(ALL_ORGANIZATIONS_COOKIE_VALUE),
    }))
    expect(allOrgsRes.status).toBe(200)
    expect(getAvailableProviders).toHaveBeenCalledWith(TENANT_ID, undefined)

    const missingOrgId = '99999999-9999-4999-8999-999999999999'
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: missingOrgId,
      actorOrgId: ORG_A_ID,
      isSuperAdmin: true,
      roles: ['superadmin'],
    })
    const invalidRes = await getMfaProviders(new Request('http://localhost/api/security/mfa/providers', {
      method: 'GET',
      headers: cookieHeader(missingOrgId),
    }))
    expect(invalidRes.status).toBe(422)
    expect(await invalidRes.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(invalidRes.headers.get('set-cookie')).toContain(`${SELECTED_ORGANIZATION_COOKIE}=;`)
  })

  test('fails closed with 403 on outsideScope and 409 on write-adjusted delegated organization scope', async () => {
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
      mfaService: asValue({ getAvailableProviders, getUserMethods }),
      mfaVerificationService: asValue({ describeChallenge, verifyChallenge: verifyChallengeMock }),
    })
    jest.mocked(createRequestContainer).mockResolvedValueOnce(
      outsideContainer as Awaited<ReturnType<typeof createRequestContainer>>,
    )

    const outsideRes = await getMfaProviders(new Request('http://localhost/api/security/mfa/providers', {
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
      mfaService: asValue({ getAvailableProviders, getUserMethods }),
      mfaVerificationService: asValue({ describeChallenge, verifyChallenge: verifyChallengeMock }),
    })
    jest.mocked(createRequestContainer).mockResolvedValueOnce(
      adjustedContainer as Awaited<ReturnType<typeof createRequestContainer>>,
    )

    const adjustedResult = await resolveMfaRequestContext(new Request('http://localhost/api/security/mfa/provider/totp', {
      method: 'POST',
      headers: cookieHeader(ORG_A_ID),
    }))
    expect(adjustedResult).toBeInstanceOf(Response)
    if (adjustedResult instanceof Response) {
      expect(adjustedResult.status).toBe(409)
      expect(await adjustedResult.json()).toMatchObject({ code: 'organization_selection_adjusted' })
    }
  })

  test('preserves sign-in MFA completion token flows even when a stale om_selected_org cookie is present', async () => {
    const staleOrgId = '99999999-9999-4999-8999-999999999999'
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_A_ID,
      roles: ['employee'],
      mfa_pending: true,
    })

    const challengeRes = await lookupChallenge(new Request(
      `http://localhost/api/security/mfa/challenge?challengeId=${CHALLENGE_ID}`,
      { method: 'GET', headers: cookieHeader(staleOrgId) },
    ))
    expect(challengeRes.status).toBe(200)

    const verifyRes = await verifyChallenge(new Request('http://localhost/api/security/mfa/verify', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...cookieHeader(staleOrgId),
      },
      body: JSON.stringify({
        challengeId: CHALLENGE_ID,
        methodType: 'totp',
        payload: { code: '123456' },
      }),
    }))
    expect(verifyRes.status).toBe(200)
    expect(await verifyRes.json()).toMatchObject({ ok: true, redirect: '/backend' })
  })
})
