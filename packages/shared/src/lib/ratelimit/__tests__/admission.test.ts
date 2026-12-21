import type { AuthContext } from '../../auth/server'
import {
  defineRateLimitAdmissionProviderRegistration,
  deriveAdmissionBucketKey,
  deriveAdmissionSubjectFromAuth,
  evaluateRateLimitAdmissionGuard,
  getPreparedRateLimitAdmissionProvider,
  guardRateLimitAdmission,
  isAdmissionExcludedPath,
  matchAdmissionRoute,
  prepareRateLimitAdmissionProvider,
  RATE_LIMIT_ADMISSION_PROVIDER_CONTRACT_VERSION,
  RateLimitAdmissionProviderError,
  resetRateLimitAdmissionProviderForTests,
  setRateLimitAdmissionProviderManifestLoader,
  setRateLimitAdmissionProviderRegistrations,
  validateAdmissionPolicyRequirements,
  validateRateLimitAdmissionProviderRegistrations,
  type RateLimitAdmissionProvider,
} from '../admission'

jest.mock('../../i18n/server', () => ({
  resolveTranslations: async () => ({
    t: (_key: string, fallback: string) => fallback,
  }),
}))

const mockReportTelemetryError = jest.fn()
jest.mock('../../telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => mockReportTelemetryError(...args),
}))

