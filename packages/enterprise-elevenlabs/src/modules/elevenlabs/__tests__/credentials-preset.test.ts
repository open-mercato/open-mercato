import type { IntegrationScope } from '@open-mercato/shared/modules/integrations/types'
import {
  acceptedSecrets,
  createElevenLabsClientFactory,
  isElevenLabsNotConfiguredError,
  parseElevenLabsCredentials,
  readRuntimeState,
  saveCredentialField,
  writeRuntimeState,
  type ElevenLabsCredentialsStore,
} from '../lib/credentials'
import { applyElevenLabsEnvPreset, readElevenLabsEnvPreset, resolvePublicBaseUrl } from '../lib/preset'
import { createElevenLabsHealthCheck } from '../lib/health'
import { computeCredentialRouteKey, constantTimeEquals, generateBindingRouteKey, generateToolSecret } from '../lib/route-keys'
import { ELEVENLABS_INTEGRATION_ID, ELEVENLABS_RUNTIME_STATE_ID } from '../lib/constants'
import type { ElevenLabsFetch } from '../lib/client'

const scope: IntegrationScope = { tenantId: 'tenant-1', organizationId: 'org-1' }

function memoryStore(initial: Record<string, Record<string, unknown>> = {}) {
  const data = new Map<string, Record<string, unknown>>(Object.entries(initial))
  const store: ElevenLabsCredentialsStore & { data: typeof data; saves: number } = {
    data,
    saves: 0,
    async getRaw(integrationId) {
      return data.get(integrationId) ?? null
    },
    async save(integrationId, credentials) {
      store.saves += 1
      data.set(integrationId, { ...credentials })
    },
  }
  return store
}

describe('parseElevenLabsCredentials', () => {
  it('normalizes blanks to null and resolves the region host', () => {
    const parsed = parseElevenLabsCredentials({ apiKey: ' key ', region: 'eu', toolSecret: '  ' })
    expect(parsed.apiKey).toBe('key')
    expect(parsed.toolSecret).toBeNull()
    expect(parsed.baseUrl).toBe('https://api.eu.residency.elevenlabs.io')
  })

  it('ignores the test base URL outside the integration runner', () => {
    const parsed = parseElevenLabsCredentials({ apiKey: 'k', testApiBaseUrl: 'http://127.0.0.1:5999' }, {})
    expect(parsed.baseUrl).toBe('https://api.elevenlabs.io')
    const testParsed = parseElevenLabsCredentials(
      { apiKey: 'k', testApiBaseUrl: 'http://127.0.0.1:5999' },
      { OM_INTEGRATION_TEST: 'true', OM_TEST_MODE: '1' },
    )
    expect(testParsed.baseUrl).toBe('http://127.0.0.1:5999')
  })
})

describe('credential store helpers', () => {
  it('keeps other fields when saving one field', async () => {
    const store = memoryStore({ [ELEVENLABS_INTEGRATION_ID]: { apiKey: 'k', region: 'us' } })
    await saveCredentialField(store, scope, 'toolSecret', 'omts_x')
    expect(store.data.get(ELEVENLABS_INTEGRATION_ID)).toEqual({ apiKey: 'k', region: 'us', toolSecret: 'omts_x' })
  })

  it('stores runtime state under a separate credentials key', async () => {
    const store = memoryStore()
    await writeRuntimeState(store, scope, { postCallWebhookId: 'wh_1' })
    await writeRuntimeState(store, scope, { toolSecretPrevious: 'old' })
    expect(store.data.has(ELEVENLABS_INTEGRATION_ID)).toBe(false)
    await expect(readRuntimeState(store, scope)).resolves.toEqual({ postCallWebhookId: 'wh_1', toolSecretPrevious: 'old' })
    expect(store.data.get(ELEVENLABS_RUNTIME_STATE_ID)).toBeDefined()
  })

  it('accepts the previous secret only inside the grace window', () => {
    const now = new Date('2026-12-14T12:00:00Z')
    expect(acceptedSecrets('new', 'old', '2026-12-14T00:00:00Z', now)).toEqual(['new', 'old'])
    expect(acceptedSecrets('new', 'old', '2026-12-12T00:00:00Z', now)).toEqual(['new'])
    expect(acceptedSecrets(null, null, null, now)).toEqual([])
  })

  it('throws a typed error when no api key is stored', async () => {
    const factory = createElevenLabsClientFactory({ credentialsService: memoryStore() })
    const error = await factory(scope).catch((caught: unknown) => caught)
    expect(isElevenLabsNotConfiguredError(error)).toBe(true)
  })
})

describe('route keys', () => {
  it('generates url-safe random keys and prefixed tool secrets', () => {
    const first = generateBindingRouteKey()
    expect(first).toMatch(/^[A-Za-z0-9_-]{32}$/)
    expect(generateBindingRouteKey()).not.toBe(first)
    expect(generateToolSecret()).toMatch(/^omts_[A-Za-z0-9_-]+$/)
  })

  it('derives a stable credential route key without exposing the api key', () => {
    const key = computeCredentialRouteKey('xi_secret')
    expect(key).toBe(computeCredentialRouteKey('xi_secret'))
    expect(key).not.toContain('xi_secret')
    expect(key).toHaveLength(32)
    expect(computeCredentialRouteKey('other')).not.toBe(key)
  })

  it('compares secrets in constant time', () => {
    expect(constantTimeEquals('abc', 'abc')).toBe(true)
    expect(constantTimeEquals('abc', 'abd')).toBe(false)
    expect(constantTimeEquals('abc', 'abcd')).toBe(false)
  })
})

