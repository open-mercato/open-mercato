import { encryptWithAesGcm, generateDek } from '@open-mercato/shared/lib/encryption/aes'
import { createEncryptionMapsExecutor } from '@open-mercato/shared/lib/encryption/__tests__/fixtures/encryptionMapsTable'
import { decryptIndexDocForSearch } from '@open-mercato/shared/lib/encryption/indexDoc'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { decryptIndexDocForTokens } from '../lib/decrypt-for-tokens'
import {
  createDerivedKeyKmsService,
  createKmsService,
  HashicorpVaultKmsService,
  resetKmsServiceForTests,
} from '@open-mercato/shared/lib/encryption/kms'
import {
  TenantDataEncryptionService,
  type DecryptStatus,
} from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { rebuildAggregateSearchField } from '../lib/document'
import { buildSearchTokenRows, resetCiphertextGuardState, resolveCiphertextGuard } from '../lib/search-tokens'

jest.mock('@open-mercato/shared/lib/logger', () => {
  const mocked: Record<string, unknown> = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  mocked.child = () => mocked
  return { createLogger: () => mocked }
})

const ENTITY_TYPE = 'test:d18_entity'
const FALLBACK_SECRET = 'd18-search-guard-fallback-secret'
const VAULT_ADDR = 'http://vault.test'
const originalEnv = { ...process.env }
const originalFetch = globalThis.fetch
let tenantSequence = 0

type DuckResponse = { ok: boolean; status: number; json: () => Promise<unknown> }

function nextTenant(label: string): string {
  tenantSequence += 1
  return `d18-${label}-${tenantSequence}`
}

function installVault(keys: Record<string, string>, options: { down?: boolean } = {}) {
  const fetchMock = jest.fn(async (input: unknown): Promise<DuckResponse> => {
    if (options.down) return { ok: false, status: 503, json: async () => ({ errors: ['sealed'] }) }
    const url = String(input)
    const key = keys[url.slice(url.indexOf('tenant_key_') + 'tenant_key_'.length)]
    if (!key) return { ok: false, status: 404, json: async () => ({ errors: [] }) }
    return { ok: true, status: 200, json: async () => ({ data: { data: { key } } }) }
  })
  ;(globalThis as { fetch?: typeof fetch }).fetch = fetchMock as unknown as typeof fetch
  return fetchMock
}

function configureVault(options: { fallback: boolean }) {
  process.env.TENANT_DATA_ENCRYPTION = 'yes'
  process.env.VAULT_ADDR = VAULT_ADDR
  process.env.VAULT_TOKEN = 'token'
  process.env.VAULT_REQUEST_TIMEOUT_MS = '10'
  delete process.env.TENANT_DATA_ENCRYPTION_KEY
  if (options.fallback) process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = FALLBACK_SECRET
  else delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
}

async function derivedKeyFor(tenantId: string): Promise<string> {
  const dek = await createDerivedKeyKmsService(FALLBACK_SECRET).getTenantDek(tenantId)
  if (!dek) throw new Error('[internal] derived key fixture missing')
  return dek.key
}

function makePolicyEm(tenantId: string) {
  const rows = [{ entity_id: ENTITY_TYPE, tenant_id: tenantId, organization_id: null, fields_json: [{ field: 'title' }, { field: 'note' }] }]
  const execute = jest.fn(createEncryptionMapsExecutor(() => rows))
  return { execute }
}

const seal = (text: string, key: string) => String(encryptWithAesGcm(text, key).value)

async function indexRow(
  service: TenantDataEncryptionService,
  tenantId: string,
  doc: Record<string, unknown>,
  status?: DecryptStatus,
) {
  const tokenDoc = status
    ? await decryptIndexDocForTokens(ENTITY_TYPE, doc, { tenantId, organizationId: null }, service, new Map(), status)
    : await decryptIndexDocForSearch(ENTITY_TYPE, doc, { tenantId, organizationId: null }, service, new Map())
  const guardCiphertext = resolveCiphertextGuard(service, status)
  const rows = buildSearchTokenRows({ entityType: ENTITY_TYPE, recordId: 'row-1', tenantId, organizationId: null, doc: tokenDoc, guardCiphertext })
  return { tokenDoc, guardCiphertext, fields: new Set(rows.map((row) => row.field)) }
}

