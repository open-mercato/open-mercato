import { createCacheProviderHostContext } from '@open-mercato/cache/provider'
import {
  createGoogleIamTokenSource,
  createGoogleMemorystoreProvider,
  GOOGLE_MEMORYSTORE_CACHE_PROVIDER_ID,
  settings,
  toMemorystoreRespSettings,
} from '../index'
import type { GoogleAccessTokenClient } from '../index'
import { createCachedCredentialsProvider } from '@open-mercato/enterprise-cache-provider-managed-kit'

const provider = createGoogleMemorystoreProvider()

const CA = '-----BEGIN CERTIFICATE-----\nSERVER-CA-MATERIAL\n-----END CERTIFICATE-----\n'
const base = {
  product: 'valkey',
  clusterMode: 'enabled',
  discoveryEndpoint: { host: '10.128.0.7' },
  auth: { kind: 'iam' },
  tls: { ca: CA },
} as const

describe('google memorystore settings', () => {
  it('accepts only Memorystore for Valkey, cluster mode enabled, IAM, TLS with server CA', () => {
    const parsed = settings.parse(base)
    expect(parsed).toMatchObject({ discoveryEndpoint: { port: 6379 }, auth: { credentials: 'application-default', reauthIntervalMs: 600000 }, maxRetriesPerRequest: 3 })
    expect(provider.id).toBe(GOOGLE_MEMORYSTORE_CACHE_PROVIDER_ID)
  })

  it.each([
    ['Valkey cluster mode disabled', { ...base, clusterMode: 'disabled' }],
    ['Memorystore for Redis', { ...base, product: 'redis' }],
    ['Memorystore for Redis Cluster', { ...base, product: 'redis-cluster' }],
    ['Redis AUTH string', { ...base, auth: { kind: 'auth-string', password: 'p' } }],
    ['service account key in settings', { ...base, auth: { kind: 'iam', keyFile: '/tmp/key.json' } }],
    ['TLS without server CA', { ...base, tls: {} }],
    ['TLS verification bypass', { ...base, tls: { ca: CA, rejectUnauthorized: false } }],
    ['explicit shard list', { ...base, nodes: [{ host: 'a' }] }],
    ['unknown key', { ...base, db: 0 }],
  ])('rejects %s', (_label, input) => {
    expect(settings.safeParse(input).success).toBe(false)
  })

  it('maps the discovery endpoint to a cluster seed with CA verification on every shard connection', () => {
    const resp = toMemorystoreRespSettings(settings.parse({ ...base, tls: { ca: CA, servername: 'memorystore.internal' } }))
    expect(resp).toMatchObject({ mode: 'cluster', nodes: [{ host: '10.128.0.7', port: 6379 }], tls: { ca: CA, servername: 'memorystore.internal', rejectUnauthorized: true } })
    expect(toMemorystoreRespSettings(settings.parse(base)).tls).toEqual({ ca: CA, rejectUnauthorized: true })
  })

  it('redacts CA material', () => {
    const redacted = JSON.stringify(provider.redact?.(settings.parse(base)))
    expect(redacted).not.toContain('SERVER-CA-MATERIAL')
    expect(redacted).not.toContain(base.discoveryEndpoint.host)
    expect(redacted).toContain('"ca":"configured"')
  })
})

