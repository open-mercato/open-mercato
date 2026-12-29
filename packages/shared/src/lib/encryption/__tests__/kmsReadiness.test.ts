import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import {
  createDerivedKeyReader,
  createStrictVaultKeyReader,
  isDekKey,
  isStrictVaultKeyError,
  resolveDerivedKeySecret,
  resolveKmsDriverSettings,
} from '../kmsReadiness'
import { createDerivedKeyKmsService } from '../kms'
import { defineKmsDriver, defineKmsDriverRegistration, resetKmsDriverStateForTests, setKmsDriverRegistrations } from '../kms-driver'
import { isKmsReadinessCheckCliInvocation } from '../../bootstrap/dynamicLoader'
import { generateDek } from '../aes'

function startFakeVault(handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void) {
  const requests: Array<{ method: string; url: string }> = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      requests.push({ method: req.method ?? 'GET', url: req.url ?? '' })
      handler(req, res, body)
    })
  })
  return new Promise<{ url: string; requests: Array<{ method: string; url: string }>; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number }
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        requests,
        close: () => new Promise<void>((resClose) => server.close(() => resClose())),
      })
    })
  })
}

function json(res: http.ServerResponse, status: number, payload: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(payload))
}

describe('kmsReadiness shared exports', () => {
  const origEnv = process.env

  beforeEach(() => {
    process.env = { ...origEnv }
  })

  afterEach(async () => {
    process.env = origEnv
    await resetKmsDriverStateForTests()
  })

  it('exposes explicit ./lib/encryption/kmsReadiness export in packages/shared/package.json', () => {
    const pkgPath = path.resolve(__dirname, '../../../../package.json')
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { exports: Record<string, unknown> }
    expect(pkg.exports['./lib/encryption/kmsReadiness']).toEqual({
      '@open-mercato/source': './src/lib/encryption/kmsReadiness.ts',
      types: './dist/lib/encryption/kmsReadiness.d.ts',
      default: './dist/lib/encryption/kmsReadiness.js',
    })
  })

  it('validates DEK keys with canonical 32-byte base64 rule', () => {
    const valid = generateDek()
    expect(isDekKey(valid)).toBe(true)
    expect(isDekKey('')).toBe(false)
    expect(isDekKey('short')).toBe(false)
    expect(isDekKey(valid.replace(/=+$/, ''))).toBe(false)
    expect(isDekKey(123)).toBe(false)
  })

  it('resolves derived key secret with fallback > legacy > dev-default precedence', () => {
    delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
    delete process.env.TENANT_DATA_ENCRYPTION_KEY
    delete process.env.ALLOW_DERIVED_KMS_FALLBACK
    expect(resolveDerivedKeySecret()).toBeNull()

    process.env.NODE_ENV = 'test'
    process.env.ALLOW_DERIVED_KMS_FALLBACK = 'true'
    expect(resolveDerivedKeySecret()).toEqual({
      secret: 'om-dev-tenant-encryption',
      source: 'dev-default',
      envName: 'DEV_DEFAULT',
    })

    process.env.TENANT_DATA_ENCRYPTION_KEY = 'legacy-secret'
    expect(resolveDerivedKeySecret()?.envName).toBe('TENANT_DATA_ENCRYPTION_KEY')

    process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = '  "fallback-secret"  '
    expect(resolveDerivedKeySecret()).toEqual({
      secret: 'fallback-secret',
      source: 'explicit',
      envName: 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY',
    })
  })

  it('does not double-normalize secret when alreadyNormalized is true while preserving single-arg createDerivedKeyKmsService', async () => {
    const secretWithOuterQuote = '"quoted-value'
    const normalizedReader = createDerivedKeyReader(secretWithOuterQuote, { alreadyNormalized: false })
    const rawReader = createDerivedKeyReader(secretWithOuterQuote, { alreadyNormalized: true })
    const legacyService = createDerivedKeyKmsService(secretWithOuterQuote)

    const kNorm = await normalizedReader.getTenantDek('t1')
    const kRaw = await rawReader.getTenantDek('t1')
    const kLegacy = await legacyService.getTenantDek('t1')

    expect(kNorm?.key).toBe(kLegacy?.key)
    expect(kRaw?.key).not.toBe(kNorm?.key)
    expect(await rawReader.createTenantDek('t1')).toBeNull()
  })

  it('resolves registered KMS driver settings without activating or probing the driver', async () => {
    let created = false
    const reg = defineKmsDriverRegistration({
      packageMetadata: {
        name: '@open-mercato/test-vault',
        openMercato: { kmsDriver: { contractVersion: 1, id: 'open-mercato/vault', edition: 'oss' } },
      },
      load: async () => defineKmsDriver({
        contractVersion: 1,
        id: 'open-mercato/vault',
        edition: 'oss',
        settingsSchema: {
          safeParse: (input) => ({ success: true, data: input }),
        },
        create: async () => {
          created = true
          throw new Error('should not be called')
        },
      }),
      settings: () => ({ vaultAddr: 'http://vault.test', mountPath: 'custom/data' }),
    })
    setKmsDriverRegistrations([reg])
    const settings = await resolveKmsDriverSettings<{ vaultAddr: string; mountPath: string }>('open-mercato/vault')
    expect(settings).toEqual({ vaultAddr: 'http://vault.test', mountPath: 'custom/data' })
    expect(created).toBe(false)

    setKmsDriverRegistrations([])
    await expect(resolveKmsDriverSettings('open-mercato/vault')).rejects.toMatchObject({ code: 'not_registered' })
  })

  it('detects entities check-kms-readiness CLI invocations accurately', () => {
    expect(isKmsReadinessCheckCliInvocation(['node', 'mercato', 'entities', 'check-kms-readiness'])).toBe(true)
    expect(isKmsReadinessCheckCliInvocation(['node', 'mercato', '--verbose', 'entities', 'check-kms-readiness', '--tenant', 'abc'])).toBe(true)
    expect(isKmsReadinessCheckCliInvocation(['node', 'mercato', 'entities', 'decrypt-database'])).toBe(false)
    expect(isKmsReadinessCheckCliInvocation(['node', 'mercato', 'auth', 'setup'])).toBe(false)
  })

  it('strict Vault reader preflights, caches ok/absent/key_deleted, classifies bad_route/denied, and never writes to KV paths', async () => {
    const keyT1 = generateDek()
    const vault = await startFakeVault((req, res) => {
      const urlPath = (req.url ?? '').split('?')[0]
      if (urlPath === '/v1/sys/health') return json(res, 200, { initialized: true, sealed: false })
      if (urlPath === '/v1/auth/token/lookup-self') return json(res, 200, { data: { id: 'tok' } })
      if (urlPath === '/v1/sys/capabilities-self') return json(res, 200, { capabilities: ['read', 'create'] })
      if (urlPath === '/v1/secret/data/tenant_key_t-ok') return json(res, 200, { data: { data: { key: keyT1 } } })
      if (urlPath === '/v1/secret/data/tenant_key_t-absent') return json(res, 404, { errors: [] })
      if (urlPath === '/v1/secret/data/tenant_key_t-deleted') {
        return json(res, 404, { data: { metadata: { destroyed: false, deletion_time: '2026-01-01T00:00:00Z' } } })
      }
      if (urlPath === '/v1/secret/data/tenant_key_t-bad-route') {
        return json(res, 404, { errors: ['no handler for route'] })
      }
      if (urlPath === '/v1/secret/data/tenant_key_t-denied') {
        return json(res, 403, { errors: ['permission denied'] })
      }
      return json(res, 500, { errors: ['unexpected'] })
    })

    const reader = createStrictVaultKeyReader({
      vaultAddr: vault.url,
      vaultToken: 'test-token',
      mountPath: 'secret/data',
      requestTimeoutMs: 2_000,
    })

    try {
      expect(await reader.preflight()).toEqual({ ok: true })
      expect(await reader.readKey('t-ok')).toEqual({ status: 'ok', key: keyT1 })
      expect(await reader.readKey('t-ok')).toEqual({ status: 'ok', key: keyT1 })
      expect(await reader.readKey('t-absent')).toEqual({ status: 'absent' })
      expect(await reader.readKey('t-absent')).toEqual({ status: 'absent' })
      expect(await reader.readKey('t-deleted')).toEqual({ status: 'key_deleted' })
      expect(await reader.readKey('t-deleted')).toEqual({ status: 'key_deleted' })

      // Caching: each tenant hit Vault at most once.
      const keyHits = (id: string) => vault.requests.filter((r) => r.url.endsWith(`/tenant_key_${id}`)).length
      expect(keyHits('t-ok')).toBe(1)
      expect(keyHits('t-absent')).toBe(1)
      expect(keyHits('t-deleted')).toBe(1)

      try {
        await reader.readKey('t-bad-route')
        throw new Error('expected bad_route')
      } catch (err) {
        expect(isStrictVaultKeyError(err)).toBe(true)
        if (isStrictVaultKeyError(err)) expect(err.code).toBe('bad_route')
      }

      // Reset reader to avoid cooldown from bad_route when testing denied.
      reader.close()
      const reader2 = createStrictVaultKeyReader({
        vaultAddr: vault.url,
        vaultToken: 'test-token',
        mountPath: 'secret/data',
        requestTimeoutMs: 2_000,
      })
      try {
        await reader2.readKey('t-denied')
        throw new Error('expected denied')
      } catch (err) {
        expect(isStrictVaultKeyError(err)).toBe(true)
        if (isStrictVaultKeyError(err)) expect(err.code).toBe('denied')
      } finally {
        reader2.close()
      }

      // Write-safety: zero POST/PUT/PATCH/DELETE against any key/KV path (only POST /v1/sys/capabilities-self allowed).
      const writes = vault.requests.filter(
        (r) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(r.method.toUpperCase())
          && r.url !== '/v1/sys/capabilities-self',
      )
      expect(writes).toEqual([])
    } finally {
      reader.close()
      await vault.close()
    }
  })

  it('strict Vault reader always passes createIfMissing: false to resolveTenantWriteDek', async () => {
    const calls: Array<{ tenantId: string; createIfMissing?: boolean }> = []
    const reader = createStrictVaultKeyReader(
      { vaultAddr: 'http://vault.test', vaultToken: 'tok' },
      {
        createClient: () => ({
          preflight: async () => ({ ok: true }),
          resolveTenantWriteDek: async (tenantId, opts) => {
            calls.push({ tenantId, createIfMissing: opts?.createIfMissing })
            return null
          },
          close: () => undefined,
        }),
      },
    )

    try {
      expect(await reader.readKey('tenant-readonly')).toEqual({ status: 'absent' })
      expect(calls).toEqual([{ tenantId: 'tenant-readonly', createIfMissing: false }])
    } finally {
      reader.close()
    }
  })
})
