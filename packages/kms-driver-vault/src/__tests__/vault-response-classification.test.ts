import { VaultKmsClient, type VaultKmsClientOptions, type VaultKmsErrorCode } from '../index'
import { vault222Responses, type RecordedVaultResponse } from './fixtures/vault-2.2.2-responses'

type FetchCall = { url: string; init?: RequestInit }
type Responder = (call: FetchCall) => Response | Promise<Response>

const KEY = Buffer.alloc(32, 7).toString('base64')
const VAULT_ADDR = 'http://vault.test'
const VAULT_TOKEN = 'test-token'
const TENANT_ID = 'tenant-1'
const COOLDOWN_MS = 30_000

function json(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function recorded(response: RecordedVaultResponse): Response {
  return json(response.status, response.body)
}

function installFetch(responder: Responder): FetchCall[] {
  const calls: FetchCall[] = []
  ;(globalThis as { fetch?: typeof fetch }).fetch = (async (url: string, init?: RequestInit) => {
    const call = { url: String(url), init }
    calls.push(call)
    return responder(call)
  }) as typeof fetch
  return calls
}

function writes(calls: FetchCall[]): FetchCall[] {
  return calls.filter((call) => call.init?.method === 'POST')
}

function makeLogger() {
  return { info: jest.fn(), warn: jest.fn() }
}

function client(opts: Partial<VaultKmsClientOptions> = {}): VaultKmsClient {
  return new VaultKmsClient({ vaultAddr: VAULT_ADDR, vaultToken: VAULT_TOKEN, recoveryCooldownMs: COOLDOWN_MS, ...opts })
}

const breakerOpeningCases: Array<[string, () => Response, VaultKmsErrorCode]> = [
  ['401', () => json(401, { errors: ['missing client token'] }), 'denied'],
  ['403 invalid token', () => recorded(vault222Responses.invalidToken), 'denied'],
  ['403 permission denied', () => recorded(vault222Responses.permissionDenied), 'denied'],
  ['429 rate limit', () => recorded(vault222Responses.rateLimited), 'unavailable'],
  ['400', () => json(400, { errors: ['bad request'] }), 'unavailable'],
  ['405', () => json(405, { errors: [] }), 'unavailable'],
  ['500', () => json(500, { errors: ['internal error'] }), 'unavailable'],
  ['503', () => json(503, { errors: ['Vault is sealed'] }), 'unavailable'],
  ['404 no handler for route', () => recorded(vault222Responses.noHandlerForRoute), 'bad_route'],
  ['404 KV v2 invalid path warning', () => recorded(vault222Responses.kvV2InvalidPath), 'bad_route'],
  ['404 with an unknown error', () => json(404, { errors: ['something else'] }), 'bad_route'],
  ['404 with an empty JSON object (a proxy, not Vault)', () => json(404, {}), 'bad_route'],
  ['404 with a body that is not JSON', () => new Response('<html>not found</html>', { status: 404 }), 'bad_route'],
]

const keyDeletedCases: Array<[string, RecordedVaultResponse, RegExp, string]> = [
  ['soft-deleted', vault222Responses.softDeleted, /vault kv undelete/, 'VAULT_KEY_DELETED'],
  ['destroyed', vault222Responses.destroyed, /permanently destroyed/, 'VAULT_KEY_DESTROYED'],
]

afterEach(() => {
  jest.useRealTimers()
})

describe('readVault classification of recorded Vault 2.2.2 responses', () => {
  it('treats a 404 with an empty errors list as absent: null, healthy, and the only case that creates', async () => {
    let created = false
    const calls = installFetch((call) => {
      if (call.init?.method === 'POST') {
        created = true
        return json(200, { data: { version: 1 } })
      }
      return created ? json(200, { data: { data: { key: KEY } } }) : recorded(vault222Responses.absent)
    })
    const strict = client({ strict: true })
    await expect(strict.getTenantDek(TENANT_ID)).resolves.toBeNull()
    expect(strict.isHealthy()).toBe(true)
    const dek = await strict.createTenantDek(TENANT_ID)
    expect(dek).toMatchObject({ tenantId: TENANT_ID })
    expect(writes(calls)).toHaveLength(1)
  })

  it.each(breakerOpeningCases)('%s → %s, opens the breaker, and never creates a key', async (_label, responder, code) => {
    const strictCalls = installFetch(() => responder())
    const strict = client({ strict: true })
    await expect(strict.getTenantDek(TENANT_ID)).rejects.toMatchObject({ name: 'VaultKmsError', code })
    expect(strict.isHealthy()).toBe(false)
    await expect(strict.createTenantDek(TENANT_ID)).rejects.toMatchObject({ code })
    expect(writes(strictCalls)).toHaveLength(0)

    const legacyCalls = installFetch(() => responder())
    const legacy = client()
    await expect(legacy.getTenantDek(TENANT_ID)).resolves.toBeNull()
    expect(legacy.isHealthy()).toBe(false)
    await expect(legacy.createTenantDek(TENANT_ID)).resolves.toBeNull()
    expect(writes(legacyCalls)).toHaveLength(0)
  })

  it.each(keyDeletedCases)('a %s key is key_deleted: no create, breaker closed, one request per write', async (_label, response) => {
    const strictCalls = installFetch(() => recorded(response))
    const strict = client({ strict: true })
    await expect(strict.getTenantDek(TENANT_ID)).rejects.toMatchObject({ name: 'VaultKmsError', code: 'key_deleted' })
    expect(strict.isHealthy()).toBe(true)
    await expect(strict.createTenantDek(TENANT_ID)).rejects.toMatchObject({ code: 'key_deleted' })
    expect(strict.isHealthy()).toBe(true)

    const legacyCalls = installFetch(() => recorded(response))
    const legacy = client()
    await expect(legacy.createTenantDek(TENANT_ID)).resolves.toBeNull()
    expect(legacyCalls).toHaveLength(1)
    await expect(legacy.createTenantDek(TENANT_ID)).resolves.toBeNull()
    expect(legacyCalls).toHaveLength(2)
    expect(writes(legacyCalls)).toHaveLength(0)
    expect(writes(strictCalls)).toHaveLength(0)
    expect(legacy.isHealthy()).toBe(true)
  })

  it.each(keyDeletedCases)('logs the operator guidance for a %s key', async (_label, response, message, code) => {
    installFetch(() => recorded(response))
    const logger = makeLogger()
    await client({ logger }).createTenantDek(TENANT_ID)
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(message), expect.objectContaining({ path: expect.any(String) }))

    const redactedLogger = makeLogger()
    await client({ logger: redactedLogger, redactSensitiveLogs: true }).createTenantDek(TENANT_ID)
    expect(redactedLogger.warn).toHaveBeenCalledWith(expect.stringMatching(message), { code })
  })

  it('does not create a key when the soft-deleted version is the only thing in the slot (no CAS:0 retry loop)', async () => {
    const calls = installFetch(() => recorded(vault222Responses.softDeleted))
    await expect(client().createTenantDek(TENANT_ID)).resolves.toBeNull()
    expect(calls.map((call) => call.init?.method)).toEqual(['GET'])
  })

  it('logs a distinct reason per failure class, and only the code when logs are redacted', async () => {
    const reasons: Array<[() => Response, RegExp, string]> = [
      [() => recorded(vault222Responses.permissionDenied), /denied the tenant key read/, 'VAULT_READ_DENIED'],
      [() => recorded(vault222Responses.noHandlerForRoute), /no KV v2 route/, 'VAULT_READ_BAD_ROUTE'],
      [() => recorded(vault222Responses.rateLimited), /rate limited/, 'VAULT_REQUEST_FAILED'],
      [() => json(502), /server error/, 'VAULT_REQUEST_FAILED'],
      [() => json(418), /unexpected status/, 'VAULT_REQUEST_FAILED'],
    ]
    for (const [responder, message, code] of reasons) {
      installFetch(() => responder())
      const logger = makeLogger()
      await client({ logger }).getTenantDek(TENANT_ID)
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(message), expect.objectContaining({ path: expect.stringContaining(TENANT_ID) }))
      const redactedLogger = makeLogger()
      await client({ logger: redactedLogger, redactSensitiveLogs: true }).getTenantDek(TENANT_ID)
      expect(redactedLogger.warn).toHaveBeenCalledWith(expect.stringMatching(message), { code })
      expect(JSON.stringify(redactedLogger.warn.mock.calls)).not.toContain(TENANT_ID)
    }
  })

  it('treats a 404 body read that hits the request deadline as unavailable, not as a classified 404', async () => {
    jest.useFakeTimers()
    installFetch(({ init }) => {
      const stream = new ReadableStream({
        start(controller) {
          init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), { once: true })
        },
      })
      return new Response(stream, { status: 404 })
    })
    const strict = client({ strict: true })
    const result = expect(strict.getTenantDek(TENANT_ID)).rejects.toMatchObject({ code: 'unavailable', cause: { name: 'FetchTimeoutError' } })
    await jest.advanceTimersByTimeAsync(1_000)
    await result
    expect(strict.isHealthy()).toBe(false)
  })
})

