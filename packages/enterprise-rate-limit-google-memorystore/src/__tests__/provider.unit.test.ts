import {
  RATE_LIMIT_NAMESPACE_ENV,
  RATE_LIMIT_PROVIDER_ENV,
  prepareRateLimitProviderSelection,
  resetRateLimitProviderSelection,
} from '@open-mercato/shared/lib/ratelimit/provider'
import {
  createGoogleIamTokenSource,
  redactGoogleMemorystoreRateLimitSettings,
  settings,
  toMemorystoreRespEndpoint,
} from '../provider'
import { googleMemorystoreRateLimitProviderRegistration } from '../registration'

describe('@open-mercato/enterprise-rate-limit-google-memorystore', () => {
  afterEach(() => {
    resetRateLimitProviderSelection()
  })

  it('requires tls.ca and admits only valkey cluster + iam in first release profile', () => {
    const missingCa = settings.safeParse({
      product: 'valkey',
      topology: 'cluster',
      authMode: 'iam',
      host: '10.0.0.5',
      tls: {},
    })
    expect(missingCa.success).toBe(false)

    const valid = settings.safeParse({
      product: 'valkey',
      topology: 'cluster',
      authMode: 'iam',
      host: '10.0.0.5',
      tls: { ca: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----' },
    })
    expect(valid.success).toBe(true)
    if (valid.success) {
      const endpoint = toMemorystoreRespEndpoint(valid.data)
      expect(endpoint.mode).toBe('cluster')
      expect(endpoint.tls.rejectUnauthorized).toBe(true)
      expect(endpoint.tls.ca).toContain('BEGIN CERTIFICATE')
      expect(redactGoogleMemorystoreRateLimitSettings(valid.data).tls).toMatchObject({ ca: 'configured' })
    }
  })

  it('reads real credentials.expiry_date from google-auth-library client', async () => {
    const expiry = Date.now() + 3_600_000
    const source = createGoogleIamTokenSource({
      getAccessToken: async () => ({ token: 'ya29.gcp-token' }),
      credentials: { expiry_date: expiry },
    })
    const tok = await source()
    expect(tok).toEqual({ password: 'ya29.gcp-token', expiresAt: expiry })
  })

  it('fails closed on /registration when Enterprise flags are off', async () => {
    const settingsSpy = jest.fn()
    const env = {
      RATE_LIMIT_ENABLED: 'true',
      [RATE_LIMIT_PROVIDER_ENV]: 'open-mercato/google-memorystore',
      [RATE_LIMIT_NAMESPACE_ENV]: 'prod',
    }
    const reg = googleMemorystoreRateLimitProviderRegistration({ settings: settingsSpy, env })
    await expect(prepareRateLimitProviderSelection({ env, registrations: [reg] })).rejects.toMatchObject({
      code: 'enterprise_required',
    })
    expect(settingsSpy).not.toHaveBeenCalled()
  })
})
