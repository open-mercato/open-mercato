import vaultPackageMetadata from '@open-mercato/kms-driver-vault/package.json'
import { kmsDriver as vaultKmsDriver } from '@open-mercato/kms-driver-vault'
import { VaultKmsClient } from '@open-mercato/kms-driver-vault/client'
import {
  defineKmsDriverRegistration,
  prepareKmsDriver,
  resetKmsDriverStateForTests,
  setKmsDriverRegistrations,
  type KmsDriverDefinition,
} from '../kms-driver'
import { createKmsService, HashicorpVaultKmsService } from '../kms'

const KEY = Buffer.alloc(32, 9).toString('base64')
const savedEnv = { ...process.env }

function json(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function installFetch(responder: (url: string, init?: RequestInit) => Response): Array<{ url: string; init?: RequestInit }> {
  const calls: Array<{ url: string; init?: RequestInit }> = []
  ;(globalThis as { fetch?: typeof fetch }).fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init })
    return responder(String(url), init)
  }) as typeof fetch
  return calls
}

function vaultRegistration() {
  return defineKmsDriverRegistration({
    packageMetadata: vaultPackageMetadata,
    load: async () => vaultKmsDriver,
    settings: () => ({
      vaultAddr: process.env.VAULT_ADDR,
      vaultToken: process.env.VAULT_TOKEN,
      mountPath: process.env.VAULT_KV_PATH,
      requestTimeoutMs: process.env.VAULT_REQUEST_TIMEOUT_MS,
      recoveryCooldownMs: process.env.VAULT_RECOVERY_COOLDOWN_MS,
    }),
  })
}

beforeEach(async () => {
  process.env = { ...savedEnv }
  delete process.env.OM_KMS_DRIVER
  delete process.env.TENANT_DATA_ENCRYPTION
  delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
  delete process.env.TENANT_DATA_ENCRYPTION_KEY
  process.env.VAULT_ADDR = 'http://vault.test'
  process.env.VAULT_TOKEN = 'token'
  delete process.env.VAULT_KV_PATH
  await resetKmsDriverStateForTests()
})

afterAll(async () => {
  process.env = savedEnv
  await resetKmsDriverStateForTests()
})

describe('packaged Vault driver on the host contract', () => {
  it('is a valid contract version 1 descriptor', () => {
    const definition: KmsDriverDefinition = vaultKmsDriver as unknown as KmsDriverDefinition
    expect(definition).toMatchObject({ contractVersion: 1, id: 'open-mercato/vault', edition: 'oss' })
    expect(vaultRegistration()).toMatchObject({ id: 'open-mercato/vault', packageName: '@open-mercato/kms-driver-vault' })
  })

  it('reads the same KV v2 slot as the legacy selection when selected explicitly', async () => {
    const calls = installFetch((url) => {
      if (url.endsWith('/v1/auth/token/lookup-self')) return json(200)
      return json(200, { data: { data: { key: KEY } } })
    })
    const legacy = await createKmsService().getTenantDek('tenant-1')

    setKmsDriverRegistrations([vaultRegistration()])
    process.env.OM_KMS_DRIVER = 'open-mercato/vault'
    await expect(prepareKmsDriver()).resolves.toMatchObject({ kind: 'driver', id: 'open-mercato/vault' })
    const explicit = await createKmsService().getTenantDek('tenant-1')

    expect(legacy?.key).toBe(KEY)
    expect(explicit?.key).toBe(KEY)
    const slotReads = calls.filter((call) => call.url.includes('tenant_key_'))
    expect(new Set(slotReads.map((call) => call.url))).toEqual(new Set(['http://vault.test/v1/secret/data/tenant_key_tenant-1']))
  })

  it('fails closed on a Vault outage under explicit selection while the legacy path stays null-on-failure', async () => {
    installFetch((url) => (url.endsWith('/v1/auth/token/lookup-self') ? json(200) : json(503)))
    setKmsDriverRegistrations([vaultRegistration()])
    process.env.OM_KMS_DRIVER = 'open-mercato/vault'
    await prepareKmsDriver()
    await expect(createKmsService().getTenantDek('tenant-2')).rejects.toMatchObject({ code: 'KMS_UNAVAILABLE' })
    await expect(createKmsService().createTenantDek('tenant-2')).rejects.toMatchObject({ code: 'KMS_UNAVAILABLE' })

    await resetKmsDriverStateForTests()
    delete process.env.OM_KMS_DRIVER
    await expect(new HashicorpVaultKmsService().getTenantDek('tenant-2')).resolves.toBeNull()
  })

  it.each([
    ['deleted', json(404, { data: { metadata: { deletion_time: '2026-12-05T10:00:00Z', destroyed: false, version: 1 } }, warnings: null })],
    ['absent', json(404, { errors: [] })],
  ] as const)('sends one Vault read per tenant within a cooldown for a %s key, with a new KmsService per request (QA F8)', async (_kind, answer) => {
    process.env.VAULT_RECOVERY_COOLDOWN_MS = '60000'
    const calls = installFetch((url) => (url.endsWith('/v1/auth/token/lookup-self') ? json(200) : answer.clone()))
    setKmsDriverRegistrations([vaultRegistration()])
    process.env.OM_KMS_DRIVER = 'open-mercato/vault'
    await prepareKmsDriver()
    for (let request = 0; request < 3; request += 1) {
      const kms = createKmsService()
      for (let lookup = 0; lookup < 5; lookup += 1) {
        await kms.getTenantDek('tenant-f8').catch(() => null)
        await kms.getTenantReadDeks?.('tenant-f8').catch(() => [])
        await kms.resolveTenantWriteDek?.('tenant-f8').catch(() => null)
      }
    }
    expect(calls.filter((call) => call.url.includes('tenant_key_tenant-f8'))).toHaveLength(1)
  })

  it('refuses explicit startup when Vault rejects the token', async () => {
    installFetch(() => json(403))
    setKmsDriverRegistrations([vaultRegistration()])
    process.env.OM_KMS_DRIVER = 'open-mercato/vault'
    await expect(prepareKmsDriver()).rejects.toMatchObject({ code: 'unavailable' })
  })

  it('refuses explicit startup when Vault settings are missing', async () => {
    delete process.env.VAULT_TOKEN
    setKmsDriverRegistrations([vaultRegistration()])
    process.env.OM_KMS_DRIVER = 'open-mercato/vault'
    await expect(prepareKmsDriver()).rejects.toMatchObject({ code: 'invalid_settings', issues: [{ path: 'vaultToken', code: 'required' }] })
  })
})

describe('HashicorpVaultKmsService compatibility facade', () => {
  it('delegates to the extracted client and keeps the VAULT_* environment defaults', async () => {
    process.env.VAULT_KV_PATH = 'kv/data/'
    const calls = installFetch(() => json(200, { data: { data: { key: KEY } } }))
    const service = new HashicorpVaultKmsService()
    expect(service).toBeInstanceOf(VaultKmsClient)
    await expect(service.getTenantDek('tenant-3')).resolves.toMatchObject({ key: KEY })
    expect(calls[0].url).toBe('http://vault.test/v1/kv/data/tenant_key_tenant-3')
    expect((calls[0].init?.headers as Record<string, string>)['X-Vault-Token']).toBe('token')
  })
})
