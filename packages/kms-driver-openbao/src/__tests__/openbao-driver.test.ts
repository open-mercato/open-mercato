import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import {
  OPENBAO_ENVELOPE_FORMAT,
  OPENBAO_KMS_DRIVER_ID,
  OpenBaoKmsClient,
  OpenBaoKmsError,
  buildOpenBaoScopeContext,
  kmsDriver,
  openBaoKmsDriverSettingsSchema,
} from '../index'

type KvRecord = {
  version: number
  data: Record<string, unknown> | null
  deletion_time: string
  destroyed: boolean
}

function createFakeOpenBaoServer(options: { token: string; transitKeyName: string }) {
  const transitKek = crypto.randomBytes(32)
  const kv = new Map<string, KvRecord>()
  const state = {
    failNextKvPostAfterWrite: false,
    kvVersion1Mount: false,
    redirectTo: null as string | null,
    denyAll: false,
    transitDown: false,
    kvRequests: 0,
    transitRequests: 0,
  }

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    const rawBody = Buffer.concat(chunks).toString('utf8')
    const body = rawBody ? JSON.parse(rawBody) as Record<string, unknown> : {}

    const send = (status: number, payload: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(payload))
    }

    if (req.headers['x-vault-token'] !== options.token) {
      return send(401, { errors: ['permission denied'] })
    }
    if (state.denyAll) {
      return send(403, { errors: ['permission denied'] })
    }
    if (state.redirectTo) {
      res.writeHead(307, { Location: `${state.redirectTo}${req.url ?? '/'}` })
      res.end()
      return
    }

    const url = req.url || '/'
    const encryptPrefix = `/v1/transit/encrypt/${encodeURIComponent(options.transitKeyName)}`
    const decryptPrefix = `/v1/transit/decrypt/${encodeURIComponent(options.transitKeyName)}`
    const kvPrefix = '/v1/secret/data/'

    if (req.method === 'POST' && url === encryptPrefix) {
      state.transitRequests += 1
      if (state.transitDown) return send(503, { errors: ['transit sealed'] })
      const plaintext = Buffer.from(String(body.plaintext ?? ''), 'base64')
      const aad = Buffer.from(String(body.associated_data ?? ''), 'base64')
      const iv = crypto.randomBytes(12)
      const cipher = crypto.createCipheriv('aes-256-gcm', transitKek, iv)
      cipher.setAAD(aad)
      const enc = Buffer.concat([cipher.update(plaintext), cipher.final()])
      const tag = cipher.getAuthTag()
      const packed = Buffer.concat([iv, tag, enc]).toString('base64')
      return send(200, { data: { ciphertext: `vault:v1:${packed}`, key_version: 1 } })
    }

    if (req.method === 'POST' && url === decryptPrefix) {
      state.transitRequests += 1
      if (state.transitDown) return send(503, { errors: ['transit sealed'] })
      const ct = String(body.ciphertext ?? '')
      if (!ct.startsWith('vault:v1:')) return send(400, { errors: ['invalid ciphertext'] })
      const packed = Buffer.from(ct.slice('vault:v1:'.length), 'base64')
      const iv = packed.subarray(0, 12)
      const tag = packed.subarray(12, 28)
      const enc = packed.subarray(28)
      const aad = Buffer.from(String(body.associated_data ?? ''), 'base64')
      try {
        const decipher = crypto.createDecipheriv('aes-256-gcm', transitKek, iv)
        decipher.setAAD(aad)
        decipher.setAuthTag(tag)
        const dec = Buffer.concat([decipher.update(enc), decipher.final()])
        return send(200, { data: { plaintext: dec.toString('base64') } })
      } catch {
        return send(400, { errors: ['decryption failed: message authentication failed'] })
      }
    }

    if (url.startsWith(kvPrefix)) {
      state.kvRequests += 1
      const slot = url.slice(kvPrefix.length)
      if (req.method === 'GET') {
        const record = kv.get(slot)
        if (!record) return send(404, { errors: [] })
        if (state.kvVersion1Mount) return send(200, { data: record.data })
        if (record.destroyed || record.deletion_time) {
          return send(404, {
            data: {
              data: null,
              metadata: {
                version: record.version,
                deletion_time: record.deletion_time,
                destroyed: record.destroyed,
              },
            },
          })
        }
        return send(200, {
          data: {
            data: record.data,
            metadata: { version: record.version, deletion_time: '', destroyed: false },
          },
        })
      }

      if (req.method === 'POST' && state.kvVersion1Mount) {
        kv.set(slot, { version: 0, data: body, deletion_time: '', destroyed: false })
        res.writeHead(204)
        res.end()
        return
      }
      if (req.method === 'POST') {
        const cas = (body.options as { cas?: number } | undefined)?.cas
        const existing = kv.get(slot)
        const currentVersion = existing?.version ?? 0
        if (cas !== undefined && cas !== currentVersion) {
          return send(400, { errors: ['check-and-set parameter did not match the current version'] })
        }
        const nextVersion = currentVersion + 1
        kv.set(slot, {
          version: nextVersion,
          data: (body.data as Record<string, unknown>) ?? null,
          deletion_time: '',
          destroyed: false,
        })
        if (state.failNextKvPostAfterWrite) {
          state.failNextKvPostAfterWrite = false
          return send(500, { errors: ['simulated transient post-commit failure'] })
        }
        return send(200, { data: { version: nextVersion } })
      }
    }

    return send(404, { errors: ['not found'] })
  })

  return { server, kv, state }
}

