jest.mock('../modules/onboarding/lib/tenant-continuation', () => ({
  ...jest.requireActual('../modules/onboarding/lib/tenant-continuation'),
  hasPersistedWorkspace: jest.fn(async () => true),
}))
import { OnboardingRequest } from '../modules/onboarding/data/entities'

const findById = jest.fn()
const findByToken = jest.fn()
const sendWorkspaceReadyEmail = jest.fn()
const assertAllowedAppOrigin = jest.fn()
const markCompleted = jest.fn()
const runDeferredProvisioning = jest.fn()

const mockSeedDefaults = jest.fn()
jest.mock('@open-mercato/shared/lib/modules/registry', () => ({ getModules: () => [{ id: 'test', setup: { seedDefaults: mockSeedDefaults } }] }))

jest.mock('next/server', () => {
  const actual = jest.requireActual('next/server')
  return {
    ...actual,
    after: (callback: () => unknown) => {
      void callback()
    },
  }
})

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    dispose: jest.fn(async () => undefined),
    resolve: (name: string) => {
      if (name === 'em') return { fork: () => ({}) }
      throw new Error(`unexpected resolve(${name})`)
    },
  })),
}))

jest.mock('@open-mercato/shared/lib/url', () => ({
  assertAllowedAppOrigin: (...args: unknown[]) => assertAllowedAppOrigin(...args),
  mapSecurityEmailUrlError: (error: unknown) => {
    if (error instanceof Error && error.message === 'origin rejected') {
      return { status: 400, body: { error: 'Invalid request origin' } }
    }
    return null
  },
}))

jest.mock('@open-mercato/onboarding/modules/onboarding/lib/service', () => ({
  OnboardingService: jest.fn().mockImplementation(() => ({
    findById,
    findByToken,
    updateProvisioningIds: async () => new Date(),
    markCompleted,
  })),
}))

jest.mock('@open-mercato/onboarding/modules/onboarding/lib/ready-email', () => ({
  sendWorkspaceReadyEmail,
}))

jest.mock('@open-mercato/onboarding/modules/onboarding/lib/deferred-provisioning', () => ({
  resolveProvisioningIds: (request: OnboardingRequest) => {
    if (!request.tenantId || !request.organizationId || !request.userId) return null
    return {
      tenantId: request.tenantId,
      organizationId: request.organizationId,
      userId: request.userId,
    }
  },
  runDeferredProvisioning: (...args: unknown[]) => runDeferredProvisioning(...args),
}))

jest.mock('../modules/onboarding/lib/verify-base-url', () => ({
  resolveVerifyRedirectBaseUrl: () => ({ ok: true, baseUrl: 'https://app.example.com' }),
}))

jest.mock('@open-mercato/core/modules/auth/lib/setup-app', () => ({ setupInitialTenant: jest.fn() }))
jest.mock('@open-mercato/onboarding/modules/onboarding/lib/consentClientIp', () => ({ resolveConsentClientIp: jest.fn() }))

import { GET } from '../modules/onboarding/api/get/onboarding/status'
import { GET as verify } from '../modules/onboarding/api/get/onboarding/verify'
import { signAudienceJwt } from '@open-mercato/shared/lib/auth/jwt'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { ONBOARDING_STATUS_COOKIE } from '../modules/onboarding/lib/status-authorization'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '22222222-2222-4222-8222-222222222222'
const REQUEST_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_REQUEST_ID = '44444444-4444-4444-8444-444444444444'

function statusCookie(tenantId = TENANT_ID, requestId = REQUEST_ID, expiresIn = 3600) {
  return `${ONBOARDING_STATUS_COOKIE}=${signAudienceJwt('onboarding-status', { tenantId, requestId }, expiresIn)}`
}

function makeRequest(overrides: Record<string, unknown> = {}) {
  return Object.assign(new OnboardingRequest(), {
    id: REQUEST_ID,
    status: 'completed',
    tenantId: TENANT_ID,
    organizationId: 'org-1',
    preparationCompletedAt: new Date(),
    readyEmailSentAt: new Date(),
    ...overrides,
  })
}

function buildRequest(args: { tenantId: string; cookie?: string }) {
  const headers = new Headers()
  if (args.cookie !== undefined) headers.set('cookie', args.cookie)
  return new Request(`https://app.example.com/api/onboarding/onboarding/status?tenantId=${args.tenantId}`, {
    headers,
  })
}

