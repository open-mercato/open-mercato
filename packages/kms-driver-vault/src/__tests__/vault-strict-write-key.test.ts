import { VaultKmsClient, VaultKmsError, type VaultKmsClientOptions } from '../index'
import { vault222Responses, type RecordedVaultResponse } from './fixtures/vault-2.2.2-responses'

type FetchCall = { url: string; method: string }

const KEY = Buffer.alloc(32, 9).toString('base64')
const TENANT_ID = 'tenant-strict'

function json(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function recorded(response: RecordedVaultResponse): Response {
  return json(response.status, response.body)
}

function installFetch(read: () => Response, write: () => Response = () => json(200, { data: { version: 1 } })): FetchCall[] {
  const calls: FetchCall[] = []
  ;(globalThis as { fetch?: typeof fetch }).fetch = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    calls.push({ url: String(url), method })
    return method === 'GET' ? read() : write()
  }) as typeof fetch
  return calls
}

function client(opts: Partial<VaultKmsClientOptions> = {}): VaultKmsClient {
  return new VaultKmsClient({ vaultAddr: 'http://vault.test', vaultToken: 'token', recoveryCooldownMs: 60_000, ...opts })
}

async function errorCode(promise: Promise<unknown>): Promise<string | null> {
  try {
    await promise
    return null
  } catch (err) {
    return err instanceof VaultKmsError ? err.code : 'not-a-vault-error'
  }
}

describe('VaultKmsClient.resolveTenantWriteDek (D72)', () => {
  const originalFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('returns an existing key, caches it and sends no request on the next call', async () => {
    const calls = installFetch(() => json(200, { data: { data: { key: KEY } } }))
    const vault = client()
    expect((await vault.resolveTenantWriteDek(TENANT_ID))?.key).toBe(KEY)
    expect(vault.getCachedTenantDek(TENANT_ID)?.key).toBe(KEY)
    expect((await vault.resolveTenantWriteDek(TENANT_ID, { createIfMissing: true }))?.key).toBe(KEY)
    expect(calls).toHaveLength(1)
  })

  it('returns null for an absent key without createIfMissing, and creates it (CAS:0) with it', async () => {
    const calls = installFetch(() => recorded(vault222Responses.absent))
    const vault = client()
    expect(await vault.resolveTenantWriteDek(TENANT_ID)).toBeNull()
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(0)
    const created = await vault.resolveTenantWriteDek(TENANT_ID, { createIfMissing: true })
    expect(created?.key).toEqual(expect.any(String))
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1)
    expect(vault.getCachedTenantDek(TENANT_ID)?.key).toBe(created?.key)
  })

  it.each([vault222Responses.casConflict, vault222Responses.permissionDenied])('adopts the winner after a create returns HTTP $status', async (response) => {
    const vault = client()
    let reads = 0
    const calls = installFetch(
      () => {
        expect(vault.isHealthy()).toBe(true)
        return reads++ === 0 ? recorded(vault222Responses.absent) : json(200, { data: { data: { key: KEY } } })
      },
      () => recorded(response),
    )
    expect((await vault.resolveTenantWriteDek(TENANT_ID, { createIfMissing: true }))?.key).toBe(KEY)
    expect(vault.isHealthy()).toBe(true)
    expect(calls.map((call) => call.method)).toEqual(['GET', 'POST', 'GET'])
  })

  it.each([
    ['denied', () => recorded(vault222Responses.permissionDenied), 'denied'],
    ['absent', () => recorded(vault222Responses.absent), 'not_provisioned'],
    ['deleted', () => recorded(vault222Responses.softDeleted), 'key_deleted'],
    ['empty', () => json(200, { data: { data: {} } }), 'invalid_response'],
    ['malformed', () => json(200, { data: { data: { key: 'too-short' } } }), 'invalid_response'],
  ])('fails closed when the read after a 403 create is %s', async (_label, read, code) => {
    let reads = 0
    const calls = installFetch(
      () => reads++ === 0 ? recorded(vault222Responses.absent) : read(),
      () => recorded(vault222Responses.permissionDenied),
    )
    const vault = client()
    await expect(vault.resolveTenantWriteDek(TENANT_ID, { createIfMissing: true })).rejects.toMatchObject({ code })
    expect(vault.getCachedTenantDek(TENANT_ID)).toBeNull()
    expect(vault.isHealthy()).toBe(false)
    await expect(vault.resolveTenantWriteDek('other-tenant')).rejects.toMatchObject({ code: 'unavailable' })
    expect(calls.map((call) => call.method)).toEqual(['GET', 'POST', 'GET'])
  })

  it.each([
    ['403', () => recorded(vault222Responses.permissionDenied), 'denied'],
    ['bad_route', () => recorded(vault222Responses.noHandlerForRoute), 'bad_route'],
    ['soft-deleted key', () => recorded(vault222Responses.softDeleted), 'key_deleted'],
    ['5xx', () => json(503, { errors: ['sealed'] }), 'unavailable'],
  ])('throws for %s, also on a non-strict instance, and creates nothing', async (_label, read, code) => {
    const calls = installFetch(read)
    expect(await errorCode(client({ strict: false }).resolveTenantWriteDek(TENANT_ID, { createIfMissing: true }))).toBe(code)
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(0)
    expect(calls).toHaveLength(1)
  })

  it('sends no request while the breaker is open and throws unavailable', async () => {
    const calls = installFetch(() => json(503, { errors: ['sealed'] }))
    const vault = client()
    expect(await errorCode(vault.resolveTenantWriteDek('tenant-a'))).toBe('unavailable')
    expect(await errorCode(vault.resolveTenantWriteDek('tenant-b', { createIfMissing: true }))).toBe('unavailable')
    expect(calls).toHaveLength(1)
  })

  it('throws misconfigured without a token, with no request', async () => {
    const calls = installFetch(() => json(200, {}))
    expect(await errorCode(client({ vaultToken: '' }).resolveTenantWriteDek(TENANT_ID))).toBe('misconfigured')
    expect(calls).toHaveLength(0)
  })

  it('throws not_provisioned when Vault refuses the create (a token without create)', async () => {
    installFetch(() => recorded(vault222Responses.absent), () => recorded(vault222Responses.permissionDenied))
    expect(await errorCode(client().resolveTenantWriteDek(TENANT_ID, { createIfMissing: true }))).toBe('not_provisioned')
  })
})

