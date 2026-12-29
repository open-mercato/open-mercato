import packageMetadata from '../../package.json'
import { kmsDriver, vaultKmsDriverSettingsSchema, VaultKmsClient, VaultKmsError, VAULT_KMS_DRIVER_ID } from '../index'

type FetchCall = { url: string; init?: RequestInit }
type Responder = (call: FetchCall) => Response | Promise<Response>

const KEY = Buffer.alloc(32, 7).toString('base64')
const VAULT_ADDR = 'http://vault.test'
const VAULT_TOKEN = 'test-token'

function json(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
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

const keyBody = { data: { data: { key: KEY } } }
const host = {
  signal: new AbortController().signal,
  deadlineMs: 1_000,
  logger: { info: jest.fn(), warn: jest.fn() },
  debug: false,
}

function strictClient(): VaultKmsClient {
  return new VaultKmsClient({ vaultAddr: VAULT_ADDR, vaultToken: VAULT_TOKEN, strict: true })
}

describe('package metadata', () => {
  it('accepts a file-only configuration and gives a configured file precedence', () => {
    const vaultTokenFile = '/run/secrets/vault-token'
    for (const vaultToken of [undefined, VAULT_TOKEN]) {
      expect(vaultKmsDriverSettingsSchema.safeParse({ vaultAddr: VAULT_ADDR, vaultToken, vaultTokenFile }))
        .toMatchObject({ success: true, data: { vaultToken: '', vaultTokenFile } })
    }
    expect(vaultKmsDriverSettingsSchema.safeParse({ vaultAddr: VAULT_ADDR, vaultToken: VAULT_TOKEN, vaultTokenFile: 42 }))
      .toMatchObject({ success: false, error: { issues: [{ path: ['vaultTokenFile'], code: 'invalid_type' }] } })
  })

  it('declares the static driver identity that registrations read before loading code', () => {
    expect(packageMetadata.name).toBe('@open-mercato/kms-driver-vault')
    expect(packageMetadata.openMercato.kmsDriver).toEqual({ contractVersion: 1, id: VAULT_KMS_DRIVER_ID, edition: 'oss' })
    expect(kmsDriver).toMatchObject({ contractVersion: 1, id: 'open-mercato/vault', edition: 'oss' })
  })
})

describe('vaultKmsDriverSettingsSchema', () => {
  it('applies the legacy defaults and accepts numeric environment strings', () => {
    const parsed = vaultKmsDriverSettingsSchema.safeParse({
      vaultAddr: ` "${VAULT_ADDR}" `,
      vaultToken: VAULT_TOKEN,
      mountPath: undefined,
      requestTimeoutMs: '2500',
      recoveryCooldownMs: undefined,
    })
    expect(parsed).toEqual({
      success: true,
      data: { vaultAddr: VAULT_ADDR, vaultToken: VAULT_TOKEN, mountPath: 'secret/data', requestTimeoutMs: 2500, recoveryCooldownMs: 30_000 },
    })
  })

  it.each([999, 900_001, 1_000.5, '1000ms', null])('rejects invalid DEK cache lifetime %p', (dekCacheTtlMs) => {
    expect(vaultKmsDriverSettingsSchema.safeParse({ vaultAddr: VAULT_ADDR, vaultToken: VAULT_TOKEN, dekCacheTtlMs }))
      .toEqual({ success: false, error: { issues: [{ path: ['dekCacheTtlMs'], code: 'invalid_duration' }] } })
  })

  it.each([['1000', 1_000], [900_000, 900_000]])('accepts DEK cache lifetime %p', (dekCacheTtlMs, expected) => {
    expect(vaultKmsDriverSettingsSchema.safeParse({ vaultAddr: VAULT_ADDR, vaultToken: VAULT_TOKEN, dekCacheTtlMs }))
      .toMatchObject({ success: true, data: { dekCacheTtlMs: expected } })
  })

  it('reports missing credentials, bad durations and unknown keys without echoing values', () => {
    const parsed = vaultKmsDriverSettingsSchema.safeParse({ vaultAddr: 'not a url', requestTimeoutMs: '-5', extra: 'secret-value' })
    expect(parsed.success).toBe(false)
    if (parsed.success) return
    expect(parsed.error.issues).toEqual(expect.arrayContaining([
      { path: ['extra'], code: 'unrecognized_key' },
      { path: ['vaultAddr'], code: 'invalid_url' },
      { path: ['vaultToken'], code: 'required' },
      { path: ['requestTimeoutMs'], code: 'invalid_duration' },
    ]))
    expect(JSON.stringify(parsed.error)).not.toContain('secret-value')
  })

  it('rejects vaultAddr values containing trailing whitespace/garbage or unsupported schemes and strips trailing slashes', () => {
    expect(vaultKmsDriverSettingsSchema.safeParse({
      vaultAddr: `${VAULT_ADDR} evil-space`,
      vaultToken: VAULT_TOKEN,
    })).toEqual({ success: false, error: { issues: [{ path: ['vaultAddr'], code: 'invalid_url' }] } })

    expect(vaultKmsDriverSettingsSchema.safeParse({
      vaultAddr: 'ftp://vault.test',
      vaultToken: VAULT_TOKEN,
    })).toEqual({ success: false, error: { issues: [{ path: ['vaultAddr'], code: 'invalid_url' }] } })

    const parsed = vaultKmsDriverSettingsSchema.safeParse({
      vaultAddr: `${VAULT_ADDR}///`,
      vaultToken: VAULT_TOKEN,
    })
    expect(parsed).toMatchObject({ success: true, data: { vaultAddr: VAULT_ADDR } })
  })
})

describe('slash normalization (linear-time, ReDoS-safe)', () => {
  it('normalizes trailing/leading slashes on vaultAddr and mountPath in linear time', async () => {
    const calls = installFetch(() => json(200, keyBody))
    const longSlashes = '/'.repeat(50_000)
    const client = new VaultKmsClient({
      vaultAddr: `${VAULT_ADDR}${longSlashes}`,
      vaultToken: VAULT_TOKEN,
      mountPath: `${longSlashes}custom/data${longSlashes}`,
      strict: true,
    })
    await expect(client.getTenantDek('tenant-1')).resolves.toMatchObject({ key: KEY })
    expect(calls[0].url).toBe(`${VAULT_ADDR}/v1/custom/data/tenant_key_tenant-1`)
  })
})

describe('strict client (explicit selection)', () => {
  it('keeps the read deadline active while consuming a successful response body', async () => {
    jest.useFakeTimers()
    try {
      installFetch(({ init }) => {
        const stream = new ReadableStream({
          start(controller) {
            init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), { once: true })
          },
        })
        return new Response(stream)
      })
      const client = strictClient()
      const result = expect(client.getTenantDek('tenant-1')).rejects.toMatchObject({
        code: 'unavailable',
        cause: { name: 'FetchTimeoutError' },
      })
      await jest.advanceTimersByTimeAsync(1_000)
      await result
      expect(client.isHealthy()).toBe(false)
      expect(client.getCachedTenantDek('tenant-1')).toBeNull()
    } finally {
      jest.useRealTimers()
    }
  })

  it('returns null only for a proven absent slot', async () => {
    installFetch(() => json(404, { errors: [] }))
    await expect(strictClient().getTenantDek('tenant-1')).resolves.toBeNull()
  })

  it.each([
    ['forbidden', () => json(403), 'denied'],
    ['server error', () => json(503), 'unavailable'],
    ['transport failure', () => { throw new Error('ECONNREFUSED') }, 'unavailable'],
    ['empty slot', () => json(200, { data: { data: {} } }), 'invalid_response'],
  ])('throws on %s instead of returning null', async (_label, responder, code) => {
    installFetch(responder as Responder)
    await expect(strictClient().getTenantDek('tenant-1')).rejects.toMatchObject({ name: 'VaultKmsError', code })
  })

  it('never provisions after a failed read', async () => {
    const calls = installFetch(() => json(503))
    await expect(strictClient().createTenantDek('tenant-1')).rejects.toBeInstanceOf(VaultKmsError)
    expect(calls.filter((call) => call.init?.method === 'POST')).toHaveLength(0)
  })

  it.each([400, 403])('creates with CAS 0 and adopts the stored winner after HTTP %s', async (status) => {
    const vault = new VaultKmsClient({ vaultAddr: VAULT_ADDR, vaultToken: VAULT_TOKEN })
    let reads = 0
    const calls = installFetch((call) => {
      if (call.init?.method === 'POST') return json(status)
      reads += 1
      return reads === 1 ? json(404, { errors: [] }) : json(200, keyBody)
    })
    const dek = await vault.createTenantDek('tenant-1')
    expect(dek).toMatchObject({ tenantId: 'tenant-1', key: KEY })
    expect(vault.getCachedTenantDek('tenant-1')).toBe(dek)
    expect(vault.isHealthy()).toBe(true)
    expect(calls.map((call) => call.init?.method)).toEqual(['GET', 'POST', 'GET'])
    expect(calls.map((call) => call.url)).toEqual(Array(3).fill(`${VAULT_ADDR}/v1/secret/data/tenant_key_tenant-1`))
    expect(calls.map((call) => new Headers(call.init?.headers).get('X-Vault-Token'))).toEqual(Array(3).fill(VAULT_TOKEN))
    const write = calls[1]
    expect(JSON.parse(String(write?.init?.body))).toMatchObject({ options: { cas: 0 } })
  })

  it.each([false, true])('discards an invalid winner after a refused create (strict: %s)', async (strict) => {
    const vault = new VaultKmsClient({ vaultAddr: VAULT_ADDR, vaultToken: VAULT_TOKEN, strict })
    let reads = 0
    const calls = installFetch((call) => {
      if (call.init?.method === 'POST') return json(403)
      return reads++ === 0 ? json(404, { errors: [] }) : json(200, { data: { data: { key: 'too-short' } } })
    })
    const create = vault.createTenantDek('tenant-1')
    if (strict) await expect(create).rejects.toMatchObject({ code: 'not_provisioned' })
    else await expect(create).resolves.toBeNull()
    expect(vault.getCachedTenantDek('tenant-1')).toBeNull()
    expect(vault.isHealthy()).toBe(false)
    expect(calls.map((call) => call.init?.method)).toEqual(['GET', 'POST', 'GET'])
  })

  it('reconciles an uncertain write by re-reading and throws when the slot stays empty', async () => {
    installFetch((call) => (call.init?.method === 'POST' ? json(500) : json(404, { errors: [] })))
    await expect(strictClient().createTenantDek('tenant-1')).rejects.toMatchObject({ code: 'not_provisioned' })
  })

  it('probes the token without touching tenant key slots', async () => {
    const calls = installFetch(() => json(200, { data: {} }))
    await strictClient().probe()
    expect(calls.map((call) => call.url)).toEqual([`${VAULT_ADDR}/v1/auth/token/lookup-self`])
    installFetch(() => json(403))
    await expect(strictClient().probe()).rejects.toMatchObject({ code: 'denied' })
  })

  it('refuses work after close', async () => {
    installFetch(() => json(200, keyBody))
    const client = strictClient()
    client.close()
    expect(client.isHealthy()).toBe(false)
    await expect(client.getTenantDek('tenant-1')).rejects.toMatchObject({ code: 'closed' })
  })
})

