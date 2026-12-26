import { randomBytes } from 'node:crypto'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { defaultEncryptionMaps } from '../encryption'

const tenantId = 'sso-encryption-test-tenant'
const organizationId = 'sso-encryption-test-org'

function createEncryptionService() {
  const map = defaultEncryptionMaps.find((entry) => entry.entityId === 'sso:sso_config')!
  const execute = jest.fn(async (sql: string, params: unknown[]) => (/entity_id = \?/.test(sql) ? params[1] : params[0]) === tenantId ? [{
    entity_id: map.entityId,
    tenant_id: tenantId,
    organization_id: organizationId,
    fields_json: map.fields,
  }] : [])
  const key = randomBytes(32).toString('base64')
  return new TenantDataEncryptionService({ execute } as never, {
    kms: {
      isHealthy: () => true,
      getTenantDek: async () => ({ tenantId, key, fetchedAt: Date.now() }),
      createTenantDek: async () => null,
    } as never,
  })
}

describe('SSO encryption maps', () => {
  const originalEncryption = process.env.TENANT_DATA_ENCRYPTION
  beforeEach(() => { process.env.TENANT_DATA_ENCRYPTION = 'yes' })
  afterEach(() => {
    if (originalEncryption === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = originalEncryption
  })

  it('registers the OIDC client secret under the canonical entity id', () => {
    expect(defaultEncryptionMaps).toEqual([
      {
        entityId: 'sso:sso_config',
        fields: [{ field: 'client_secret_enc' }],
      },
    ])
  })

  it('encrypts the client secret with the real encryption service and decrypts the original value', async () => {
    const service = createEncryptionService()
    const plaintext = { client_secret_enc: 'synthetic-oidc-client-secret' }
    const encrypted = await service.encryptEntityPayload('sso:sso_config', plaintext, tenantId, organizationId)
    expect(isEncryptedPayloadShape(encrypted.client_secret_enc)).toBe(true)
    expect(encrypted.client_secret_enc).not.toBe(plaintext.client_secret_enc)
    const decrypted = await service.decryptEntityPayload('sso:sso_config', encrypted, tenantId, organizationId)
    expect(decrypted.client_secret_enc).toBe(plaintext.client_secret_enc)
  })

  it('encrypts the camelCase clientSecretEnc field used by the ORM entity', async () => {
    const service = createEncryptionService()
    const plaintext = { clientSecretEnc: 'synthetic-oidc-client-secret' }
    const encrypted = await service.encryptEntityPayload('sso:sso_config', plaintext, tenantId, organizationId)
    expect(isEncryptedPayloadShape(encrypted.clientSecretEnc)).toBe(true)
    const decrypted = await service.decryptEntityPayload('sso:sso_config', encrypted, tenantId, organizationId)
    expect(decrypted.clientSecretEnc).toBe(plaintext.clientSecretEnc)
  })

  it('keeps historical plaintext readable until the row is rewritten', async () => {
    const service = createEncryptionService()
    const plaintext = { client_secret_enc: 'synthetic-existing-oidc-secret' }
    await expect(service.decryptEntityPayload('sso:sso_config', plaintext, tenantId, organizationId)).resolves.toEqual(plaintext)
  })
})
