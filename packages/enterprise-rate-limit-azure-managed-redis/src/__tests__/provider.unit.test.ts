import {
  RATE_LIMIT_NAMESPACE_ENV,
  RATE_LIMIT_PROVIDER_ENV,
  prepareRateLimitProviderSelection,
  resetRateLimitProviderSelection,
} from '@open-mercato/shared/lib/ratelimit/provider'
import {
  createEntraTokenSource,
  decodeJwtObjectId,
  redactAzureManagedRedisRateLimitSettings,
  settings,
} from '../provider'
import { azureManagedRedisRateLimitProviderRegistration } from '../registration'

function makeFakeJwt(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url')
  return `${header}.${payload}.sig`
}

describe('@open-mercato/enterprise-rate-limit-azure-managed-redis', () => {
  afterEach(() => {
    resetRateLimitProviderSelection()
  })

  it('admits only non-clustered + Microsoft Entra ID on default port 10000', () => {
    const valid = settings.safeParse({
      clusteringPolicy: 'non-clustered',
      host: 'om-rl.eastus.redis.azure.net',
      auth: { kind: 'entra' },
    })
    expect(valid.success).toBe(true)
    if (valid.success) {
      expect(valid.data.port).toBe(10_000)
      expect(redactAzureManagedRedisRateLimitSettings(valid.data)).toMatchObject({
        clusteringPolicy: 'non-clustered',
        auth: { kind: 'entra', identity: 'default', objectId: 'from-token' },
      })
    }

    expect(
      settings.safeParse({
        clusteringPolicy: 'oss-cluster',
        host: 'om-rl.eastus.redis.azure.net',
        auth: { kind: 'entra' },
      }).success,
    ).toBe(false)
  })

  it('extracts Entra JWT oid claim and falls back to explicit auth.objectId', async () => {
    const jwt = makeFakeJwt({ oid: '11111111-2222-3333-4444-555555555555' })
    expect(decodeJwtObjectId(jwt)).toBe('11111111-2222-3333-4444-555555555555')

    const parsed = settings.parse({
      clusteringPolicy: 'non-clustered',
      host: 'om-rl.eastus.redis.azure.net',
      auth: { kind: 'entra' },
    })
    const expires = Date.now() + 3_600_000
    const source = createEntraTokenSource(
      { getToken: async () => ({ token: jwt, expiresOnTimestamp: expires }) },
      parsed.auth,
    )
    expect(await source()).toEqual({
      username: '11111111-2222-3333-4444-555555555555',
      password: jwt,
      expiresAt: expires,
    })
  })

  it('fails closed on /registration when Enterprise flags are off', async () => {
    const settingsSpy = jest.fn()
    const env = {
      RATE_LIMIT_ENABLED: 'true',
      [RATE_LIMIT_PROVIDER_ENV]: 'open-mercato/azure-managed-redis',
      [RATE_LIMIT_NAMESPACE_ENV]: 'prod',
    }
    const reg = azureManagedRedisRateLimitProviderRegistration({ settings: settingsSpy, env })
    await expect(prepareRateLimitProviderSelection({ env, registrations: [reg] })).rejects.toMatchObject({
      code: 'enterprise_required',
    })
    expect(settingsSpy).not.toHaveBeenCalled()
  })
})