describe('openBaoKmsDriverSettingsSchema', () => {
  it('validates HTTPS settings and rejects insecure non-loopback HTTP by default', () => {
    const valid = openBaoKmsDriverSettingsSchema.safeParse({
      openBaoAddr: 'https://openbao.internal:8200/',
      openBaoToken: 's.secret-token',
      deploymentNamespace: 'prod-eu',
      transitKeyName: 'mercato-kek',
    })
    expect(valid.success).toBe(true)
    if (valid.success) {
      expect(valid.data.openBaoAddr).toBe('https://openbao.internal:8200')
      expect(valid.data.transitMount).toBe('transit')
      expect(valid.data.kvMount).toBe('secret')
    }

    const insecure = openBaoKmsDriverSettingsSchema.safeParse({
      openBaoAddr: 'http://openbao.internal:8200',
      openBaoToken: 's.secret-token',
      deploymentNamespace: 'prod-eu',
      transitKeyName: 'mercato-kek',
    })
    expect(insecure.success).toBe(false)
    if (!insecure.success) {
      expect(insecure.error.issues).toContainEqual({ path: ['openBaoAddr'], code: 'https_required' })
    }

    const loopback = openBaoKmsDriverSettingsSchema.safeParse({
      openBaoAddr: 'http://127.0.0.1:8200',
      openBaoToken: 's.dev-token',
      deploymentNamespace: 'local-qa',
      transitKeyName: 'mercato-kek',
    })
    expect(loopback.success).toBe(true)
  })

  it('rejects missing auth, mutually exclusive token sources, and unknown keys without leaking secrets', () => {
    const both = openBaoKmsDriverSettingsSchema.safeParse({
      openBaoAddr: 'https://openbao.internal:8200',
      openBaoToken: 's.secret',
      openBaoTokenFile: '/var/run/secrets/token',
      deploymentNamespace: 'prod',
      transitKeyName: 'kek',
      extra: 'nope',
    })
    expect(both.success).toBe(false)
    if (!both.success) {
      expect(both.error.issues).toEqual(
        expect.arrayContaining([
          { path: ['openBaoTokenFile'], code: 'mutually_exclusive' },
          { path: ['extra'], code: 'unrecognized_key' },
        ]),
      )
      expect(JSON.stringify(both.error.issues)).not.toContain('s.secret')
    }
  })
})