describe('Google IAM token source', () => {
  it('uses the access token as a password-only AUTH credential and accepts both client result shapes', async () => {
    await expect(createGoogleIamTokenSource({ getAccessToken: async () => 'ya29.token-a', credentials: { expiry_date: 7_000_000 } })()).resolves.toEqual({ password: 'ya29.token-a', expiresAt: 7_000_000 })
    await expect(createGoogleIamTokenSource({ getAccessToken: async () => ({ token: 'ya29.token-b' }) })()).resolves.toMatchObject({ password: 'ya29.token-b' })
    await expect(createGoogleIamTokenSource({ getAccessToken: async () => ({ token: null }) })()).rejects.toMatchObject({ code: 'unavailable' })
  })

  it('reports the expiry the auth library holds for the returned token, not an assumed lifetime', async () => {
    let clock = 0
    let issued = 0
    const client: GoogleAccessTokenClient & { credentials: { expiry_date?: number | null } } = {
      credentials: {},
      async getAccessToken() {
        issued += 1
        this.credentials = { expiry_date: clock + (issued === 1 ? 20 * 60_000 : 60 * 60_000) }
        return { token: `ya29.token-${issued}` }
      },
    }
    await expect(createGoogleIamTokenSource(client)()).resolves.toEqual({ password: 'ya29.token-1', expiresAt: 20 * 60_000 })
    clock = 30 * 60_000
    await expect(createGoogleIamTokenSource(client)()).resolves.toEqual({ password: 'ya29.token-2', expiresAt: 90 * 60_000 })
    await expect(createGoogleIamTokenSource({ getAccessToken: async () => 'ya29.no-expiry', credentials: { expiry_date: null } })()).resolves.toEqual({ password: 'ya29.no-expiry', expiresAt: null })
  })

  it('refreshes through the cache and re-AUTHs before the real expiry', async () => {
    let clock = 0
    let issued = 0
    const client: GoogleAccessTokenClient & { credentials: { expiry_date?: number | null } } = {
      credentials: {},
      async getAccessToken() {
        issued += 1
        this.credentials = { expiry_date: clock + 8 * 60_000 }
        return `ya29.token-${issued}`
      },
    }
    const cached = createCachedCredentialsProvider(createGoogleIamTokenSource(client), { providerId: provider.id, sourceLabel: 'ADC', refreshSkewMs: 5 * 60_000, now: () => clock })
    expect(await cached()).toEqual({ password: 'ya29.token-1' })
    expect(cached.nextRefreshDelayMs(10 * 60_000)).toBe(3 * 60_000)
    clock += 2 * 60_000
    expect((await cached()).password).toBe('ya29.token-1')
    clock += 60_000
    expect((await cached()).password).toBe('ya29.token-2')
  })
})

const sdk = { loads: 0, getClientCalls: 0, tokens: 0, failGetClientOnce: false }
jest.mock('google-auth-library', () => {
  sdk.loads += 1
  return {
    GoogleAuth: class {
      async getClient() {
        sdk.getClientCalls += 1
        if (sdk.failGetClientOnce) {
          sdk.failGetClientOnce = false
          throw new Error('metadata server temporarily unavailable')
        }
        return {
          credentials: { expiry_date: Date.now() + 3_600_000 },
          async getAccessToken() {
            sdk.tokens += 1
            return { token: 'ya29.fake' }
          },
        }
      }
    },
  }
})

describe('cloud SDK loading order', () => {
  const keys = ['OM_ENABLE_ENTERPRISE_MODULES', 'OM_ENABLE_ENTERPRISE_MODULES_CACHE_PROVIDERS']
  afterEach(() => {
    for (const key of keys) delete process.env[key]
    sdk.failGetClientOnce = false
  })

  it('never imports google-auth-library while the gate is closed', async () => {
    await expect(Promise.resolve().then(() => provider.create(settings.parse(base), createCacheProviderHostContext({ id: provider.id, namespace: 'sdk-order' })))).rejects.toMatchObject({ code: 'unavailable' })
    expect(sdk.loads).toBe(0)
  })

  it('retries Application Default Credentials client discovery after a transient failure and fetches a token once the gate is open', async () => {
    for (const key of keys) process.env[key] = 'true'
    sdk.failGetClientOnce = true
    const beforeCalls = sdk.getClientCalls
    const beforeTokens = sdk.tokens
    const config = settings.parse({
      ...base,
      discoveryEndpoint: { host: '127.0.0.1', port: 1 },
      tls: { ca: CA, servername: 'localhost' },
      connectTimeoutMs: 200,
      maxRetriesPerRequest: 0,
    })
    const context = createCacheProviderHostContext({ id: provider.id, namespace: 'sdk-retry' })
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    let strategy: unknown = null
    try {
      await expect(provider.create(config, context)).rejects.toMatchObject({ code: 'unavailable' })
      expect(sdk.loads).toBe(1)
      expect(sdk.getClientCalls).toBe(beforeCalls + 1)
      expect(sdk.tokens).toBe(beforeTokens)

      strategy = await Promise.resolve(provider.create(config, context)).catch((error: unknown) => error)
      expect(sdk.getClientCalls).toBe(beforeCalls + 2)
      expect(sdk.tokens).toBe(beforeTokens + 1)
    } finally {
      warn.mockRestore()
      if (strategy && typeof (strategy as { close?: unknown }).close === 'function') {
        await (strategy as { close(): Promise<void> }).close()
      }
    }
  })
})