describe('rate-limit admission contract (@open-mercato/shared)', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    jest.clearAllMocks()
    resetRateLimitAdmissionProviderForTests()
    delete process.env.OM_RATE_LIMIT_ADMISSION_PROVIDER
    delete process.env.OM_RATE_LIMIT_ADMISSION_NAMESPACE
    delete process.env.OM_RATE_LIMIT_ADMISSION_DIGEST_KEY
    delete process.env.OM_RATE_LIMIT_DIGEST_KEY
    delete process.env.RATE_LIMIT_ENABLED
    delete process.env.OM_INTEGRATION_TEST
  })

  afterAll(() => {
    resetRateLimitAdmissionProviderForTests()
    process.env = originalEnv
  })

  it('does not load manifest, evaluate settings, or prepare provider when OM_RATE_LIMIT_ADMISSION_PROVIDER is unset', async () => {
    const manifestLoader = jest.fn()
    setRateLimitAdmissionProviderManifestLoader(manifestLoader)

    const result = await prepareRateLimitAdmissionProvider({ env: {} })
    expect(result).toEqual({ kind: 'disabled' })
    expect(manifestLoader).not.toHaveBeenCalled()
    expect(getPreparedRateLimitAdmissionProvider()).toBeNull()
  })

  it('rejects reserved open-mercato/* namespace for non-@open-mercato packages and duplicate IDs', () => {
    const invalidNamespace = defineRateLimitAdmissionProviderRegistration({
      packageMetadata: {
        name: 'third-party-firewall',
        openMercato: {
          rateLimitAdmissionProvider: {
            contractVersion: RATE_LIMIT_ADMISSION_PROVIDER_CONTRACT_VERSION,
            id: 'open-mercato/spoofed',
            edition: 'oss',
          },
        },
      },
      load: jest.fn(),
      settings: jest.fn(),
    })

    expect(() => validateRateLimitAdmissionProviderRegistrations([invalidNamespace])).toThrow(
      RateLimitAdmissionProviderError,
    )

    const valid = defineRateLimitAdmissionProviderRegistration({
      packageMetadata: {
        name: '@acme/rate-limit-admission',
        openMercato: {
          rateLimitAdmissionProvider: {
            contractVersion: RATE_LIMIT_ADMISSION_PROVIDER_CONTRACT_VERSION,
            id: 'acme/firewall',
            edition: 'oss',
          },
        },
      },
      load: jest.fn(),
      settings: jest.fn(),
    })

    expect(() => validateRateLimitAdmissionProviderRegistrations([valid, valid])).toThrow(
      RateLimitAdmissionProviderError,
    )
  })

  it('fails closed when selected provider ID is not registered', async () => {
    setRateLimitAdmissionProviderRegistrations([])
    await expect(
      prepareRateLimitAdmissionProvider({
        env: { OM_RATE_LIMIT_ADMISSION_PROVIDER: 'open-mercato/vercel-firewall' },
      }),
    ).rejects.toMatchObject({ code: 'not_registered' })
  })

  it('derives strictly scoped HMAC-SHA256 digests with tenant, user, api_key, policy, and namespace isolation', () => {
    const secret = 'test-shared-hmac-secret-at-least-32-bytes'
    const tenantA = deriveAdmissionBucketKey({
      digestKey: secret,
      namespace: 'prod',
      policyId: 'api.write',
      subject: { scope: 'tenant', tenantId: 'tenant-alpha' },
    })
    const tenantB = deriveAdmissionBucketKey({
      digestKey: secret,
      namespace: 'prod',
      policyId: 'api.write',
      subject: { scope: 'tenant', tenantId: 'tenant-beta' },
    })
    const tenantStaging = deriveAdmissionBucketKey({
      digestKey: secret,
      namespace: 'staging',
      policyId: 'api.write',
      subject: { scope: 'tenant', tenantId: 'tenant-alpha' },
    })
    const tenantOtherPolicy = deriveAdmissionBucketKey({
      digestKey: secret,
      namespace: 'prod',
      policyId: 'api.read',
      subject: { scope: 'tenant', tenantId: 'tenant-alpha' },
    })
    const user1 = deriveAdmissionBucketKey({
      digestKey: secret,
      namespace: 'prod',
      policyId: 'api.write',
      subject: { scope: 'user', tenantId: 'tenant-alpha', userId: 'user-1' },
    })
    const user2 = deriveAdmissionBucketKey({
      digestKey: secret,
      namespace: 'prod',
      policyId: 'api.write',
      subject: { scope: 'user', tenantId: 'tenant-alpha', userId: 'user-2' },
    })
    const apiKey1 = deriveAdmissionBucketKey({
      digestKey: secret,
      namespace: 'prod',
      policyId: 'api.write',
      subject: { scope: 'api_key', tenantId: 'tenant-alpha', apiKeyId: 'key-1' },
    })

    expect(tenantA).toMatch(/^[a-f0-9]{64}$/)
    expect(new Set([tenantA, tenantB, tenantStaging, tenantOtherPolicy, user1, user2, apiKey1]).size).toBe(7)
    // Raw identifiers and secrets never appear in the derived key
    for (const raw of ['tenant-alpha', 'user-1', 'key-1', secret]) {
      expect(tenantA).not.toContain(raw)
      expect(user1).not.toContain(raw)
      expect(apiKey1).not.toContain(raw)
    }

    expect(() =>
      deriveAdmissionBucketKey({
        digestKey: 'too-short',
        namespace: 'prod',
        policyId: 'api.write',
        subject: { scope: 'tenant', tenantId: 'tenant-alpha' },
      }),
    ).toThrow(RateLimitAdmissionProviderError)
  })

  it('extracts verified subjects strictly from AuthContext and never leaks userId into tenant scope', () => {
    const userAuth: AuthContext = {
      sub: 'user-123',
      userId: 'user-123',
      tenantId: 'tenant-abc',
      orgId: 'org-1',
      email: 'alice@example.com',
    }
    const apiKeyAuth: AuthContext = {
      sub: 'key-subject',
      tenantId: 'tenant-abc',
      orgId: 'org-1',
      isApiKey: true,
      keyId: 'key-uuid-999',
      keyName: 'CI Token',
    }

    expect(deriveAdmissionSubjectFromAuth(userAuth, 'tenant')).toEqual({
      scope: 'tenant',
      tenantId: 'tenant-abc',
    })
    expect(deriveAdmissionSubjectFromAuth(userAuth, 'user')).toEqual({
      scope: 'user',
      tenantId: 'tenant-abc',
      userId: 'user-123',
    })
    expect(deriveAdmissionSubjectFromAuth(userAuth, 'api_key')).toBeNull()

    expect(deriveAdmissionSubjectFromAuth(apiKeyAuth, 'api_key')).toEqual({
      scope: 'api_key',
      tenantId: 'tenant-abc',
      apiKeyId: 'key-uuid-999',
    })
    expect(deriveAdmissionSubjectFromAuth(apiKeyAuth, 'user')).toBeNull()
    expect(deriveAdmissionSubjectFromAuth(null, 'tenant')).toBeNull()
  })

  it('rejects unsupported policy requirements and excludes internal/SDK paths from recursion', () => {
    expect(validateAdmissionPolicyRequirements({ globalConsistency: true })).toBe('global_consistency_unsupported')
    expect(validateAdmissionPolicyRequirements({ dynamicThreshold: true })).toBe('dynamic_threshold_unsupported')
    expect(validateAdmissionPolicyRequirements({ weight: 2 })).toBe('weighted_consume_unsupported')
    expect(validateAdmissionPolicyRequirements({ requiresReset: true })).toBe('counter_reset_unsupported')
    expect(validateAdmissionPolicyRequirements({ requireShared: true })).toBe('require_shared_unsupported')
    expect(validateAdmissionPolicyRequirements({ weight: 1 })).toBeNull()

    expect(isAdmissionExcludedPath('/api/healthz')).toBe(true)
    expect(isAdmissionExcludedPath('/readyz')).toBe(true)
    expect(isAdmissionExcludedPath('/api/customers/people')).toBe(false)

    expect(matchAdmissionRoute({ path: '/customers/*', methods: ['POST'] }, 'POST', '/api/customers/people')).toBe(true)
    expect(matchAdmissionRoute({ path: '/customers/*', methods: ['POST'] }, 'GET', '/api/customers/people')).toBe(false)
  })

  it('guards requests with 429 (no fabricated headers), 503 on unavailable, and per-request deduplication', async () => {
    const check = jest.fn()
    const provider: RateLimitAdmissionProvider = {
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
        method === 'POST' && pathname.includes('/customers')
          ? {
              policyId: 'api.customers.write',
              identityScope: 'tenant',
              routes: [{ path: '/customers/*', methods: ['POST'] }],
              failClosed: true,
            }
          : null,
      check,
    }

    const auth: AuthContext = { sub: 'u1', tenantId: 't1', orgId: 'o1' }

    const excluded = await evaluateRateLimitAdmissionGuard(
      new Request('https://app.example.com/provider/internal', { method: 'POST' }),
      { provider: { ...provider, excludesPath: (pathname) => pathname === '/provider/internal' }, auth, policyId: 'api.customers.write' },
    )
    expect(excluded.action).toBe('skip')
    expect(check).not.toHaveBeenCalled()

    // 1) Allowed + deduplicated across dispatcher & custom route on same Request
    check.mockResolvedValueOnce({
      status: 'allowed',
      providerId: provider.id,
      policyId: 'api.customers.write',
    })
    const req1 = new Request('https://app.example.com/api/customers/people', { method: 'POST' })
    const first = await evaluateRateLimitAdmissionGuard(req1, { provider, auth })
    const second = await evaluateRateLimitAdmissionGuard(req1, {
      provider,
      auth,
      policyId: 'api.customers.write',
    })
    expect(first.action).toBe('allow')
    expect(second.action).toBe('deduped')
    expect(check).toHaveBeenCalledTimes(1)

    // 2) Limited -> 429 with NO fabricated Retry-After or X-RateLimit-* headers
    check.mockResolvedValueOnce({
      status: 'limited',
      providerId: provider.id,
      policyId: 'api.customers.write',
    })
    const req2 = new Request('https://app.example.com/api/customers/people', { method: 'POST' })
    const [limitedRes, concurrentLimitedRes] = await Promise.all([
      guardRateLimitAdmission(req2, { provider, auth }),
      guardRateLimitAdmission(req2, { provider, auth, policyId: 'api.customers.write' }),
    ])
    expect(concurrentLimitedRes?.status).toBe(429)
    expect(limitedRes?.status).toBe(429)
    expect(limitedRes?.headers.get('Retry-After')).toBeNull()
    expect(limitedRes?.headers.get('X-RateLimit-Limit')).toBeNull()
    expect(limitedRes?.headers.get('X-RateLimit-Remaining')).toBeNull()
    expect(limitedRes?.headers.get('X-RateLimit-Reset')).toBeNull()

    // 3) Unavailable -> 503 + telemetry reported
    check.mockResolvedValueOnce({
      status: 'unavailable',
      providerId: provider.id,
      policyId: 'api.customers.write',
      reason: 'timeout',
    })
    const req3 = new Request('https://app.example.com/api/customers/people', { method: 'POST' })
    const [unavailRes, concurrentUnavailRes] = await Promise.all([
      guardRateLimitAdmission(req3, { provider, auth }),
      guardRateLimitAdmission(req3, { provider, auth, policyId: 'api.customers.write' }),
    ])
    expect(concurrentUnavailRes?.status).toBe(503)
    expect(unavailRes?.status).toBe(503)
    expect(mockReportTelemetryError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ code: 'ratelimit.admission_unavailable' }),
    )

    // 4) Disabled mode (RATE_LIMIT_ENABLED=false) skips admission completely
    process.env.RATE_LIMIT_ENABLED = 'false'
    const req4 = new Request('https://app.example.com/api/customers/people', { method: 'POST' })
    const disabledRes = await guardRateLimitAdmission(req4, { provider, auth })
    expect(disabledRes).toBeNull()
    expect(check).toHaveBeenCalledTimes(3)
  })
})
