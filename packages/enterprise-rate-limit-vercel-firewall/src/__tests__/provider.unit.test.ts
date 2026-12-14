import fs from 'node:fs'
import path from 'node:path'
import {
  deriveAdmissionBucketKey,
  prepareRateLimitAdmissionProvider,
  RateLimitAdmissionProviderError,
  resetRateLimitAdmissionProviderForTests,
  setRateLimitAdmissionProviderRegistrations,
} from '@open-mercato/shared/lib/ratelimit/admission'
import {
  createVercelFirewallAdmissionProvider,
  parseVercelFirewallAdmissionSettings,
  VERCEL_FIREWALL_ADMISSION_PROVIDER_ID,
} from '../index'
import { vercelFirewallRateLimitAdmissionRegistration } from '../registration'

const DIGEST_KEY = 'super-secret-admission-digest-key-32bytes!'

describe('@open-mercato/enterprise-rate-limit-vercel-firewall', () => {
  const originalEnv = { ...process.env }
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    jest.clearAllMocks()
    resetRateLimitAdmissionProviderForTests()
    process.env = { ...originalEnv }
    delete process.env.OM_ENABLE_ENTERPRISE_MODULES
    delete process.env.OM_ENABLE_ENTERPRISE_MODULES_RATE_LIMIT_PROVIDERS
    delete process.env.OM_RATE_LIMIT_ADMISSION_PROVIDER
    delete process.env.VERCEL_AUTOMATION_BYPASS_SECRET
    delete process.env.RATE_LIMIT_SECRET
    globalThis.fetch = originalFetch
  })

  afterAll(() => {
    resetRateLimitAdmissionProviderForTests()
    process.env = originalEnv
    globalThis.fetch = originalFetch
  })

  describe('Enterprise dual-flag gating and lazy registration', () => {
    it('does not evaluate settings() or import @vercel/firewall when either Enterprise flag is off', async () => {
      const settingsSpy = jest.fn(() => ({
        host: 'app.example.com',
        digestKey: DIGEST_KEY,
        policies: {},
      }))

      const registration = vercelFirewallRateLimitAdmissionRegistration({
        settings: settingsSpy,
      })

      // Unselected: nothing runs
      setRateLimitAdmissionProviderRegistrations([registration])
      expect(await prepareRateLimitAdmissionProvider({ env: {} })).toEqual({ kind: 'disabled' })
      expect(settingsSpy).not.toHaveBeenCalled()

      // Selected, only master flag enabled (sub-flag missing): fails closed, settings() NEVER called
      await expect(
        prepareRateLimitAdmissionProvider({
          env: {
            OM_RATE_LIMIT_ADMISSION_PROVIDER: VERCEL_FIREWALL_ADMISSION_PROVIDER_ID,
            OM_ENABLE_ENTERPRISE_MODULES: 'true',
          },
        }),
      ).rejects.toMatchObject({ code: 'enterprise_required' })
      expect(settingsSpy).not.toHaveBeenCalled()

      // Selected, only sub-flag enabled (master flag missing): fails closed, settings() NEVER called
      await expect(
        prepareRateLimitAdmissionProvider({
          env: {
            OM_RATE_LIMIT_ADMISSION_PROVIDER: VERCEL_FIREWALL_ADMISSION_PROVIDER_ID,
            OM_ENABLE_ENTERPRISE_MODULES_RATE_LIMIT_PROVIDERS: 'true',
          },
        }),
      ).rejects.toMatchObject({ code: 'enterprise_required' })
      expect(settingsSpy).not.toHaveBeenCalled()

      // Direct factory call also enforces gate before settings validation
      await expect(
        createVercelFirewallAdmissionProvider({
          settings: { host: 'invalid://host', policies: {} },
          env: { OM_ENABLE_ENTERPRISE_MODULES: 'true' },
        }),
      ).rejects.toMatchObject({ code: 'enterprise_required' })
    })
  })

  describe('Strict Zod configuration validation', () => {
    it('rejects invalid hostnames, ignore-for-testing sentinel, out-of-range timeouts, missing digestKey, unknown keys, and unsupported policy requirements', () => {
      for (const badHost of [
        'https://app.example.com',
        'app.example.com/path',
        'app.example.com:443',
        'ignore-for-testing',
        'localhost',
        'bad host.example.com',
      ]) {
        expect(() =>
          parseVercelFirewallAdmissionSettings({ host: badHost, digestKey: DIGEST_KEY, policies: {} }),
        ).toThrow(RateLimitAdmissionProviderError)
      }

      expect(() =>
        parseVercelFirewallAdmissionSettings({
          host: 'app.example.com',
          developmentHost: 'ignore-for-testing',
          digestKey: DIGEST_KEY,
          policies: {},
        }),
      ).toThrow(RateLimitAdmissionProviderError)

      expect(() =>
        parseVercelFirewallAdmissionSettings({
          host: 'app.example.com',
          digestKey: DIGEST_KEY,
          timeoutMs: 10,
          policies: {},
        }),
      ).toThrow(RateLimitAdmissionProviderError)

      expect(() =>
        parseVercelFirewallAdmissionSettings({
          host: 'app.example.com',
          policies: {},
        }),
      ).toThrow(RateLimitAdmissionProviderError)

      expect(() =>
        parseVercelFirewallAdmissionSettings({
          host: 'app.example.com',
          digestKey: DIGEST_KEY,
          policies: {},
          unknownField: true,
        }),
      ).toThrow(RateLimitAdmissionProviderError)

      for (const reqs of [
        { globalConsistency: true },
        { dynamicThreshold: true },
        { weight: 2 },
        { requiresReset: true },
        { requireShared: true },
      ]) {
        expect(() =>
          parseVercelFirewallAdmissionSettings({
            host: 'app.example.com',
            digestKey: DIGEST_KEY,
            policies: {
              'api.bad': {
                ruleId: 'om-bad',
                identityScope: 'tenant',
                requirements: reqs,
              },
            },
          }),
        ).toThrow(RateLimitAdmissionProviderError)
      }
    })
  })

  describe('Real @vercel/firewall@1.2.6 SDK outcomes, single-attempt timeout, header/key isolation, and dev no-op refusal', () => {
    function productionEnv(): NodeJS.ProcessEnv {
      process.env.NODE_ENV = 'production'
      return {
        ...process.env,
        NODE_ENV: 'production',
        OM_ENABLE_ENTERPRISE_MODULES: 'true',
        OM_ENABLE_ENTERPRISE_MODULES_RATE_LIMIT_PROVIDERS: 'true',
      }
    }

    it('normalizes 204 allowed, 429 limited, 404 not-found, 403 blocked, timeout, and transport error through the real @vercel/firewall SDK', async () => {
      const env = productionEnv()
      const fetchMock = jest.fn()
      globalThis.fetch = fetchMock as unknown as typeof fetch

      const provider = await createVercelFirewallAdmissionProvider({
        env,
        settings: {
          host: 'trusted-app.example.com',
          namespace: 'prod',
          digestKey: DIGEST_KEY,
          timeoutMs: 500,
          policies: {
            'api.orders.create': {
              ruleId: 'om-orders-create',
              identityScope: 'tenant',
              routes: [{ path: '/sales/orders', methods: ['POST'] }],
            },
          },
        },
      })

      expect(provider.excludesPath?.('/.well-known/vercel/rate-limit-api')).toBe(true)
      expect(provider.excludesPath?.('/prefix/.well-known/vercel/rate-limit-api/rule')).toBe(true)
      expect(provider.excludesPath?.('/prefix/.well-known/vercel/rate-limit-api-other')).toBe(false)

      const subject = { scope: 'tenant' as const, tenantId: 'tenant-12345' }

      // 204 -> allowed
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }))
      expect(await provider.check({ policyId: 'api.orders.create', subject })).toEqual({
        status: 'allowed',
        providerId: VERCEL_FIREWALL_ADMISSION_PROVIDER_ID,
        policyId: 'api.orders.create',
      })

      // 429 -> limited
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 429 }))
      expect(await provider.check({ policyId: 'api.orders.create', subject })).toEqual({
        status: 'limited',
        providerId: VERCEL_FIREWALL_ADMISSION_PROVIDER_ID,
        policyId: 'api.orders.create',
      })

      // 404 -> error="not-found" (even though SDK returns rateLimited: false) -> unavailable(rule_not_found)
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }))
      expect(await provider.check({ policyId: 'api.orders.create', subject })).toEqual({
        status: 'unavailable',
        providerId: VERCEL_FIREWALL_ADMISSION_PROVIDER_ID,
        policyId: 'api.orders.create',
        reason: 'rule_not_found',
      })
      warnSpy.mockRestore()

      // 403 -> error="blocked" -> unavailable(firewall_blocked), NOT limited!
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 403 }))
      expect(await provider.check({ policyId: 'api.orders.create', subject })).toEqual({
        status: 'unavailable',
        providerId: VERCEL_FIREWALL_ADMISSION_PROVIDER_ID,
        policyId: 'api.orders.create',
        reason: 'firewall_blocked',
      })

      // TimeoutError -> unavailable(timeout), EXACTLY ONE attempt (no retry!)
      const callsBeforeTimeout = fetchMock.mock.calls.length
      const timeoutErr = new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      fetchMock.mockRejectedValueOnce(timeoutErr)
      expect(await provider.check({ policyId: 'api.orders.create', subject })).toEqual({
        status: 'unavailable',
        providerId: VERCEL_FIREWALL_ADMISSION_PROVIDER_ID,
        policyId: 'api.orders.create',
        reason: 'timeout',
      })
      expect(fetchMock.mock.calls.length - callsBeforeTimeout).toBe(1)

      // Unexpected 500 -> unavailable(transport_error), EXACTLY ONE attempt
      const callsBefore500 = fetchMock.mock.calls.length
      fetchMock.mockResolvedValueOnce(new Response('upstream fail', { status: 502 }))
      expect(await provider.check({ policyId: 'api.orders.create', subject })).toEqual({
        status: 'unavailable',
        providerId: VERCEL_FIREWALL_ADMISSION_PROVIDER_ID,
        policyId: 'api.orders.create',
        reason: 'transport_error',
      })
      expect(fetchMock.mock.calls.length - callsBefore500).toBe(1)
    })

    it('sends ONLY minimal allowlisted headers to the configured trusted host and never leaks raw identifiers or secrets', async () => {
      const env = productionEnv()
      const capturedCalls: Array<{ url: string; headers: Headers; signal?: AbortSignal | null }> = []
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        capturedCalls.push({
          url: String(input),
          headers: new Headers(init?.headers),
          signal: init?.signal ?? null,
        })
        return new Response(null, { status: 204 })
      }) as typeof fetch

      const provider = await createVercelFirewallAdmissionProvider({
        env,
        settings: {
          host: 'trusted-prod.example.com',
          namespace: 'prod-eu',
          digestKey: DIGEST_KEY,
          timeoutMs: 800,
          policies: {
            'api.sensitive': {
              ruleId: 'om-sensitive',
              identityScope: 'api_key',
            },
          },
        },
      })

      const decision = await provider.check({
        policyId: 'api.sensitive',
        subject: { scope: 'api_key', tenantId: 'tenant-secret-uuid', apiKeyId: 'apikey-id-777' },
      })
      expect(decision.status).toBe('allowed')
      expect(capturedCalls).toHaveLength(1)

      const { url, headers, signal } = capturedCalls[0]
      expect(url).toBe('https://trusted-prod.example.com/.well-known/vercel/rate-limit-api/om-sensitive')
      expect(signal).toBeTruthy()

      // Only `x-rr-host` should be forwarded from our minimal Headers object
      const rrHeaders = [...headers.entries()].filter(([k]) => k.startsWith('x-rr-'))
      expect(rrHeaders).toEqual([['x-rr-host', 'trusted-prod.example.com']])

      // Zero sensitive headers forwarded
      expect(headers.get('authorization')).toBeNull()
      expect(headers.get('cookie')).toBeNull()
      expect(headers.get('x-rr-authorization')).toBeNull()
      expect(headers.get('x-rr-cookie')).toBeNull()
      expect(headers.get('x-rr-x-api-key')).toBeNull()
      expect(headers.get('x-rr-x-tenant-id')).toBeNull()
      expect(headers.get('x-rr-x-forwarded-host')).toBeNull()

      // Opaque key must start with our HMAC-SHA256 digest and contain ZERO raw IDs or secrets
      const expectedDigest = deriveAdmissionBucketKey({
        digestKey: DIGEST_KEY,
        namespace: 'prod-eu',
        policyId: 'api.sensitive',
        subject: { scope: 'api_key', tenantId: 'tenant-secret-uuid', apiKeyId: 'apikey-id-777' },
      })
      const sentKey = headers.get('x-vercel-rate-limit-key') ?? ''
      expect(sentKey.startsWith(`${expectedDigest}-`)).toBe(true)
      for (const secretText of ['tenant-secret-uuid', 'apikey-id-777', DIGEST_KEY]) {
        expect(sentKey).not.toContain(secretText)
      }
    })

    it('refuses silent development no-op when NODE_ENV !== production without developmentHost, and enforces when developmentHost is set', async () => {
      process.env.NODE_ENV = 'development'
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        NODE_ENV: 'development',
        OM_ENABLE_ENTERPRISE_MODULES: 'true',
        OM_ENABLE_ENTERPRISE_MODULES_RATE_LIMIT_PROVIDERS: 'true',
      }
      const fetchMock = jest.fn()
      globalThis.fetch = fetchMock as unknown as typeof fetch

      const providerWithoutDevHost = await createVercelFirewallAdmissionProvider({
        env,
        settings: {
          host: 'prod.example.com',
          digestKey: DIGEST_KEY,
          policies: {
            'api.test': { ruleId: 'om-test', identityScope: 'tenant' },
          },
        },
      })

      const refused = await providerWithoutDevHost.check({
        policyId: 'api.test',
        subject: { scope: 'tenant', tenantId: 't1' },
      })
      expect(refused).toEqual({
        status: 'unavailable',
        providerId: VERCEL_FIREWALL_ADMISSION_PROVIDER_ID,
        policyId: 'api.test',
        reason: 'development_host_required',
      })
      expect(fetchMock).not.toHaveBeenCalled()

      // With explicit validated developmentHost -> sends request to preview/dev host
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 429 }))
      const providerWithDevHost = await createVercelFirewallAdmissionProvider({
        env,
        settings: {
          host: 'prod.example.com',
          developmentHost: 'preview-my-app.vercel.app',
          digestKey: DIGEST_KEY,
          policies: {
            'api.test': { ruleId: 'om-test', identityScope: 'tenant' },
          },
        },
      })

      const enforced = await providerWithDevHost.check({
        policyId: 'api.test',
        subject: { scope: 'tenant', tenantId: 't1' },
      })
      expect(enforced.status).toBe('limited')
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(String(fetchMock.mock.calls[0][0])).toBe(
        'https://preview-my-app.vercel.app/.well-known/vercel/rate-limit-api/om-test',
      )
    })

    it('rejects unsupported runtime requirements and missing fetch context explicitly', async () => {
      const env = productionEnv()
      const sdkSpy = jest.fn()
      const provider = await createVercelFirewallAdmissionProvider({
        env,
        settings: {
          host: 'prod.example.com',
          digestKey: DIGEST_KEY,
          policies: {
            'api.write': { ruleId: 'om-write', identityScope: 'tenant' },
          },
        },
        checkRateLimitImpl: sdkSpy,
      })

      expect(
        await provider.check({
          policyId: 'api.write',
          subject: { scope: 'tenant', tenantId: 't1' },
          requirements: { requireShared: true },
        }),
      ).toMatchObject({ status: 'unavailable', reason: 'unsupported_policy' })
      expect(sdkSpy).not.toHaveBeenCalled()

      // Missing fetch runtime context
      ;(globalThis as { fetch?: unknown }).fetch = undefined
      expect(
        await provider.check({
          policyId: 'api.write',
          subject: { scope: 'tenant', tenantId: 't1' },
        }),
      ).toMatchObject({ status: 'unavailable', reason: 'missing_runtime_context' })
      expect(sdkSpy).not.toHaveBeenCalled()
    })

    it('maintains strict tenant, user, policy, and environment isolation across interleaved concurrent requests', async () => {
      const env = productionEnv()
      const seenKeys: Array<{ ruleId: string; key: string; host: string }> = []
      const provider = await createVercelFirewallAdmissionProvider({
        env,
        settings: {
          host: 'prod.example.com',
          namespace: 'prod',
          digestKey: DIGEST_KEY,
          policies: {
            'policy.tenant': { ruleId: 'rule-tenant', identityScope: 'tenant' },
            'policy.user': { ruleId: 'rule-user', identityScope: 'user' },
          },
        },
        checkRateLimitImpl: async (ruleId, opts) => {
          const delayMs = ruleId === 'rule-tenant' ? 20 : 5
          await new Promise((resolve) => setTimeout(resolve, delayMs))
          const host = opts?.headers instanceof Headers ? (opts.headers.get('host') ?? '') : ''
          seenKeys.push({ ruleId, key: opts?.rateLimitKey ?? '', host })
          // Limit only tenant-B on rule-tenant
          const tenantBKey = deriveAdmissionBucketKey({
            digestKey: DIGEST_KEY,
            namespace: 'prod',
            policyId: 'policy.tenant',
            subject: { scope: 'tenant', tenantId: 'tenant-B' },
          })
          return { rateLimited: opts?.rateLimitKey === tenantBKey }
        },
      })

      const results = await Promise.all([
        provider.check({ policyId: 'policy.tenant', subject: { scope: 'tenant', tenantId: 'tenant-A' } }),
        provider.check({ policyId: 'policy.tenant', subject: { scope: 'tenant', tenantId: 'tenant-B' } }),
        provider.check({ policyId: 'policy.user', subject: { scope: 'user', tenantId: 'tenant-A', userId: 'u1' } }),
        provider.check({ policyId: 'policy.user', subject: { scope: 'user', tenantId: 'tenant-A', userId: 'u2' } }),
      ])

      expect(results.map((r) => r.status)).toEqual(['allowed', 'limited', 'allowed', 'allowed'])
      expect(new Set(seenKeys.map((entry) => entry.key)).size).toBe(4)
      expect(seenKeys.every((entry) => entry.host === 'prod.example.com')).toBe(true)
    })
  })

  describe('Commercial packaging and OSS isolation', () => {
    const repoRoot = path.resolve(__dirname, '../../../..')

    it('enforces Enterprise manifest metadata, restricted exports, and zero leakage into OSS or template', () => {
      const pkg = JSON.parse(
        fs.readFileSync(path.join(repoRoot, 'packages/enterprise-rate-limit-vercel-firewall/package.json'), 'utf8'),
      )
      expect(pkg.private).toBe(true)
      expect(pkg.license).toBe('SEE LICENSE IN LICENSE.md')
      expect(pkg.publishConfig).toEqual({ access: 'restricted' })
      expect(Object.keys(pkg.exports).sort()).toEqual(['.', './package.json', './registration'])
      expect(pkg.openMercato?.rateLimitAdmissionProvider).toEqual({
        contractVersion: 1,
        id: 'open-mercato/vercel-firewall',
        edition: 'enterprise',
      })
      expect(pkg.dependencies['@vercel/firewall']).toBe('1.2.6')
      expect(pkg.dependencies.ioredis).toBeUndefined()

      // Zero leakage into OSS packages, default app, or create-app template
      const ossManifests = [
        'packages/shared/package.json',
        'packages/core/package.json',
        'packages/cli/package.json',
        'packages/enterprise/package.json',
        'apps/mercato/package.json',
        'packages/create-app/template/package.json.template',
      ]
      for (const rel of ossManifests) {
        const content = fs.readFileSync(path.join(repoRoot, rel), 'utf8')
        expect(content).not.toContain('@open-mercato/enterprise-rate-limit-vercel-firewall')
        expect(content).not.toContain('@vercel/firewall')
      }
    })
  })
})