describe('breaker recovery after a corrected token', () => {
  it('reports unhealthy until the cooldown elapses, then a read with the corrected token closes the breaker', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-06T00:00:00Z') })
    let tokenAccepted = false
    const calls = installFetch(() => (tokenAccepted ? json(200, { data: { data: { key: KEY } } }) : recorded(vault222Responses.invalidToken)))
    const strict = client({ strict: true })
    await expect(strict.getTenantDek(TENANT_ID)).rejects.toMatchObject({ code: 'denied' })
    expect(strict.isHealthy()).toBe(false)
    tokenAccepted = true
    jest.advanceTimersByTime(COOLDOWN_MS - 1)
    expect(strict.isHealthy()).toBe(false)
    jest.advanceTimersByTime(1)
    expect(strict.isHealthy()).toBe(true)
    await expect(strict.getTenantDek(TENANT_ID)).resolves.toMatchObject({ key: KEY })
    expect(strict.isHealthy()).toBe(true)
    expect(calls).toHaveLength(2)
  })
})

describe('strict getTenantDek honours the circuit breaker (QA F5)', () => {
  it.each(breakerOpeningCases)('after %s sends no further read until the cooldown elapses, then one probe', async (_label, responder) => {
    jest.useFakeTimers({ now: new Date('2026-12-06T00:00:00Z') })
    let failing = true
    const calls = installFetch(() => (failing ? responder() : json(200, { data: { data: { key: KEY } } })))
    const strict = client({ strict: true })
    await expect(strict.getTenantDek(TENANT_ID)).rejects.toMatchObject({ name: 'VaultKmsError' })
    for (let read = 0; read < 10; read += 1) {
      await expect(strict.getTenantDek(`tenant-${read}`)).rejects.toMatchObject({ code: 'unavailable' })
    }
    expect(calls).toHaveLength(1)
    failing = false
    jest.advanceTimersByTime(COOLDOWN_MS)
    await expect(strict.getTenantDek(TENANT_ID)).resolves.toMatchObject({ key: KEY })
    expect(calls).toHaveLength(2)
  })

  it('still serves a cached key while the breaker is open', async () => {
    let failing = false
    const calls = installFetch(() => (failing ? json(503, { errors: ['Vault is sealed'] }) : json(200, { data: { data: { key: KEY } } })))
    const strict = client({ strict: true })
    await expect(strict.getTenantDek(TENANT_ID)).resolves.toMatchObject({ key: KEY })
    failing = true
    await expect(strict.getTenantDek('tenant-other')).rejects.toMatchObject({ code: 'unavailable' })
    await expect(strict.getTenantDek(TENANT_ID)).resolves.toMatchObject({ key: KEY })
    expect(calls).toHaveLength(2)
  })

  it('keeps the legacy client reading on every call (null on failure)', async () => {
    const calls = installFetch(() => json(503, { errors: ['Vault is sealed'] }))
    const legacy = client()
    await expect(legacy.getTenantDek(TENANT_ID)).resolves.toBeNull()
    await expect(legacy.getTenantDek(TENANT_ID)).resolves.toBeNull()
    expect(calls).toHaveLength(2)
  })
})