describe('OpenBaoKmsClient and kmsDriver', () => {
  let addr: string
  let server: http.Server
  let kv: Map<string, KvRecord>
  let state: ReturnType<typeof createFakeOpenBaoServer>['state']

  beforeEach(async () => {
    const fake = createFakeOpenBaoServer({ token: 'bao-runtime-token', transitKeyName: 'mercato-kek' })
    server = fake.server
    kv = fake.kv
    state = fake.state
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address() as { port: number }
    addr = `http://127.0.0.1:${address.port}`
  })

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  function makeClient(overrides: Partial<ConstructorParameters<typeof OpenBaoKmsClient>[0]> = {}) {
    return new OpenBaoKmsClient({
      openBaoAddr: addr,
      openBaoToken: 'bao-runtime-token',
      deploymentNamespace: 'prod-eu',
      transitKeyName: 'mercato-kek',
      maxRetries: 0,
      ...overrides,
    })
  }

  it('provisions wrapped DEKs with only Transit ciphertext in KV and reads across restart', async () => {
    const parsed = openBaoKmsDriverSettingsSchema.safeParse({
      openBaoAddr: addr,
      openBaoToken: 'bao-runtime-token',
      deploymentNamespace: 'prod-eu',
      transitKeyName: 'mercato-kek',
    })
    expect(parsed.success).toBe(true)
    if (!parsed.success) return

    const instance = kmsDriver.create(parsed.data, {
      signal: new AbortController().signal,
      deadlineMs: 3_000,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      debug: false,
    })
    expect(kmsDriver.id).toBe(OPENBAO_KMS_DRIVER_ID)
    expect(kmsDriver.edition).toBe('oss')

    // Non-allocating probe leaves KV empty
    await expect(instance.probe({ signal: new AbortController().signal, deadlineMs: 3_000 })).resolves.toBeUndefined()
    expect(kv.size).toBe(0)

    const tenantScope = '11111111-2222-3333-4444-555555555555'
    const systemScope = 'system:auth:user'
    expect(await instance.service.getTenantDek(tenantScope)).toBeNull()
    await expect(instance.service.createTenantDek(tenantScope)).rejects.toMatchObject({ code: 'scope_not_provisioned' })
    expect(kv.size).toBe(0)

    const createdTenant = await instance.service.provisionNewScopeDek(tenantScope)
    const createdSystem = await instance.service.provisionNewScopeDek(systemScope)
    expect(createdTenant).not.toBeNull()
    expect(createdSystem).not.toBeNull()
    expect(createdTenant!.key).not.toBe(createdSystem!.key)

    // Verify KV holds ONLY Transit ciphertext, never plaintext DEK bytes
    for (const record of kv.values()) {
      expect(record.data?.format).toBe(OPENBAO_ENVELOPE_FORMAT)
      expect(String(record.data?.ciphertext)).toMatch(/^vault:v1:/)
      expect(JSON.stringify(record.data)).not.toContain(createdTenant!.key)
      expect(JSON.stringify(record.data)).not.toContain(createdSystem!.key)
    }

    // Fresh client (simulating process restart) unwraps exact same DEKs
    const restarted = makeClient()
    expect((await restarted.getTenantDek(tenantScope))?.key).toBe(createdTenant!.key)
    expect((await restarted.getTenantDek(systemScope))?.key).toBe(createdSystem!.key)

    instance.close()
    await expect(instance.service.getTenantDek(tenantScope)).rejects.toMatchObject({ code: 'closed' })
  })

  it('refuses a KV version 1 mount instead of silently losing check-and-set protection', async () => {
    state.kvVersion1Mount = true
    const client = makeClient()
    await expect(client.provisionNewScopeDek('tenant-kv1')).rejects.toMatchObject({ code: 'invalid_config' })
    expect(kv.size).toBe(1)
    await expect(makeClient().getTenantDek('tenant-kv1')).rejects.toMatchObject({ code: 'invalid_config' })
  })

  it('never follows redirects that could forward the token or a DEK to another origin', async () => {
    const forwardedTokens: Array<string | undefined> = []
    const capture = http.createServer((req, res) => {
      forwardedTokens.push(req.headers['x-vault-token'] as string | undefined)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: { ciphertext: 'vault:v1:captured' } }))
    })
    await new Promise<void>((resolve) => capture.listen(0, '127.0.0.1', resolve))
    try {
      state.redirectTo = `http://127.0.0.1:${(capture.address() as { port: number }).port}`
      await expect(makeClient().provisionNewScopeDek('tenant-redirect')).rejects.toMatchObject({ code: 'unavailable' })
      expect(forwardedTokens).toEqual([])
      expect(kv.size).toBe(0)
    } finally {
      await new Promise<void>((resolve) => capture.close(() => resolve()))
    }
  })

  it('converges two concurrent processes via KV v2 create-only CAS', async () => {
    const clientA = makeClient()
    const clientB = makeClient()
    const [dekA, dekB] = await Promise.all([
      clientA.provisionNewScopeDek('tenant-race'),
      clientB.provisionNewScopeDek('tenant-race'),
    ])
    expect(dekA).not.toBeNull()
    expect(dekB).not.toBeNull()
    expect(dekA!.key).toBe(dekB!.key)
    expect(kv.size).toBe(1)
  })

  it('reconciles uncertain writes after post-commit 500 without losing the winning DEK', async () => {
    state.failNextKvPostAfterWrite = true
    const client = makeClient()
    const dek = await client.provisionNewScopeDek('tenant-uncertain')
    expect(dek).not.toBeNull()
    const fresh = makeClient()
    expect((await fresh.getTenantDek('tenant-uncertain'))?.key).toBe(dek!.key)
  })

  it('rejects swapped envelopes, wrong namespaces, and deleted slots without provisioning replacements', async () => {
    const client = makeClient()
    const dekA = await client.provisionNewScopeDek('tenant-a')
    expect(dekA).not.toBeNull()

    // Copy tenant-a slot into tenant-b slot (metadata mismatch)
    const slotAKey = 'open-mercato/deks/prod-eu/tenant-a'
    const slotBKey = 'open-mercato/deks/prod-eu/tenant-b'
    const recordA = kv.get(slotAKey)!
    kv.set(slotBKey, { ...recordA, data: { ...recordA.data } })
    await expect(client.getTenantDek('tenant-b')).rejects.toMatchObject({ code: 'scope_mismatch' })

    // Even if an attacker rewrites metadata to claim tenant-b, Transit AAD verification rejects decrypt!
    const forgedContext = buildOpenBaoScopeContext({
      deploymentNamespace: 'prod-eu',
      transitMount: 'transit',
      transitKeyName: 'mercato-kek',
      logicalKeyId: 'tenant-b',
    })
    kv.set(slotBKey, {
      version: 1,
      deletion_time: '',
      destroyed: false,
      data: {
        ...recordA.data,
        logicalKeyId: 'tenant-b',
        contextDigest: forgedContext.digestHex,
      },
    })
    await expect(client.getTenantDek('tenant-b')).rejects.toMatchObject({ code: 'transit_error' })

    // Wrong namespace cannot see tenant-a
    const wrongNsClient = makeClient({ deploymentNamespace: 'staging-eu' })
    expect(await wrongNsClient.getTenantDek('tenant-a')).toBeNull()

    // Soft-deleted slot fails closed on both get and create
    kv.set(slotAKey, { version: 1, data: null, deletion_time: '2026-12-08T00:00:00Z', destroyed: false })
    client.invalidateDek('tenant-a')
    await expect(client.getTenantDek('tenant-a')).rejects.toMatchObject({ code: 'slot_deleted' })
    await expect(client.createTenantDek('tenant-a')).rejects.toMatchObject({ code: 'slot_deleted' })
  })

  it('supports token-file authentication and surfaces 403/503 failures cleanly', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-openbao-token-'))
    const tokenFile = path.join(tmpDir, 'token')
    fs.writeFileSync(tokenFile, 'bao-runtime-token\n', { mode: 0o600 })
    try {
      const client = new OpenBaoKmsClient({
        openBaoAddr: addr,
        openBaoTokenFile: tokenFile,
        deploymentNamespace: 'prod-eu',
        transitKeyName: 'mercato-kek',
        maxRetries: 0,
      })
      const dek = await client.provisionNewScopeDek('tenant-token-file')
      expect(dek).not.toBeNull()

      state.denyAll = true
      client.invalidateDek('tenant-token-file')
      await expect(client.getTenantDek('tenant-token-file')).rejects.toBeInstanceOf(OpenBaoKmsError)
      await expect(client.probe({ signal: new AbortController().signal, deadlineMs: 2_000 })).rejects.toMatchObject({
        code: 'forbidden',
      })
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('probe verifies Transit AEAD round-trip and rejects a Transit server that ignores associated_data', async () => {
    const client = makeClient()
    await expect(client.probe({ signal: new AbortController().signal, deadlineMs: 2_000 })).resolves.toBeUndefined()
    expect(kv.size).toBe(0)

    // Stub a broken Transit server that returns the plaintext even on mismatched associated_data
    const brokenFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
      if (url.includes('/transit/encrypt/')) {
        return new Response(JSON.stringify({ data: { ciphertext: `vault:v1:${String(body.plaintext)}` } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url.includes('/transit/decrypt/')) {
        const raw = String(body.ciphertext).replace(/^vault:v1:/, '')
        return new Response(JSON.stringify({ data: { plaintext: raw } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ errors: [] }), { status: 404 })
    }

    const brokenClient = new OpenBaoKmsClient({
      openBaoAddr: addr,
      openBaoToken: 'bao-runtime-token',
      deploymentNamespace: 'prod-eu',
      transitKeyName: 'mercato-kek',
      fetchImpl: brokenFetch,
      maxRetries: 0,
    })
    await expect(brokenClient.probe({ signal: new AbortController().signal, deadlineMs: 2_000 })).rejects.toMatchObject({
      code: 'transit_error',
    })
  })
})
