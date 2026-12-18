import { asValue, createContainer } from 'awilix'
import {
  defineRateLimitAdmissionProviderRegistration,
  getPreparedRateLimitAdmissionProvider,
  RATE_LIMIT_ADMISSION_PROVIDER_CONTRACT_VERSION,
  RateLimitAdmissionProviderError,
  resetRateLimitAdmissionProviderForTests,
  setRateLimitAdmissionProviderRegistrations,
  type RateLimitAdmissionProvider,
} from '@open-mercato/shared/lib/ratelimit/admission'
import { bootstrap, bootstrapProcessRoot } from '../bootstrap'

jest.mock('@open-mercato/shared/lib/logger', () => {
  const stubLogger = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: () => stubLogger,
  }
  return { createLogger: () => stubLogger }
})
jest.mock('@open-mercato/events/index', () => jest.requireActual('../../../events/src/index'), { virtual: true })
jest.mock('@open-mercato/shared/lib/ratelimit/service', () => ({
  RateLimiterService: class {
    sharedEnabled = false
    trustProxyDepth = 0
    initialize() { return Promise.resolve() }
    destroy() { return Promise.resolve() }
  },
}))
jest.mock('@open-mercato/shared/lib/encryption/kms', () => ({
  createKmsService: jest.fn(() => ({ isHealthy: () => true })),
  writeKmsBootBanner: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/encryption/tenantDataEncryptionService', () => ({
  TenantDataEncryptionService: class {
    constructor(readonly em: unknown, readonly options: unknown) {}
  },
}))
jest.mock('@open-mercato/shared/lib/encryption/subscriber', () => ({ registerTenantEncryptionSubscriber: jest.fn() }))
jest.mock('@open-mercato/shared/lib/encryption/toggles', () => ({ isTenantDataEncryptionEnabled: () => false }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({ getModules: () => [] }))
jest.mock('@open-mercato/shared/lib/modules/registry', () => ({ getModules: () => [] }))
jest.mock('@open-mercato/shared/modules/search', () => ({ getSearchModuleConfigs: () => [] }))
jest.mock('@open-mercato/shared/lib/search/tokenKey', () => ({ assertSearchTokenKeyConfigured: jest.fn() }))
jest.mock('@open-mercato/shared/lib/search/tokenProvider', () => ({
  prepareSearchTokenProvider: jest.fn(async () => ({ id: 'open-mercato/postgres' })),
}))
jest.mock('@open-mercato/search/di', () => ({ registerScopedSearchModule: jest.fn() }), { virtual: true })
jest.mock('@open-mercato/search', () => ({
  registerSearchModule: jest.fn(),
  searchDeleteMetadata: { event: 'search.delete_record', persistent: false },
  createSearchDeleteSubscriber: jest.fn(),
}), { virtual: true })

describe('core bootstrap rate-limit admission provider preparation (both bootstrap paths)', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    jest.clearAllMocks()
    resetRateLimitAdmissionProviderForTests()
    process.env = { ...originalEnv }
    delete process.env.OM_RATE_LIMIT_ADMISSION_PROVIDER
    delete process.env.OM_ENABLE_ENTERPRISE_MODULES
    delete process.env.OM_ENABLE_ENTERPRISE_MODULES_RATE_LIMIT_PROVIDERS
    delete process.env.CACHE_PROVIDER
  })

  afterAll(() => {
    resetRateLimitAdmissionProviderForTests()
    process.env = originalEnv
  })

  it('fails closed in BOTH bootstrap() and bootstrapProcessRoot() when selected provider is unregistered or gated', async () => {
    setRateLimitAdmissionProviderRegistrations([])
    process.env.OM_RATE_LIMIT_ADMISSION_PROVIDER = 'open-mercato/vercel-firewall'

    const reqContainer = createContainer()
    reqContainer.register({ em: asValue({}) })
    await expect(bootstrap(reqContainer)).rejects.toMatchObject({ code: 'not_registered' })

    const rootContainer = createContainer()
    await expect(bootstrapProcessRoot(rootContainer)).rejects.toMatchObject({ code: 'not_registered' })

    // Simulate gated enterprise provider throwing enterprise_required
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
          create: () => {
            throw new RateLimitAdmissionProviderError('enterprise_required', '[internal] enterprise required')
          },
        }),
        settings: () => ({}),
      }),
    ])

    await expect(bootstrap(reqContainer)).rejects.toMatchObject({ code: 'enterprise_required' })
    await expect(bootstrapProcessRoot(rootContainer)).rejects.toMatchObject({ code: 'enterprise_required' })
  })

  it('prepares a valid admission provider in BOTH bootstrap paths while keeping RateLimiterService intact', async () => {
    const provider: RateLimitAdmissionProvider = {
      id: 'open-mercato/vercel-firewall',
      capabilities: {
        consistency: 'regional',
        supportsReset: false,
        supportsDynamicThreshold: false,
        supportsWeightedConsume: false,
        supportsRequireShared: false,
      },
      getPolicy: () => null,
      matchRoutePolicy: () => null,
      check: async () => ({
        status: 'allowed',
        providerId: 'open-mercato/vercel-firewall',
        policyId: 'p1',
      }),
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

    const reqContainer = createContainer()
    reqContainer.register({ em: asValue({}) })
    await bootstrap(reqContainer)
    expect(getPreparedRateLimitAdmissionProvider()).toBe(provider)
    expect(reqContainer.resolve('rateLimiterService')).toBeDefined()

    const rootContainer = createContainer()
    await bootstrapProcessRoot(rootContainer)
    expect(getPreparedRateLimitAdmissionProvider()).toBe(provider)
    expect(rootContainer.resolve('rateLimiterService')).toBeDefined()
  })
})