describe('onboarding status endpoint authorization', () => {
  beforeEach(() => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      SELF_SERVICE_ONBOARDING_ENABLED: 'true',
      JWT_SECRET: 'onboarding-unit-test-signing-secret',
      JWT_ONBOARDING_STATUS_SECRET: '',
    })
    jest.mocked(createRequestContainer).mockClear()
    findById.mockReset()
    findByToken.mockReset().mockResolvedValue(makeRequest({
      expiresAt: new Date(Date.now() + 60_000),
      preparationCompletedAt: null,
    }))
    sendWorkspaceReadyEmail.mockReset()
    assertAllowedAppOrigin.mockReset()
    mockSeedDefaults.mockClear()
    markCompleted.mockReset()
    runDeferredProvisioning.mockReset()
    markCompleted.mockImplementation(async (request: OnboardingRequest, data: {
      tenantId: string
      organizationId: string
      userId: string
    }) => {
      request.status = 'completed'
      request.tenantId = data.tenantId
      request.organizationId = data.organizationId
      request.userId = data.userId
      request.completedAt = new Date()
      request.processingStartedAt = null
    })
    findById.mockResolvedValue(makeRequest())
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it.each([
    ['missing status cookie', () => undefined],
    ['tenant routing cookie only', () => `om_login_tenant=${TENANT_ID}`],
    ['malformed status cookie', () => `${ONBOARDING_STATUS_COOKIE}=invalid`],
    ['different tenant', () => statusCookie(OTHER_TENANT_ID)],
    ['expired status cookie', () => statusCookie(TENANT_ID, REQUEST_ID, -1)],
    ['changed signature', () => `${statusCookie()}x`],
    ['different JWT audience', () => `${ONBOARDING_STATUS_COOKIE}=${signAudienceJwt('staff', { tenantId: TENANT_ID, requestId: REQUEST_ID })}`],
  ] as const)('rejects %s before looking up or advancing onboarding', async (_label, getCookie) => {
    const res = await GET(buildRequest({ tenantId: TENANT_ID, cookie: getCookie() }))
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ ok: false, error: 'Not authorized for this tenant.' })
    expect(createRequestContainer).not.toHaveBeenCalled()
    expect(findById).not.toHaveBeenCalled()
    expect(markCompleted).not.toHaveBeenCalled()
    expect(runDeferredProvisioning).not.toHaveBeenCalled()
    expect(sendWorkspaceReadyEmail).not.toHaveBeenCalled()
  })

  it('accepts the status cookie issued by the verify route and preserves the tenant routing cookie', async () => {
    const res = await verify(new Request(`https://app.example.com/api/onboarding/onboarding/verify?token=${'a'.repeat(64)}`))
    expect(res.status).toBe(307)
    expect(res.headers.get('location')).toBe(`https://app.example.com/onboarding/preparing?tenant=${TENANT_ID}`)
    expect(res.cookies.get('om_login_tenant')).toMatchObject({ value: TENANT_ID, path: '/', httpOnly: false })
    const cookie = res.cookies.get(ONBOARDING_STATUS_COOKIE)
    expect(cookie).toMatchObject({ path: '/api/onboarding/onboarding/status', httpOnly: true, sameSite: 'lax', maxAge: 3600 })
    const status = await GET(buildRequest({ tenantId: TENANT_ID, cookie: `other=foo; ${cookie?.name}=${cookie?.value}` }))
    expect(status.status).toBe(200)
    expect(await status.json()).toMatchObject({ ok: true, tenantId: TENANT_ID, ready: true, loginUrl: `/login?tenant=${TENANT_ID}` })
    expect(findById.mock.calls).toEqual([[REQUEST_ID], [REQUEST_ID]])
    expect(assertAllowedAppOrigin).toHaveBeenCalledTimes(1)
  })

  it('does not use a different request for the same tenant when the signed request is missing', async () => {
    findById.mockImplementation(async (id: string) => id === REQUEST_ID ? makeRequest() : null)
    const res = await GET(buildRequest({ tenantId: TENANT_ID, cookie: statusCookie(TENANT_ID, OTHER_REQUEST_ID) }))
    expect(res.status).toBe(404)
    expect(findById.mock.calls).toEqual([[OTHER_REQUEST_ID]])
    expect(runDeferredProvisioning).not.toHaveBeenCalled()
    expect(sendWorkspaceReadyEmail).not.toHaveBeenCalled()
  })

  it('rejects a matched cookie when the request origin is not allowed', async () => {
    assertAllowedAppOrigin.mockImplementation(() => {
      throw new Error('origin rejected')
    })

    const res = await GET(
      buildRequest({ tenantId: TENANT_ID, cookie: statusCookie() }),
    )

    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ ok: false, error: 'Invalid request origin' })
    expect(findById).not.toHaveBeenCalled()
  })

  it('returns 404 for an authorized caller when no onboarding record exists', async () => {
    findById.mockResolvedValue(null)
    const res = await GET(
      buildRequest({ tenantId: TENANT_ID, cookie: statusCookie() }),
    )
    expect(res.status).toBe(404)
  })

  it('does not schedule deferred provisioning while a fresh preparation claim is active', async () => {
    // Regression for the 2026-06-11 demo outage: every preparing-page poll
    // scheduled another full deferred-provisioning chain until the completion
    // flag landed, exhausting the PG connection pool. While a fresh claim is
    // recorded the poll must not schedule another run.
    findById.mockResolvedValue(
      makeRequest({
        userId: '55555555-5555-4555-8555-555555555555',
        preparationCompletedAt: null,
        preparationStartedAt: new Date(),
      }),
    )

    const res = await GET(
      buildRequest({ tenantId: TENANT_ID, cookie: statusCookie() }),
    )

    expect(res.status).toBe(200)
    expect(runDeferredProvisioning).not.toHaveBeenCalled()
  })

  it('schedules deferred provisioning again once the preparation claim is stale', async () => {
    findById.mockResolvedValue(
      makeRequest({
        userId: '55555555-5555-4555-8555-555555555555',
        preparationCompletedAt: null,
        preparationStartedAt: new Date(Date.now() - 20 * 60 * 1000),
      }),
    )

    const res = await GET(
      buildRequest({ tenantId: TENANT_ID, cookie: statusCookie() }),
    )

    expect(res.status).toBe(200)
    expect(runDeferredProvisioning).toHaveBeenCalledTimes(1)
  })

  it('recovers an interrupted processing request that already has provisioned ids', async () => {
    const request = makeRequest({
      status: 'processing',
      tenantId: TENANT_ID,
      organizationId: '44444444-4444-4444-8444-444444444444',
      userId: '55555555-5555-4555-8555-555555555555',
      completedAt: null,
      preparationCompletedAt: null,
      processingStartedAt: new Date(Date.now() - 2 * 60 * 1000),
    })
    findById.mockResolvedValue(request)

    const res = await GET(
      buildRequest({ tenantId: TENANT_ID, cookie: statusCookie() }),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.ok).toBe(true)
    expect(body.status).toBe('completed')
    expect(body.ready).toBe(false)
    expect(markCompleted).toHaveBeenCalledWith(request, {
      tenantId: TENANT_ID,
      organizationId: '44444444-4444-4444-8444-444444444444',
      userId: '55555555-5555-4555-8555-555555555555',
    }, expect.any(Date))
    expect(mockSeedDefaults).toHaveBeenCalledTimes(1)
    expect(mockSeedDefaults.mock.invocationCallOrder[0]).toBeLessThan(markCompleted.mock.invocationCallOrder[0])
  })

  it('does not complete a processing request whose verify is still provisioning', async () => {
    const request = makeRequest({
      status: 'processing',
      tenantId: TENANT_ID,
      organizationId: '44444444-4444-4444-8444-444444444444',
      userId: '55555555-5555-4555-8555-555555555555',
      completedAt: null,
      preparationCompletedAt: null,
      processingStartedAt: new Date(),
    })
    findById.mockResolvedValue(request)

    const res = await GET(
      buildRequest({ tenantId: TENANT_ID, cookie: statusCookie() }),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.status).toBe('processing')
    expect(body.ready).toBe(false)
    expect(markCompleted).not.toHaveBeenCalled()
    expect(runDeferredProvisioning).not.toHaveBeenCalled()
  })
})
