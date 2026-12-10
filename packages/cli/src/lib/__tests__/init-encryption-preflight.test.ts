import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runInitEncryptionPreflight, type InitVaultPreflightResult } from '../init-encryption-preflight'
import { fillFreshInstallEncryptionKey } from '../fresh-install-encryption-key'

const VAULT_ENV = { VAULT_ADDR: 'http://vault.test', VAULT_TOKEN: 'token', NODE_ENV: 'development' }

function vault(result: InitVaultPreflightResult, configured = true) {
  return () => ({ isConfigured: () => configured, preflight: async () => result })
}

const noDriver = async () => { throw new Error('[internal] driver must not be prepared') }

describe('runInitEncryptionPreflight', () => {
  it.each([
    [{ ok: false, code: 'unavailable', check: 'health' } as const, 'Vault is not reachable', 'Start Vault or fix VAULT_ADDR'],
    [{ ok: false, code: 'unavailable', check: 'sealed', status: 503 } as const, 'sealed', 'vault operator unseal'],
    [{ ok: false, code: 'denied', check: 'token', status: 403 } as const, 'rejected VAULT_TOKEN', 'valid, unexpired VAULT_TOKEN'],
    [{ ok: false, code: 'denied', check: 'capabilities', missingCapabilities: ['create'] } as const, 'missing: create', 'secret/data/tenant_key_*'],
    [{ ok: false, code: 'unavailable', check: 'token' } as const, 'did not answer the token check (auth/token/lookup-self, no response in time)', 'reachable at VAULT_ADDR'],
    [{ ok: false, code: 'unavailable', check: 'token', status: 500 } as const, 'did not answer the token check (auth/token/lookup-self, HTTP 500)', 'reachable at VAULT_ADDR'],
    [{ ok: false, code: 'unavailable', check: 'capabilities' } as const, 'did not answer the capabilities check (sys/capabilities-self, no response in time)', 'reachable at VAULT_ADDR'],
    [{ ok: false, code: 'unavailable', check: 'capabilities', status: 502 } as const, 'did not answer the capabilities check (sys/capabilities-self, HTTP 502)', 'reachable at VAULT_ADDR'],
  ])('exits 78 for the %o check with its own message and remedy', async (failure, problem, remedy) => {
    const result = await runInitEncryptionPreflight({ env: VAULT_ENV, policy: 'reject', prepareDriver: noDriver, createVaultClient: vault(failure) })
    expect(result.status).toBe('abort')
    if (result.status !== 'abort') return
    expect(result.exitCode).toBe(78)
    const text = result.lines.join('\n')
    expect(text).toContain(problem)
    expect(text).toContain(remedy)
  })

  it('does not blame the token policy when Vault did not answer the token or capabilities check', async () => {
    for (const check of ['token', 'capabilities'] as const) {
      const result = await runInitEncryptionPreflight({ env: VAULT_ENV, policy: 'reject', prepareDriver: noDriver, createVaultClient: vault({ ok: false, code: 'unavailable', check }) })
      expect(result.status).toBe('abort')
      const text = result.lines.join('\n')
      expect(text).not.toContain('rejected VAULT_TOKEN')
      expect(text).not.toContain('may not manage tenant keys')
    }
  })

  it('aborts under the plaintext policy while search is enabled, and warns when search is disabled', async () => {
    const abortResult = await runInitEncryptionPreflight({
      env: VAULT_ENV,
      policy: 'plaintext',
      prepareDriver: noDriver,
      createVaultClient: vault({ ok: false, code: 'unavailable', check: 'health' }),
    })
    expect(abortResult).toMatchObject({ status: 'abort', exitCode: 78 })
    expect(abortResult.lines.join('\n')).toContain('Keyed search token hashing cannot fall back to plaintext')

    const warnResult = await runInitEncryptionPreflight({
      env: { ...VAULT_ENV, OM_SEARCH_ENABLED: 'false' },
      policy: 'plaintext',
      prepareDriver: noDriver,
      createVaultClient: vault({ ok: false, code: 'unavailable', check: 'health' }),
    })
    expect(warnResult.status).toBe('warn')
  })

  it('passes a healthy Vault', async () => {
    const result = await runInitEncryptionPreflight({ env: VAULT_ENV, policy: 'reject', prepareDriver: noDriver, createVaultClient: vault({ ok: true }) })
    expect(result.status).toBe('ok')
  })

  it('reports a missing token without calling Vault', async () => {
    const result = await runInitEncryptionPreflight({
      env: { VAULT_ADDR: 'http://vault.test' },
      policy: 'reject',
      prepareDriver: noDriver,
      createVaultClient: vault({ ok: true }, false),
    })
    expect(result.status).toBe('abort')
    expect(result.lines.join('\n')).toContain('VAULT_TOKEN is missing')
  })

  it('exits 78 for a missing token even when a fallback key is set (D69)', async () => {
    const result = await runInitEncryptionPreflight({
      env: { VAULT_ADDR: 'http://vault.test', TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'fallback-secret' },
      policy: 'reject',
      prepareDriver: noDriver,
      createVaultClient: vault({ ok: true }, false),
    })
    expect(result).toMatchObject({ status: 'abort', exitCode: 78 })
    expect(result.lines.join('\n')).toContain('VAULT_TOKEN is missing')
    expect(result.lines.join('\n')).not.toContain('fallback-secret')
  })

  it('counts an env key and the non-production derived fallback as key sources', async () => {
    const createVaultClient = () => { throw new Error('[internal] Vault must not be called') }
    await expect(runInitEncryptionPreflight({ env: { TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'k' }, policy: 'reject', prepareDriver: noDriver, createVaultClient }))
      .resolves.toMatchObject({ status: 'ok' })
    await expect(runInitEncryptionPreflight({ env: { TENANT_DATA_ENCRYPTION_KEY: 'k' }, policy: 'reject', prepareDriver: noDriver, createVaultClient }))
      .resolves.toMatchObject({ status: 'ok' })
    await expect(runInitEncryptionPreflight({ env: { ALLOW_DERIVED_KMS_FALLBACK: 'true', NODE_ENV: 'development' }, policy: 'reject', prepareDriver: noDriver, createVaultClient }))
      .resolves.toMatchObject({ status: 'ok' })
    await expect(runInitEncryptionPreflight({ env: { ALLOW_DERIVED_KMS_FALLBACK: 'true', NODE_ENV: 'production' }, policy: 'reject', prepareDriver: noDriver, createVaultClient }))
      .resolves.toMatchObject({ status: 'abort', exitCode: 78 })
  })

  it('requires a search-token key when encryption is disabled unless search is disabled', async () => {
    const missingKey = await runInitEncryptionPreflight({
      env: { TENANT_DATA_ENCRYPTION: 'off' },
      policy: 'reject',
      prepareDriver: noDriver,
      createVaultClient: vault({ ok: true }),
    })
    expect(missingKey).toMatchObject({ status: 'abort', exitCode: 78 })
    expect(missingKey.lines.join('\n')).toContain('OM_SEARCH_TOKEN_INSTANCE_KEY')

    const withInstanceKey = await runInitEncryptionPreflight({
      env: { TENANT_DATA_ENCRYPTION: 'off', OM_SEARCH_TOKEN_INSTANCE_KEY: 'instance-secret' },
      policy: 'reject',
      prepareDriver: noDriver,
      createVaultClient: vault({ ok: true }),
    })
    expect(withInstanceKey.status).toBe('ok')

    const withPepper = await runInitEncryptionPreflight({
      env: { TENANT_DATA_ENCRYPTION: 'off', LOOKUP_HASH_PEPPER: 'pepper-secret' },
      policy: 'reject',
      prepareDriver: noDriver,
      createVaultClient: vault({ ok: true }),
    })
    expect(withPepper.status).toBe('ok')

    const searchDisabled = await runInitEncryptionPreflight({
      env: { TENANT_DATA_ENCRYPTION: 'off', OM_SEARCH_ENABLED: 'false' },
      policy: 'reject',
      prepareDriver: noDriver,
      createVaultClient: vault({ ok: true }),
    })
    expect(searchDisabled.status).toBe('ok')
  })

  it('names the fill reason in the no-key remedy', async () => {
    const result = await runInitEncryptionPreflight({
      env: {},
      policy: 'reject',
      envPath: '/app/.env',
      fill: { status: 'skipped', reason: 'database-has-tenant' },
      prepareDriver: noDriver,
      createVaultClient: vault({ ok: true }),
    })
    expect(result.lines.join('\n')).toContain('yarn mercato init --reinstall')
  })

  it('prepares a selected driver itself and maps its failure to exit 78 under either policy', async () => {
    const prepared = jest.fn(async () => undefined)
    await expect(runInitEncryptionPreflight({ env: { OM_KMS_DRIVER: 'open-mercato/vault' }, policy: 'reject', prepareDriver: prepared, createVaultClient: vault({ ok: true }) }))
      .resolves.toMatchObject({ status: 'ok' })
    expect(prepared).toHaveBeenCalledTimes(1)
    const failing = async () => { throw Object.assign(new Error('[internal] probe failed'), { code: 'probe_failed' }) }
    const result = await runInitEncryptionPreflight({ env: { OM_KMS_DRIVER: 'open-mercato/vault' }, policy: 'plaintext', prepareDriver: failing, createVaultClient: vault({ ok: true }) })
    expect(result).toMatchObject({ status: 'abort', exitCode: 78 })
    expect(result.lines.join('\n')).toContain('probe_failed')
  })

  it('a quoted empty key line gets nothing written and init exits 78 with the remedy', async () => {
    const envPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'init-quoted-key-')), '.env')
    const content = 'DATABASE_URL=postgres://x\nTENANT_DATA_ENCRYPTION_FALLBACK_KEY=""\n'
    fs.writeFileSync(envPath, content)
    const env = { NODE_ENV: 'development', TENANT_DATA_ENCRYPTION_FALLBACK_KEY: '' }
    const fill = await fillFreshInstallEncryptionKey({ envPath, env, inspectDatabase: async () => 'empty', log: () => {} })
    expect(fill).toEqual({ status: 'skipped', reason: 'no-key-line' })
    expect(fs.readFileSync(envPath, 'utf8')).toBe(content)
    const result = await runInitEncryptionPreflight({ env, policy: 'reject', envPath, fill, prepareDriver: noDriver, createVaultClient: vault({ ok: true }) })
    expect(result).toMatchObject({ status: 'abort', exitCode: 78 })
    expect(result.lines.join('\n')).toContain('unquoted empty TENANT_DATA_ENCRYPTION_FALLBACK_KEY=')
  })

  it('a blank OM_KMS_DRIVER gets no key filled and init exits 78 with the driver configuration error', async () => {
    const envPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'init-blank-driver-')), '.env')
    const content = 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY=\n'
    fs.writeFileSync(envPath, content)
    const env = { NODE_ENV: 'development', OM_KMS_DRIVER: ' ' }
    const fill = await fillFreshInstallEncryptionKey({ envPath, env, inspectDatabase: async () => 'empty', log: () => {} })
    expect(fill).toEqual({ status: 'skipped', reason: 'kms-driver' })
    expect(fs.readFileSync(envPath, 'utf8')).toBe(content)
    const blankDriver = async () => { throw Object.assign(new Error('[internal] OM_KMS_DRIVER is blank'), { code: 'invalid_config' }) }
    const result = await runInitEncryptionPreflight({ env, policy: 'reject', envPath, fill, prepareDriver: blankDriver, createVaultClient: vault({ ok: true }) })
    expect(result).toMatchObject({ status: 'abort', exitCode: 78 })
    expect(result.lines.join('\n')).toContain('invalid_config')
  })
})