async function indexRowWithAggregate(
  service: TenantDataEncryptionService,
  tenantId: string,
  doc: Record<string, unknown>,
  status: DecryptStatus,
) {
  const tokenDoc = await decryptIndexDocForTokens(ENTITY_TYPE, doc, { tenantId, organizationId: null }, service, new Map(), status)
  const guardCiphertext = resolveCiphertextGuard(service, status)
  const searchDoc = rebuildAggregateSearchField(tokenDoc, { entityType: ENTITY_TYPE, guardCiphertext })
  const rows = buildSearchTokenRows({ entityType: ENTITY_TYPE, recordId: 'row-1', tenantId, organizationId: null, doc: searchDoc, guardCiphertext })
  return { searchDoc, guardCiphertext, rows, fields: new Set(rows.map((row) => row.field)) }
}

beforeEach(() => {
  resetCiphertextGuardState()
  resetKmsServiceForTests()
  process.env = { ...originalEnv }
})

afterEach(() => {
  process.env = { ...originalEnv }
  ;(globalThis as { fetch?: typeof fetch }).fetch = originalFetch
})

describe('the search-token guard follows the decrypt outcome (D18)', () => {
  it('turns on for a cold tenant whose Vault-sealed field stays sealed under the derived key during an outage', async () => {
    configureVault({ fallback: true })
    const tenantId = nextTenant('cold-outage')
    const vaultKey = generateDek()
    installVault({ [tenantId]: vaultKey }, { down: true })
    const service = new TenantDataEncryptionService(makePolicyEm(tenantId) as never, { kms: createKmsService() })
    const sealed = seal('renewal for acme', vaultKey)
    const status: DecryptStatus = {}

    const result = await indexRow(service, tenantId, { title: sealed, status_label: 'open' }, status)

    expect(service.isEnabled()).toBe(true)
    expect(status.readKeyAvailable).toBe(false)
    expect(result.tokenDoc.title).toBe(sealed)
    expect(result.guardCiphertext).toBe(true)
    expect(result.fields).toEqual(new Set(['status_label']))
  })

  it('stays off when every field opens, including a field only the derived read key opens', async () => {
    configureVault({ fallback: true })
    const tenantId = nextTenant('all-open')
    const vaultKey = generateDek()
    installVault({ [tenantId]: vaultKey })
    const service = new TenantDataEncryptionService(makePolicyEm(tenantId) as never, { kms: createKmsService() })
    const status: DecryptStatus = {}

    const result = await indexRow(service, tenantId, {
      title: seal('renewal for acme', vaultKey),
      note: seal('sealed during the outage', await derivedKeyFor(tenantId)),
    }, status)

    expect(status.readKeyAvailable).toBe(true)
    expect(result.tokenDoc).toEqual({ title: 'renewal for acme', note: 'sealed during the outage' })
    expect(result.guardCiphertext).toBe(false)
    expect(result.fields).toEqual(new Set(['title', 'note']))
  })

  it('turns on when a sealed custom field stays sealed although the entity fields opened', async () => {
    configureVault({ fallback: true })
    const tenantId = nextTenant('cf-sealed')
    const vaultKey = generateDek()
    installVault({ [tenantId]: vaultKey })
    const service = new TenantDataEncryptionService(makePolicyEm(tenantId) as never, { kms: createKmsService() })
    const status: DecryptStatus = {}

    const result = await indexRow(service, tenantId, {
      title: seal('renewal for acme', vaultKey),
      'cf:secret': seal('no read key opens this', generateDek()),
      'cf:plain': 'plain custom value',
    }, status)

    expect(status.readKeyAvailable).toBe(false)
    expect(result.guardCiphertext).toBe(true)
    expect(result.fields.has('cf:secret')).toBe(false)
  })

  it('writes no search_text tokens while a field that feeds the aggregate stays sealed', async () => {
    configureVault({ fallback: true })
    const tenantId = nextTenant('aggregate-sealed')
    const vaultKey = generateDek()
    installVault({ [tenantId]: vaultKey }, { down: true })
    const service = new TenantDataEncryptionService(makePolicyEm(tenantId) as never, { kms: createKmsService() })
    const sealed = seal('renewal for acme', vaultKey)
    const status: DecryptStatus = {}

    const result = await indexRowWithAggregate(service, tenantId, {
      title: sealed,
      status_label: 'open',
      search_text: `${sealed}\nopen`,
    }, status)

    expect(result.guardCiphertext).toBe(true)
    expect(result.searchDoc.search_text).toBe('open')
    expect(result.fields).toEqual(new Set(['status_label']))
    expect(result.rows.filter((row) => row.field === 'search_text')).toEqual([])
  })

  it('tokenizes search_text from the opened values once every field opens', async () => {
    configureVault({ fallback: true })
    const tenantId = nextTenant('aggregate-open')
    const vaultKey = generateDek()
    installVault({ [tenantId]: vaultKey })
    const service = new TenantDataEncryptionService(makePolicyEm(tenantId) as never, { kms: createKmsService() })
    const sealed = seal('renewal for acme', vaultKey)
    const status: DecryptStatus = {}

    const result = await indexRowWithAggregate(service, tenantId, {
      title: sealed,
      status_label: 'open',
      search_text: `${sealed}\nopen`,
    }, status)

    expect(result.guardCiphertext).toBe(false)
    expect(result.searchDoc.search_text).toBe('renewal for acme\nopen')
    expect(result.fields).toEqual(new Set(['title', 'status_label', 'search_text']))
  })

  it('marks a cold tenant unreadable on an unhealthy Vault-only instance, so the guard stays on', async () => {
    configureVault({ fallback: false })
    const tenantId = nextTenant('vault-only-outage')
    installVault({}, { down: true })
    const service = new TenantDataEncryptionService(makePolicyEm(tenantId) as never, {
      kms: new HashicorpVaultKmsService({ vaultAddr: VAULT_ADDR, vaultToken: 'token' }),
    })
    await expect(service.getReadDeks(nextTenant('probe'))).resolves.toEqual([])
    const status: DecryptStatus = {}
    const sealed = seal('renewal for acme', generateDek())

    const result = await indexRow(service, tenantId, { title: sealed, 'cf:secret': sealed }, status)

    expect(service.isEnabled()).toBe(false)
    expect(status.readKeyAvailable).toBe(false)
    expect(result.guardCiphertext).toBe(true)
    expect(result.fields).toEqual(new Set())
  })

  it('answers EncryptionUnavailableError for a direct search decrypt of a cold tenant under reject (F1)', async () => {
    configureVault({ fallback: true })
    const tenantId = nextTenant('no-status')
    const vaultKey = generateDek()
    installVault({ [tenantId]: vaultKey }, { down: true })
    const service = new TenantDataEncryptionService(makePolicyEm(tenantId) as never, { kms: createKmsService() })

    await expect(indexRow(service, tenantId, { title: seal('renewal for acme', vaultKey) }))
      .rejects.toBeInstanceOf(EncryptionUnavailableError)
  })


  it('reads a boolean status before the service health', () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const healthy = { isEnabled: () => true }
    const unhealthy = { isEnabled: () => false }

    expect(resolveCiphertextGuard(healthy, { readKeyAvailable: false })).toBe(true)
    expect(resolveCiphertextGuard(unhealthy, { readKeyAvailable: true })).toBe(false)
    expect(resolveCiphertextGuard(healthy, {})).toBe(false)
    expect(resolveCiphertextGuard(unhealthy, {})).toBe(true)
    expect(resolveCiphertextGuard(unhealthy)).toBe(true)
  })
})
