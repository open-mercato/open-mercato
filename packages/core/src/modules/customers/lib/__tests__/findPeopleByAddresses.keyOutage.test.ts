import type { EntityManager } from '@mikro-orm/postgresql'
import { encryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createKmsService, type TenantDek } from '@open-mercato/shared/lib/encryption/kms'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { createInboundEmailContactLookup } from '../findPeopleByAddresses'
import { createEncryptionMapsExecutor } from '@open-mercato/shared/lib/encryption/__tests__/fixtures/encryptionMapsTable'

jest.mock('@open-mercato/shared/lib/encryption/find', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/encryption/find')
  return { ...actual, findWithDecryption: jest.fn(actual.findWithDecryption) }
})

jest.mock('@open-mercato/shared/lib/logger', () => {
  const logger: Record<string, unknown> = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  logger.child = () => logger
  return { ...jest.requireActual('@open-mercato/shared/lib/logger'), createLogger: () => logger }
})

const originalEnv = { ...process.env }
const originalFetch = globalThis.fetch
const customerEntityId = 'customers:customer_entity'
const scope = { tenantId: 'key-outage-tenant', organizationId: 'key-outage-org' }
const vaultKey = Buffer.alloc(32, 71).toString('base64')
const customerMeta = { className: 'CustomerEntity', tableName: 'customer_entities' }

type DuckResponse = { ok: boolean; status: number; json: () => Promise<unknown> }

function installVault(keys: Record<string, string>, isDown: () => boolean) {
  const fetchMock = jest.fn(async (input: unknown): Promise<DuckResponse> => {
    if (isDown()) return { ok: false, status: 503, json: async () => ({ errors: ['sealed'] }) }
    const url = String(input)
    const key = keys[url.slice(url.indexOf('tenant_key_') + 'tenant_key_'.length)]
    if (!key) return { ok: false, status: 404, json: async () => ({ errors: [] }) }
    return { ok: true, status: 200, json: async () => ({ data: { data: { key } } }) }
  })
  globalThis.fetch = fetchMock as unknown as typeof fetch
  return fetchMock
}

function configureVaultWithFallback() {
  process.env.TENANT_DATA_ENCRYPTION = 'yes'
  process.env.VAULT_ADDR = 'http://vault.test'
  process.env.VAULT_TOKEN = 'token'
  process.env.VAULT_REQUEST_TIMEOUT_MS = '10'
  process.env.VAULT_RECOVERY_COOLDOWN_MS = '1'
  process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = 'key-outage-fallback-secret'
  delete process.env.TENANT_DATA_ENCRYPTION_KEY
  delete process.env.OM_KMS_DRIVER
  delete process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
}

function buildEm(rows: () => Record<string, unknown>[]) {
  const policyRows = [{
    entity_id: customerEntityId,
    tenant_id: scope.tenantId,
    organization_id: null,
    fields_json: [{ field: 'primary_email' }],
  }]
  return {
    execute: jest.fn(createEncryptionMapsExecutor(() => policyRows)),
    find: jest.fn(async () => rows()),
    getComparator: () => undefined,
    getMetadata: () => undefined,
  }
}

function contactRow(primaryEmail: string): Record<string, unknown> {
  return { id: 'person-1', ...scope, primaryEmail, __meta: customerMeta }
}

beforeAll(() => {
  registerEntityIds({ customers: { customer_entity: customerEntityId } })
})

afterEach(() => {
  process.env = { ...originalEnv }
  globalThis.fetch = originalFetch
  jest.mocked(findWithDecryption).mockClear()
})

describe('inbound e-mail contact lookup during a Vault outage with an env fallback key (#11677)', () => {
  it('fails retryably for a cold tenant with a Vault-sealed contact and matches it once Vault recovers', async () => {
    configureVaultWithFallback()
    let down = true
    installVault({ [scope.tenantId]: vaultKey }, () => down)
    const sealedEmail = encryptWithAesGcm('alice@example.com', vaultKey).value as string
    const em = buildEm(() => [contactRow(sealedEmail)])
    const encryption = new TenantDataEncryptionService(em as never, { kms: createKmsService() })
    const lookup = createInboundEmailContactLookup(em as unknown as EntityManager, encryption)

    const outage = await lookup('alice@example.com', scope).then(
      (matched) => ({ matched }),
      (error: unknown) => ({ error }),
    )
    expect(outage).toEqual({ error: expect.anything() })
    expect(isEncryptionUnavailableError((outage as { error: unknown }).error)).toBe(true)

    down = false
    await new Promise((resolve) => setTimeout(resolve, 5))
    await expect(lookup('alice@example.com', scope)).resolves.toBe('person-1')
  })
})

describe('inbound e-mail contact lookup with a custom KMS that has no current key', () => {
  it('fails retryably when read keys exist but none is current', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const unreadableEmail = encryptWithAesGcm('alice@example.com', vaultKey).value as string
    jest.mocked(findWithDecryption).mockResolvedValueOnce([
      { id: 'person-1', primaryEmail: unreadableEmail },
      { id: 'person-2', primaryEmail: 'bob@example.com' },
    ] as never)
    const readKey: TenantDek = { tenantId: scope.tenantId, key: Buffer.alloc(32, 72).toString('base64'), fetchedAt: Date.now() }
    const encryption = {
      getEncryptedFieldNames: jest.fn(async () => ['primary_email']),
      getReadDeks: jest.fn(async () => [readKey]),
      getCurrentReadDek: jest.fn(async () => null),
    }
    const lookup = createInboundEmailContactLookup({} as EntityManager, encryption)

    await expect(lookup('bob@example.com', scope)).rejects.toThrow('CRM contact email decryption is unavailable')
    expect(encryption.getCurrentReadDek).toHaveBeenCalledWith(scope.tenantId)
  })
})