describe('env preset', () => {
  it('reads the OM_ELEVENLABS_* variables', () => {
    expect(readElevenLabsEnvPreset({})).toEqual({ status: 'absent' })
    expect(readElevenLabsEnvPreset({ OM_ELEVENLABS_API_KEY: 'k', OM_ELEVENLABS_REGION: 'moon' }).status).toBe('invalid')
    expect(readElevenLabsEnvPreset({ OM_ELEVENLABS_API_KEY: 'k', OM_ELEVENLABS_REGION: 'EU', OM_ELEVENLABS_TOOL_SECRET: 's' })).toEqual({
      status: 'ready',
      credentials: { apiKey: 'k', region: 'eu', postCallWebhookSecret: null, toolSecret: 's' },
    })
  })

  it('saves credentials, enables the integration and runs the health check', async () => {
    const store = memoryStore()
    const upsert = jest.fn(async () => undefined)
    const runHealthCheck = jest.fn(async () => ({ status: 'healthy' }))
    const outcome = await applyElevenLabsEnvPreset({
      credentialsService: store,
      integrationStateService: { upsert },
      integrationHealthService: { runHealthCheck },
      scope,
      env: { OM_ELEVENLABS_API_KEY: 'k', OM_ELEVENLABS_REGION: 'sg' },
    })
    expect(outcome).toEqual({ status: 'applied', credentialsAction: 'saved', health: 'healthy' })
    expect(store.data.get(ELEVENLABS_INTEGRATION_ID)).toEqual({ apiKey: 'k', region: 'sg' })
    expect(upsert).toHaveBeenCalledWith(ELEVENLABS_INTEGRATION_ID, { isEnabled: true }, scope)
  })

  it('keeps stored credentials unless forced', async () => {
    const store = memoryStore({ [ELEVENLABS_INTEGRATION_ID]: { apiKey: 'existing', toolSecret: 'keep' } })
    const upsert = jest.fn(async () => undefined)
    const kept = await applyElevenLabsEnvPreset({ credentialsService: store, integrationStateService: { upsert }, scope, env: { OM_ELEVENLABS_API_KEY: 'k' } })
    expect(kept).toEqual({ status: 'applied', credentialsAction: 'kept', health: 'skipped' })
    expect(store.saves).toBe(0)
    const forced = await applyElevenLabsEnvPreset({ credentialsService: store, integrationStateService: { upsert }, scope, force: true, env: { OM_ELEVENLABS_API_KEY: 'k' } })
    expect(forced.status).toBe('applied')
    expect(store.data.get(ELEVENLABS_INTEGRATION_ID)).toEqual({ apiKey: 'k', region: 'default', toolSecret: 'keep' })
  })

  it('skips when the env preset is absent', async () => {
    const upsert = jest.fn(async () => undefined)
    const outcome = await applyElevenLabsEnvPreset({ credentialsService: memoryStore(), integrationStateService: { upsert }, scope, env: {} })
    expect(outcome.status).toBe('skipped')
    expect(upsert).not.toHaveBeenCalled()
  })

  it('resolves the public base URL from the dedicated variable first', () => {
    expect(resolvePublicBaseUrl({ OM_ELEVENLABS_PUBLIC_BASE_URL: 'https://om.example.com/', APP_URL: 'https://app.example.com' })).toBe('https://om.example.com')
    expect(resolvePublicBaseUrl({ APP_URL: 'https://app.example.com' })).toBe('https://app.example.com')
    expect(resolvePublicBaseUrl({ APP_URL: 'ftp://x' })).toBeNull()
    expect(resolvePublicBaseUrl({})).toBeNull()
  })
})

describe('health check', () => {
  const okFetch: ElevenLabsFetch = async () => new Response(JSON.stringify({ agents: [], has_more: false }), { status: 200 })

  it('is unhealthy without an api key', async () => {
    const result = await createElevenLabsHealthCheck({ fetchImpl: okFetch }).check({})
    expect(result.status).toBe('unhealthy')
  })

  it('probes the agents list with page_size=1 and reports missing secrets as degraded', async () => {
    const urls: string[] = []
    const fetchImpl: ElevenLabsFetch = async (url, init) => {
      urls.push(url)
      return okFetch(url, init)
    }
    const result = await createElevenLabsHealthCheck({ fetchImpl }).check({ apiKey: 'k', region: 'us' })
    expect(result.status).toBe('degraded')
    expect(urls[0]).toBe('https://api.us.elevenlabs.io/v1/convai/agents?page_size=1')
    const healthy = await createElevenLabsHealthCheck({ fetchImpl: okFetch }).check({ apiKey: 'k', toolSecret: 't', postCallWebhookSecret: 'w' })
    expect(healthy.status).toBe('healthy')
  })

  it('is unhealthy when the key is rejected', async () => {
    const fetchImpl: ElevenLabsFetch = async () => new Response('{}', { status: 401 })
    const result = await createElevenLabsHealthCheck({ fetchImpl }).check({ apiKey: 'k' })
    expect(result.status).toBe('unhealthy')
    expect(result.details?.code).toBe('unauthorized')
  })
})