describe('legacy client (implicit selection)', () => {
  it('keeps the null-on-failure contract', async () => {
    installFetch(() => json(503))
    const client = new VaultKmsClient({ vaultAddr: VAULT_ADDR, vaultToken: VAULT_TOKEN })
    await expect(client.getTenantDek('tenant-1')).resolves.toBeNull()
    expect(client.isHealthy()).toBe(false)
    await expect(client.createTenantDek('tenant-1')).resolves.toBeNull()
  })

  it('reports a missing address or token as terminally unhealthy without any request', async () => {
    const calls = installFetch(() => json(200, keyBody))
    const client = new VaultKmsClient({ vaultAddr: '', vaultToken: '' })
    expect(client.isHealthy()).toBe(false)
    await expect(client.getTenantDek('tenant-1')).resolves.toBeNull()
    expect(calls).toHaveLength(0)
  })
})

describe('kmsDriver.create', () => {
  it('returns a strict service with a probe and an idempotent close', async () => {
    installFetch((call) => (call.url.endsWith('lookup-self') ? json(200) : json(503)))
    const parsed = vaultKmsDriverSettingsSchema.safeParse({ vaultAddr: VAULT_ADDR, vaultToken: VAULT_TOKEN })
    if (!parsed.success) throw new Error('settings should parse')
    const instance = kmsDriver.create(parsed.data, host)
    await instance.probe({ signal: host.signal })
    await expect(instance.service.getTenantDek('tenant-1')).rejects.toBeInstanceOf(VaultKmsError)
    instance.close()
    instance.close()
    expect(instance.service.isHealthy()).toBe(false)
  })
})
