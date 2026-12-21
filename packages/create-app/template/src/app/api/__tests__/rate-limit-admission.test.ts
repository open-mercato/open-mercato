import { NextRequest, NextResponse } from 'next/server'
import { findApiRouteManifestMatch } from '@open-mercato/shared/modules/registry'
import { resolveAuthFromRequestDetailed } from '@open-mercato/shared/lib/auth/server'
import {
  defineRateLimitAdmissionProviderRegistration,
  guardRateLimitAdmission,
  RATE_LIMIT_ADMISSION_PROVIDER_CONTRACT_VERSION,
  resetRateLimitAdmissionProviderForTests,
  setRateLimitAdmissionProviderRegistrations,
  type RateLimitAdmissionProvider,
} from '@open-mercato/shared/lib/ratelimit/admission'
import * as dispatcher from '../[...slug]/route'

jest.mock('@/bootstrap-api', () => ({ bootstrap: jest.fn() }))
jest.mock('@/.mercato/generated/api-route-shards.generated', () => ({ apiRouteFacades: [] }), { virtual: true })
jest.mock('@open-mercato/shared/modules/registry', () => ({
  findApiRouteManifestMatch: jest.fn(),
  getApiRouteManifests: () => [],
  registerApiRouteManifests: jest.fn(),
}))
jest.mock('@open-mercato/core/bootstrap', () => ({ getCachedRateLimiterService: () => null }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    t: (_key: string, fallback: string) => fallback,
    translate: (_key: string, fallback: string) => fallback,
  }),
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  attachTrustedAuthContext: jest.fn(),
  resolveAuthFromRequestDetailed: jest.fn(),
  shareDispatcherAuthResolution: jest.fn(() => false),
}))
jest.mock('@open-mercato/core/modules/auth/services/rbacService', () => ({ RbacService: class {} }))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({}))
jest.mock('@open-mercato/core/modules/auth/lib/tenantAccess', () => ({
  enforceTenantSelection: jest.fn(),
  normalizeTenantId: (v: string | null) => v,
  resolveIsSuperAdmin: jest.fn(async () => false),
}))
jest.mock('@open-mercato/cache', () => ({
  runWithCacheTenant: (_tenant: string | null, run: () => Promise<Response>) => run(),
}))
jest.mock('@open-mercato/shared/lib/modules/resource-usage', () => ({
  withModuleResourceUsage: (_options: unknown, run: () => Promise<Response>) => run(),
}))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => null,
  recordTelemetryHttpDuration: jest.fn(),
  reportTelemetryError: jest.fn(),
}))
jest.mock('@open-mercato/shared/modules/events', () => ({
  getGlobalEventBus: () => ({ emit: async () => undefined }),
}))

