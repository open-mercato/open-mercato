import {
  RATE_LIMIT_NAMESPACE_ENV,
  RATE_LIMIT_PROVIDER_ENV,
  prepareRateLimitProviderSelection,
  resetRateLimitProviderSelection,
} from '@open-mercato/shared/lib/ratelimit/provider'
import {
  ENTERPRISE_MODULES_ENV,
  ENTERPRISE_RATE_LIMIT_PROVIDERS_ENV,
} from '@open-mercato/enterprise-rate-limit-kit'
import {
  createElastiCacheIamToken,
  redactAwsElastiCacheRateLimitSettings,
  settings,
} from '../provider'
import { awsElastiCacheRateLimitProviderRegistration } from '../registration'

describe('@open-mercato/enterprise-rate-limit-aws-elasticache', () => {
  afterEach(() => {
    resetRateLimitProviderSelection()
  })

  it('admits only the first release profile (node-standalone valkey + iam + strict TLS)', () => {
    const valid = settings.safeParse({
      engine: 'valkey',
      deploymentMode: 'node-standalone',
      authMode: 'iam',
      host: 'primary.rl-group.abc123.euw1.cache.amazonaws.com',
      region: 'eu-west-1',
      cacheName: 'om-prod-rl',
      userId: 'om-rl-user',
    })
    expect(valid.success).toBe(true)
    if (valid.success) {
      expect(valid.data.port).toBe(6379)
      expect(valid.data.commandTimeoutMs).toBe(1000)
      expect(redactAwsElastiCacheRateLimitSettings(valid.data)).toMatchObject({
        engine: 'valkey',
        deploymentMode: 'node-standalone',
        userId: '[redacted]',
      })
    }

    // Unqualified profiles must be rejected
    expect(settings.safeParse({
      engine: 'redis',
      deploymentMode: 'node-standalone',
      authMode: 'iam',
      host: 'h',
      region: 'eu-west-1',
      cacheName: 'om-prod-rl',
      userId: 'om-rl-user',
    }).success).toBe(false)

    expect(settings.safeParse({
      engine: 'valkey',
      deploymentMode: 'serverless',
      authMode: 'iam',
      host: 'h',
      region: 'eu-west-1',
      cacheName: 'om-prod-rl',
      userId: 'om-rl-user',
    }).success).toBe(false)

    // Insecure TLS bypass rejected by strict schema
    expect(settings.safeParse({
      engine: 'valkey',
      deploymentMode: 'node-standalone',
      authMode: 'iam',
      host: 'h',
      region: 'eu-west-1',
      cacheName: 'om-prod-rl',
      userId: 'om-rl-user',
      tls: { rejectUnauthorized: false },
    }).success).toBe(false)
  })

  it('signs a 900s SigV4 ElastiCache IAM connect token without leaking credentials', async () => {
    const token = await createElastiCacheIamToken({
      userId: 'om-rl-user',
      cacheName: 'om-prod-rl',
      region: 'eu-west-1',
      credentials: { accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'super-secret-aws-key' },
      signingDate: new Date('2026-12-11T12:00:00Z'),
    })
    expect(token).toContain('om-prod-rl/?')
    expect(token).toContain('Action=connect')
    expect(token).toContain('User=om-rl-user')
    expect(token).toContain('X-Amz-Expires=900')
    expect(token).not.toContain('super-secret-aws-key')
  })

  it('fails closed on /registration before evaluating settings when Enterprise flags are off', async () => {
    const settingsSpy = jest.fn()
    const env = {
      RATE_LIMIT_ENABLED: 'true',
      [RATE_LIMIT_PROVIDER_ENV]: 'open-mercato/aws-elasticache',
      [RATE_LIMIT_NAMESPACE_ENV]: 'prod',
      [ENTERPRISE_MODULES_ENV]: 'true',
      [ENTERPRISE_RATE_LIMIT_PROVIDERS_ENV]: 'false',
    }
    const reg = awsElastiCacheRateLimitProviderRegistration({ settings: settingsSpy, env })
    await expect(prepareRateLimitProviderSelection({ env, registrations: [reg] })).rejects.toMatchObject({
      code: 'enterprise_required',
    })
    expect(settingsSpy).not.toHaveBeenCalled()
  })
})
