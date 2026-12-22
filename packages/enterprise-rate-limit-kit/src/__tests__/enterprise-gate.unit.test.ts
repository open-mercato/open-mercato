import { z } from 'zod'
import {
  defineRateLimitProvider,
  prepareRateLimitProviderSelection,
  resetRateLimitProviderSelection,
  RATE_LIMIT_NAMESPACE_ENV,
  RATE_LIMIT_PROVIDER_ENV,
  type RateLimitStore,
} from '@open-mercato/shared/lib/ratelimit/provider'
import {
  ENTERPRISE_MODULES_ENV,
  ENTERPRISE_RATE_LIMIT_PROVIDERS_ENV,
  assertEnterpriseRateLimitProviderActivation,
  defineEnterpriseRateLimitProviderRegistration,
  gateEnterpriseRateLimitProvider,
  isEnterpriseRateLimitProviderActivationEnabled,
} from '../enterprise'

const dummyStore: RateLimitStore = {
  consume: async () => ({ allowed: true, consumedPoints: 1, remainingPoints: 4, msBeforeNext: 60_000 }),
  get: async () => null,
  delete: async () => {},
  penalty: async () => ({ allowed: true, consumedPoints: 1, remainingPoints: 4, msBeforeNext: 60_000 }),
  reward: async () => ({ allowed: true, consumedPoints: 0, remainingPoints: 5, msBeforeNext: 60_000 }),
  block: async () => {},
  healthcheck: async () => ({ ok: true }),
  close: async () => {},
}

describe('Enterprise dual-flag rate-limit activation gate', () => {
  afterEach(() => {
    resetRateLimitProviderSelection()
  })

  it('requires BOTH OM_ENABLE_ENTERPRISE_MODULES and OM_ENABLE_ENTERPRISE_MODULES_RATE_LIMIT_PROVIDERS', () => {
    expect(isEnterpriseRateLimitProviderActivationEnabled({})).toBe(false)
    expect(isEnterpriseRateLimitProviderActivationEnabled({ [ENTERPRISE_MODULES_ENV]: 'true' })).toBe(false)
    expect(isEnterpriseRateLimitProviderActivationEnabled({ [ENTERPRISE_RATE_LIMIT_PROVIDERS_ENV]: 'true' })).toBe(false)
    expect(
      isEnterpriseRateLimitProviderActivationEnabled({
        [ENTERPRISE_MODULES_ENV]: 'true',
        [ENTERPRISE_RATE_LIMIT_PROVIDERS_ENV]: 'false',
      }),
    ).toBe(false)
    expect(
      isEnterpriseRateLimitProviderActivationEnabled({
        [ENTERPRISE_MODULES_ENV]: 'true',
        [ENTERPRISE_RATE_LIMIT_PROVIDERS_ENV]: 'true',
      }),
    ).toBe(true)
  })

  it('fails closed BEFORE evaluating settings() or importing any cloud SDK when gate is closed', async () => {
    const loadSpy = jest.fn()
    const settingsSpy = jest.fn()
    const closedEnv = {
      RATE_LIMIT_ENABLED: 'true',
      [RATE_LIMIT_PROVIDER_ENV]: 'open-mercato/aws-elasticache',
      [RATE_LIMIT_NAMESPACE_ENV]: 'prod',
      [ENTERPRISE_MODULES_ENV]: 'true',
      // sub-flag intentionally omitted
    }

    const registration = defineEnterpriseRateLimitProviderRegistration({
      id: 'open-mercato/aws-elasticache',
      load: loadSpy,
      settings: settingsSpy,
      env: closedEnv,
    })

    await expect(
      prepareRateLimitProviderSelection({ env: closedEnv, registrations: [registration] }),
    ).rejects.toMatchObject({ code: 'enterprise_required' })

    expect(loadSpy).not.toHaveBeenCalled()
    expect(settingsSpy).not.toHaveBeenCalled()
  })

  it('activates cleanly when both flags are enabled', async () => {
    const openEnv = {
      RATE_LIMIT_ENABLED: 'true',
      [RATE_LIMIT_PROVIDER_ENV]: 'open-mercato/aws-elasticache',
      [RATE_LIMIT_NAMESPACE_ENV]: 'prod',
      [ENTERPRISE_MODULES_ENV]: 'true',
      [ENTERPRISE_RATE_LIMIT_PROVIDERS_ENV]: 'true',
    }
    const baseDef = defineRateLimitProvider({
      id: 'open-mercato/aws-elasticache',
      settings: z.object({ host: z.string().min(1) }).strict(),
      capability: () => ({ placement: 'shared' }),
      create: () => dummyStore,
    })
    const gated = gateEnterpriseRateLimitProvider('open-mercato/aws-elasticache', baseDef, openEnv)
    const registration = defineEnterpriseRateLimitProviderRegistration({
      id: 'open-mercato/aws-elasticache',
      load: async () => gated,
      settings: () => ({ host: 'valkey.internal' }),
      env: openEnv,
    })

    const prepared = await prepareRateLimitProviderSelection({ env: openEnv, registrations: [registration] })
    expect(prepared?.id).toBe('open-mercato/aws-elasticache')
    expect(prepared?.placement).toBe('shared')
  })

  it('assertEnterpriseRateLimitProviderActivation throws enterprise_required when closed', () => {
    expect(() => assertEnterpriseRateLimitProviderActivation('open-mercato/vercel-upstash', {})).toThrow(
      /enterprise_required/,
    )
  })
})