describe('API dispatcher and custom-route rate-limit admission integration', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    jest.clearAllMocks()
    resetRateLimitAdmissionProviderForTests()
    process.env = { ...originalEnv }
    delete process.env.OM_RATE_LIMIT_ADMISSION_PROVIDER
    delete process.env.RATE_LIMIT_ENABLED
    delete process.env.OM_INTEGRATION_TEST
  })

  afterAll(() => {
    resetRateLimitAdmissionProviderForTests()
    process.env = originalEnv
  })

  function registerTestProvider(checkMock: jest.Mock): void {
    const provider: RateLimitAdmissionProvider = {
      excludesPath: (pathname) => pathname.includes('/.well-known/vercel/rate-limit-api/'),
      id: 'open-mercato/vercel-firewall',
      capabilities: {
        consistency: 'regional',
        supportsReset: false,
        supportsDynamicThreshold: false,
        supportsWeightedConsume: false,
        supportsRequireShared: false,
      },
      getPolicy: (policyId) =>
        policyId === 'api.customers.write'
          ? {
              policyId: 'api.customers.write',
              identityScope: 'tenant',
              routes: [{ path: '/customers/*', methods: ['POST'] }],
              failClosed: true,
            }
          : null,
      matchRoutePolicy: ({ method, pathname }) =>
        method === 'POST' && pathname.startsWith('/customers')
          ? {
              policyId: 'api.customers.write',
              identityScope: 'tenant',
              routes: [{ path: '/customers/*', methods: ['POST'] }],
              failClosed: true,
            }
          : null,
      check: checkMock,
    }

    setRateLimitAdmissionProviderRegistrations([
      defineRateLimitAdmissionProviderRegistration({
        packageMetadata: {
          name: '@open-mercato/enterprise-rate-limit-vercel-firewall',
          openMercato: {
            rateLimitAdmissionProvider: {
              contractVersion: RATE_LIMIT_ADMISSION_PROVIDER_CONTRACT_VERSION,
              id: 'open-mercato/vercel-firewall',
              edition: 'enterprise',
            },
          },
        },
        load: async () => ({
          contractVersion: RATE_LIMIT_ADMISSION_PROVIDER_CONTRACT_VERSION,
          id: 'open-mercato/vercel-firewall',
          edition: 'enterprise',
          create: () => provider,
        }),
        settings: () => ({}),
      }),
    ])
    process.env.OM_RATE_LIMIT_ADMISSION_PROVIDER = 'open-mercato/vercel-firewall'
  }

  it('rejects with 429 (no fabricated headers) and does NOT execute handler when admission returns limited', async () => {
    const checkMock = jest.fn().mockResolvedValue({
      status: 'limited',
      providerId: 'open-mercato/vercel-firewall',
      policyId: 'api.customers.write',
    })
    registerTestProvider(checkMock)

    const handlerSpy = jest.fn(async () => NextResponse.json({ ok: true }))
    jest.mocked(findApiRouteManifestMatch).mockReturnValue({
      params: {},
      route: {
        path: '/customers/people',
        kind: 'route-file',
        load: async () => ({
          POST: handlerSpy,
          metadata: { POST: { requireAuth: true } },
        }),
      },
    } as never)
    jest.mocked(resolveAuthFromRequestDetailed).mockResolvedValue({
      status: 'authenticated',
      auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' },
    })

    const req = new NextRequest('https://app.example.com/api/customers/people', {
      method: 'POST',
      headers: { host: 'evil-spoofed.attacker.test', authorization: 'Bearer top-secret' },
    })
    const res = await dispatcher.POST(req, { params: Promise.resolve({ slug: ['customers', 'people'] }) })

    expect(res.status).toBe(429)
    expect(res.headers.get('Retry-After')).toBeNull()
    expect(res.headers.get('X-RateLimit-Remaining')).toBeNull()
    expect(handlerSpy).not.toHaveBeenCalled()
    expect(checkMock).toHaveBeenCalledTimes(1)
  })

  it('rejects with 503 and does NOT execute handler on ambiguous timeout with exactly one attempt', async () => {
    const checkMock = jest.fn().mockResolvedValue({
      status: 'unavailable',
      providerId: 'open-mercato/vercel-firewall',
      policyId: 'api.customers.write',
      reason: 'timeout',
    })
    registerTestProvider(checkMock)

    const handlerSpy = jest.fn(async () => NextResponse.json({ ok: true }))
    jest.mocked(findApiRouteManifestMatch).mockReturnValue({
      params: {},
      route: {
        path: '/customers/people',
        kind: 'route-file',
        load: async () => ({
          POST: handlerSpy,
          metadata: { POST: { requireAuth: true } },
        }),
      },
    } as never)
    jest.mocked(resolveAuthFromRequestDetailed).mockResolvedValue({
      status: 'authenticated',
      auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' },
    })

    const req = new NextRequest('https://app.example.com/api/customers/people', { method: 'POST' })
    const res = await dispatcher.POST(req, { params: Promise.resolve({ slug: ['customers', 'people'] }) })

    expect(res.status).toBe(503)
    expect(handlerSpy).not.toHaveBeenCalled()
    expect(checkMock).toHaveBeenCalledTimes(1)
  })

  it('prevents duplicate consumption when both dispatcher and route handler invoke guardRateLimitAdmission', async () => {
    const checkMock = jest.fn().mockResolvedValue({
      status: 'allowed',
      providerId: 'open-mercato/vercel-firewall',
      policyId: 'api.customers.write',
    })
    registerTestProvider(checkMock)

    const auth = { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' }
    const handlerSpy = jest.fn(async (req: NextRequest) => {
      // Handler also calls the reusable custom-route guard for the same policy
      const blocked = await guardRateLimitAdmission(req, {
        policyId: 'api.customers.write',
        auth,
      })
      if (blocked) return blocked
      return NextResponse.json({ created: true }, { status: 201 })
    })

    jest.mocked(findApiRouteManifestMatch).mockReturnValue({
      params: {},
      route: {
        path: '/customers/people',
        kind: 'route-file',
        load: async () => ({
          POST: handlerSpy,
          metadata: { POST: { requireAuth: true } },
        }),
      },
    } as never)
    jest.mocked(resolveAuthFromRequestDetailed).mockResolvedValue({
      status: 'authenticated',
      auth,
    })

    const req = new NextRequest('https://app.example.com/api/customers/people', { method: 'POST' })
    const res = await dispatcher.POST(req, { params: Promise.resolve({ slug: ['customers', 'people'] }) })

    expect(res.status).toBe(201)
    expect(handlerSpy).toHaveBeenCalledTimes(1)
    expect(checkMock).toHaveBeenCalledTimes(1)
  })

  it('skips excluded paths and unselected routes without calling the admission provider', async () => {
    const checkMock = jest.fn()
    registerTestProvider(checkMock)

    const handlerSpy = jest.fn(async () => NextResponse.json({ ok: true }))
    jest.mocked(findApiRouteManifestMatch).mockReturnValue({
      params: {},
      route: {
        path: '/.well-known/vercel/rate-limit-api/om-customers-write',
        kind: 'route-file',
        load: async () => ({
          GET: handlerSpy,
          metadata: { GET: { requireAuth: false } },
        }),
      },
    } as never)
    jest.mocked(resolveAuthFromRequestDetailed).mockResolvedValue({
      status: 'missing',
      auth: null,
    })

    const req = new NextRequest('https://app.example.com/api/.well-known/vercel/rate-limit-api/om-customers-write', {
      method: 'GET',
    })
    const res = await dispatcher.GET(req, {
      params: Promise.resolve({ slug: ['.well-known', 'vercel', 'rate-limit-api', 'om-customers-write'] }),
    })

    expect(res.status).toBe(200)
    expect(handlerSpy).toHaveBeenCalledTimes(1)
    expect(checkMock).not.toHaveBeenCalled()
  })
})
