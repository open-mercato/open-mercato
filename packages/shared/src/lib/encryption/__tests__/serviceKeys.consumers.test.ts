import { decryptWithAesGcm } from '../aes'
import { encryptCustomEntityDocument } from '../customEntityDoc'
import { decryptCustomFieldValue, encryptCustomFieldValue } from '../customFieldValues'
import type { TenantDataEncryptionService } from '../tenantDataEncryptionService'

const key = Buffer.alloc(32, 41).toString('base64')

function getDekOnlyService(): TenantDataEncryptionService {
  return {
    isEnabled: () => true,
    getDek: async () => ({ tenantId: 'tenant-a', key, fetchedAt: 0 }),
    createDek: async () => null,
  } as unknown as TenantDataEncryptionService
}

describe('a replacement encryption service that only implements getDek', () => {
  const originalToggle = process.env.TENANT_DATA_ENCRYPTION

  beforeAll(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
  })

  afterAll(() => {
    if (originalToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = originalToggle
  })

  it('round-trips a custom field value', async () => {
    const service = getDekOnlyService()
    const sealed = await encryptCustomFieldValue('hello', 'tenant-a', service)

    expect(decryptWithAesGcm(String(sealed), key)).not.toBeNull()
    await expect(decryptCustomFieldValue(sealed, 'tenant-a', service, undefined, { kind: 'text' })).resolves.toBe('hello')
  })

  it('seals a custom entity document', async () => {
    const sealed = await encryptCustomEntityDocument(
      { note: 'hello' },
      [{ key: 'note', kind: 'text', encrypted: true }],
      'tenant-a',
      getDekOnlyService(),
    )

    expect(sealed.note).not.toBe('hello')
    expect(decryptWithAesGcm(String(sealed.note), key)).not.toBeNull()
  })
})