describe('VaultKmsClient remembers an absent or deleted key for one cooldown (QA F8)', () => {
  const originalFetch = globalThis.fetch
  const COOLDOWN = 60_000
  let now = 1_000_000
  beforeEach(() => {
    now = 1_000_000
    jest.spyOn(Date, 'now').mockImplementation(() => now)
  })
  afterEach(() => {
    globalThis.fetch = originalFetch
    jest.restoreAllMocks()
  })

  const reads = (calls: FetchCall[], tenantId: string) =>
    calls.filter((call) => call.method === 'GET' && call.url.endsWith(`tenant_key_${tenantId}`)).length

  it.each(['softDeleted', 'destroyed'] as const)(
    'sends one read per tenant within a cooldown for a %s key, keeps the breaker closed, and reads once after it',
    async (fixture) => {
      const calls = installFetch(() => recorded(vault222Responses[fixture]))
      const vault = client({ strict: true, recoveryCooldownMs: COOLDOWN })
      for (const tenantId of ['tenant-a', 'tenant-b']) {
        for (let lookup = 0; lookup < 5; lookup += 1) {
          expect(await errorCode(vault.getTenantDek(tenantId))).toBe('key_deleted')
          expect(await errorCode(vault.resolveTenantWriteDek(tenantId))).toBe('key_deleted')
        }
        expect(reads(calls, tenantId)).toBe(1)
      }
      expect(vault.isHealthy()).toBe(true)
      now += COOLDOWN
      expect(await errorCode(vault.getTenantDek('tenant-a'))).toBe('key_deleted')
      expect(await errorCode(vault.getTenantDek('tenant-a'))).toBe('key_deleted')
      expect(reads(calls, 'tenant-a')).toBe(2)
      expect(calls.filter((call) => call.method === 'POST')).toHaveLength(0)
    },
  )

  it('lets a create read a deleted key again (one read per write, D66) and never creates over it', async () => {
    const calls = installFetch(() => recorded(vault222Responses.softDeleted))
    const vault = client({ strict: true, recoveryCooldownMs: COOLDOWN })
    expect(await errorCode(vault.getTenantDek(TENANT_ID))).toBe('key_deleted')
    expect(await errorCode(vault.resolveTenantWriteDek(TENANT_ID, { createIfMissing: true }))).toBe('key_deleted')
    expect(reads(calls, TENANT_ID)).toBe(2)
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(0)
  })

  it('remembers absent for lookups, a create bypasses it, and the created key replaces it', async () => {
    const calls = installFetch(() => recorded(vault222Responses.absent))
    const vault = client({ strict: true, recoveryCooldownMs: COOLDOWN })
    for (let lookup = 0; lookup < 5; lookup += 1) {
      expect(await vault.getTenantDek(TENANT_ID)).toBeNull()
      expect(await vault.resolveTenantWriteDek(TENANT_ID)).toBeNull()
    }
    expect(reads(calls, TENANT_ID)).toBe(1)
    const created = await vault.resolveTenantWriteDek(TENANT_ID, { createIfMissing: true })
    expect(created?.key).toEqual(expect.any(String))
    expect(reads(calls, TENANT_ID)).toBe(2)
    expect((await vault.getTenantDek(TENANT_ID))?.key).toBe(created?.key)
    vault.invalidateDek(TENANT_ID)
    expect(await vault.getTenantDek(TENANT_ID)).toBeNull()
    expect(reads(calls, TENANT_ID)).toBe(3)
  })

  it('does not remember a failure that is not about the key (the breaker handles those)', async () => {
    const calls = installFetch(() => recorded(vault222Responses.permissionDenied))
    const vault = client({ strict: true, recoveryCooldownMs: COOLDOWN })
    expect(await errorCode(vault.getTenantDek(TENANT_ID))).toBe('denied')
    now += COOLDOWN
    expect(await errorCode(vault.getTenantDek(TENANT_ID))).toBe('denied')
    expect(reads(calls, TENANT_ID)).toBe(2)
  })
})
