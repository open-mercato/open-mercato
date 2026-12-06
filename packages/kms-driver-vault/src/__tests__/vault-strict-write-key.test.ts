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

  it('adopts the winner of a concurrent create', async () => {
    let reads = 0
    installFetch(
      () => (reads++ === 0 ? recorded(vault222Responses.absent) : json(200, { data: { data: { key: KEY } } })),
      () => recorded(vault222Responses.casConflict),
    )
    expect((await client().resolveTenantWriteDek(TENANT_ID, { createIfMissing: true }))?.key).toBe(KEY)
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
