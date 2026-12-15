import { VaultKmsClient, VaultKmsError, type VaultKmsClientOptions } from '../index'
import { vault222Responses } from './fixtures/vault-2.2.2-responses'

type Answer = 'key' | 'absent' | 'down' | 'denied'
type FetchCall = { url: string; method: string }

const TENANT_A = 'tenant-a'
const TENANT_B = 'tenant-b'
const KEY_A = Buffer.alloc(32, 21).toString('base64')
const KEY_B = Buffer.alloc(32, 22).toString('base64')
const KEYS: Record<string, string> = { [TENANT_A]: KEY_A, [TENANT_B]: KEY_B }

function json(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function tenantOf(url: string): string {
  return url.slice(url.indexOf('tenant_key_') + 'tenant_key_'.length)
}

function respond(answer: Answer, url: string): Response {
  if (answer === 'key') return json(200, { data: { data: { key: KEYS[tenantOf(url)] } } })
  if (answer === 'absent') return json(vault222Responses.absent.status, vault222Responses.absent.body)
  if (answer === 'denied') return json(vault222Responses.permissionDenied.status, vault222Responses.permissionDenied.body)
  return json(503, { errors: ['Vault is sealed'] })
}

/**
 * A Vault whose reads wait until the test releases them, so concurrent lookups overlap for real.
 * Writes answer at once.
 */
function installGatedVault(initial: Answer, captureResponseBeforeRelease = false) {
  const calls: FetchCall[] = []
  const waiting: Array<() => void> = []
  let answer: Answer = initial
  let gated = true
  ;(globalThis as { fetch?: typeof fetch }).fetch = (async (input: string, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    calls.push({ url, method })
    if (method !== 'GET') return json(200, { data: { version: 1 } })
    const response = captureResponseBeforeRelease ? respond(answer, url) : null
    if (gated) await new Promise<void>((resolve) => waiting.push(resolve))
    return response ?? respond(answer, url)
  }) as typeof fetch
  return {
    calls,
    reads: (tenantId?: string) => calls.filter((call) => call.method === 'GET' && (!tenantId || tenantOf(call.url) === tenantId)).length,
    writes: () => calls.filter((call) => call.method === 'POST').length,
    setAnswer(next: Answer) {
      answer = next
    },
    release() {
      for (const resolve of waiting.splice(0)) resolve()
    },
    releaseLatest() {
      waiting.pop()?.()
    },
    ungate() {
      gated = false
      this.release()
    },
  }
}

function client(opts: Partial<VaultKmsClientOptions> = {}): VaultKmsClient {
  return new VaultKmsClient({ vaultAddr: 'http://vault.test', vaultToken: 'token', recoveryCooldownMs: 60_000, ...opts })
}

function settle<T>(promise: Promise<T>): Promise<{ value: T } | { error: unknown }> {
  return promise.then((value) => ({ value }), (error: unknown) => ({ error }))
}

function errorCodeOf(outcome: { value: unknown } | { error: unknown }): string | null {
  if (!('error' in outcome)) return null
  return outcome.error instanceof VaultKmsError ? outcome.error.code : 'not-a-vault-error'
}

const flush = () => new Promise((resolve) => setImmediate(resolve))

describe('VaultKmsClient single-flight key reads (#11821)', () => {
  const originalFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it.each([
    ['lenient', false],
    ['strict', true],
  ])('sends one read for N concurrent cold lookups of one tenant (%s client)', async (_label, strict) => {
    const vault = installGatedVault('key')
    const kms = client({ strict })
    const lookups = Array.from({ length: 8 }, () => kms.getTenantDek(TENANT_A))
    await flush()
    expect(vault.reads(TENANT_A)).toBe(1)
    vault.release()
    const results = await Promise.all(lookups)
    expect(results.map((dek) => dek?.key)).toEqual(Array(8).fill(KEY_A))
    expect(vault.reads()).toBe(1)
    expect(kms.getCachedTenantDek(TENANT_A)?.key).toBe(KEY_A)
  })

  it('shares one read between getTenantDek and non-creating resolveTenantWriteDek of one tenant', async () => {
    const vault = installGatedVault('key')
    const kms = client()
    const lookups = [
      kms.getTenantDek(TENANT_A),
      kms.resolveTenantWriteDek(TENANT_A),
      kms.resolveTenantWriteDek(TENANT_A, { createIfMissing: false }),
    ]
    await flush()
    vault.release()
    expect((await Promise.all(lookups)).map((dek) => dek?.key)).toEqual([KEY_A, KEY_A, KEY_A])
    expect(vault.reads()).toBe(1)
  })

  it.each([
    ['unreachable (503)', 'down' as const, 'unavailable'],
    ['refused (403)', 'denied' as const, 'denied'],
  ])('hands a failed read to every waiter, opens the breaker once and lets the next read probe after the cooldown (%s)', async (_label, answer, code) => {
    const vault = installGatedVault(answer)
    const kms = client({ strict: true, recoveryCooldownMs: 30 })
    const lookups = [
      ...Array.from({ length: 4 }, () => settle(kms.getTenantDek(TENANT_A))),
      ...Array.from({ length: 4 }, () => settle(kms.resolveTenantWriteDek(TENANT_A))),
    ]
    await flush()
    vault.release()
    const outcomes = await Promise.all(lookups)
    expect(outcomes.map(errorCodeOf)).toEqual(Array(8).fill(code))
    expect(vault.reads()).toBe(1)
    expect(kms.isHealthy()).toBe(false)

    expect(errorCodeOf(await settle(kms.getTenantDek(TENANT_A)))).toBe('unavailable')
    expect(errorCodeOf(await settle(kms.resolveTenantWriteDek(TENANT_B)))).toBe('unavailable')
    expect(vault.reads()).toBe(1)

    await new Promise((resolve) => setTimeout(resolve, 50))
    vault.setAnswer('key')
    vault.ungate()
    expect((await kms.getTenantDek(TENANT_A))?.key).toBe(KEY_A)
    expect(vault.reads()).toBe(2)
  })

  it('answers null to every lenient waiter when the shared read fails', async () => {
    const vault = installGatedVault('down')
    const kms = client()
    const lookups = Array.from({ length: 5 }, () => kms.getTenantDek(TENANT_A))
    await flush()
    vault.release()
    expect(await Promise.all(lookups)).toEqual(Array(5).fill(null))
    expect(vault.reads()).toBe(1)
  })

  it('never lets a creating lookup join a read in flight: it reads, then creates, on its own', async () => {
    const vault = installGatedVault('absent')
    const kms = client()
    const read = kms.getTenantDek(TENANT_A)
    await flush()
    const create = kms.resolveTenantWriteDek(TENANT_A, { createIfMissing: true })
    const legacyCreate = kms.createTenantDek(TENANT_A)
    await flush()
    expect(vault.reads(TENANT_A)).toBe(3)
    vault.ungate()
    const [readKey, created, legacyCreated] = await Promise.all([read, create, legacyCreate])
    expect(readKey).toBeNull()
    expect(created?.key).toEqual(expect.any(String))
    expect(legacyCreated?.key).toEqual(expect.any(String))
    expect(vault.writes()).toBe(2)
  })

  it('does not coalesce lookups of different tenants', async () => {
    const vault = installGatedVault('key')
    const kms = client()
    const lookups = [kms.getTenantDek(TENANT_A), kms.getTenantDek(TENANT_B), kms.getTenantDek(TENANT_A)]
    await flush()
    expect(vault.reads(TENANT_A)).toBe(1)
    expect(vault.reads(TENANT_B)).toBe(1)
    vault.release()
    expect((await Promise.all(lookups)).map((dek) => dek?.key)).toEqual([KEY_A, KEY_B, KEY_A])
  })

  it('starts a new read after invalidateDek instead of joining the one in flight', async () => {
    const vault = installGatedVault('key', true)
    const kms = client()
    const before = kms.getTenantDek(TENANT_A)
    await flush()
    kms.invalidateDek(TENANT_A)
    KEYS[TENANT_A] = KEY_B
    try {
      const after = kms.resolveTenantWriteDek(TENANT_A)
      await flush()
      expect(vault.reads(TENANT_A)).toBe(2)
      vault.releaseLatest()
      expect((await after)?.key).toBe(KEY_B)
      vault.release()
      expect((await before)?.key).toBe(KEY_A)
      expect(kms.getCachedTenantDek(TENANT_A)?.key).toBe(KEY_B)
    } finally {
      vault.release()
      KEYS[TENANT_A] = KEY_A
    }
  })

  it.each(['legacy', 'strict'])('drops an invalidated %s provisioning lookup before it can create a key', async (mode) => {
    const vault = installGatedVault('absent')
    const kms = client()
    const pending = settle(mode === 'legacy'
      ? kms.createTenantDek(TENANT_A)
      : kms.resolveTenantWriteDek(TENANT_A, { createIfMissing: true }))
    await flush()
    kms.invalidateDek(TENANT_A)
    vault.ungate()

    const result = await pending
    if (mode === 'legacy') expect(result).toEqual({ value: null })
    else expect(errorCodeOf(result)).toBe('unavailable')
    expect(vault.writes()).toBe(0)
    expect(kms.getCachedTenantDek(TENANT_A)).toBeNull()

    vault.setAnswer('key')
    expect((await kms.resolveTenantWriteDek(TENANT_A))?.key).toBe(KEY_A)
  })

  it('clears the entry when the read settles, so a later lookup after the key expires reads again', async () => {
    const vault = installGatedVault('key')
    vault.ungate()
    const kms = client({ ttlMs: 10 })
    expect((await kms.getTenantDek(TENANT_A))?.key).toBe(KEY_A)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect((await kms.getTenantDek(TENANT_A))?.key).toBe(KEY_A)
    expect(vault.reads()).toBe(2)
  })

  it('does not remember absent from a read that settles after a concurrent create stored the key', async () => {
    const vault = installGatedVault('absent')
    const kms = client({ ttlMs: 20 })
    const staleRead = kms.getTenantDek(TENANT_A)
    await flush()
    const created = kms.resolveTenantWriteDek(TENANT_A, { createIfMissing: true })
    await flush()
    vault.releaseLatest()
    const createdKey = (await created)?.key
    expect(createdKey).toEqual(expect.any(String))
    vault.release()
    expect(await staleRead).toBeNull()

    await new Promise((resolve) => setTimeout(resolve, 30))
    KEYS[TENANT_A] = String(createdKey)
    try {
      vault.setAnswer('key')
      vault.ungate()
      expect((await kms.resolveTenantWriteDek(TENANT_A))?.key).toBe(createdKey)
      expect(vault.reads(TENANT_A)).toBe(3)
    } finally {
      KEYS[TENANT_A] = KEY_A
    }
  })

  it('drops reads in flight on close', async () => {
    const vault = installGatedVault('key')
    const kms = client()
    const pending = kms.getTenantDek(TENANT_A)
    await flush()
    kms.close()
    vault.release()
    expect((await pending)?.key).toBe(KEY_A)
    expect(kms.getCachedTenantDek(TENANT_A)).toBeNull()
    expect(errorCodeOf(await settle(kms.resolveTenantWriteDek(TENANT_A)))).toBe('closed')
  })
})