describe('"No tenant DEK found in Vault" is logged only for an absent key (QA N3)', () => {
  it('is logged after Vault answers that the key is absent', async () => {
    installFetch(() => recorded(vault222Responses.absent))
    const logger = makeLogger()
    await expect(client({ logger }).getTenantDek(TENANT_ID)).resolves.toBeNull()
    expect(logger.warn).toHaveBeenCalledWith('No tenant DEK found in Vault', expect.anything())
  })

  it.each([
    ['a timeout', (call: FetchCall) => new Promise<Response>((_resolve, reject) => {
      call.init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })
    })],
    ['bad_route', () => recorded(vault222Responses.noHandlerForRoute)],
    ['403', () => recorded(vault222Responses.permissionDenied)],
  ])('is not logged after %s', async (_label, responder: Responder) => {
    jest.useFakeTimers()
    installFetch(responder)
    const logger = makeLogger()
    const result = client({ logger }).getTenantDek(TENANT_ID)
    await jest.advanceTimersByTimeAsync(1_000)
    await expect(result).resolves.toBeNull()
    expect(logger.warn).not.toHaveBeenCalledWith('No tenant DEK found in Vault', expect.anything())
    expect(logger.warn).toHaveBeenCalled()
  })
})

describe('probe() keeps its status handling (D74)', () => {
  it('does not open the breaker for a 403 readiness check', async () => {
    installFetch(() => recorded(vault222Responses.invalidToken))
    const strict = client({ strict: true })
    await expect(strict.probe()).rejects.toMatchObject({ code: 'denied' })
    expect(strict.isHealthy()).toBe(true)
  })
})
