import { decryptWithAesGcm, encryptWithAesGcm } from '../aes'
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

  it('still decrypts a custom field value through getDek', async () => {
    const sealed = encryptWithAesGcm('hello', key).value as string
    expect(decryptWithAesGcm(sealed, key)).not.toBeNull()

    await expect(decryptCustomFieldValue(sealed, 'tenant-a', getDekOnlyService(), undefined, { kind: 'text' })).resolves.toBe('hello')
  })

  it('refuses a custom field write and names the missing requireWriteDek', async () => {
    await expect(encryptCustomFieldValue('hello', 'tenant-a', getDekOnlyService())).rejects.toThrow(/requireWriteDek/)
  })

  it('refuses a custom entity document write and names the missing requireWriteDek', async () => {
    await expect(encryptCustomEntityDocument(
      { note: 'hello' },
      [{ key: 'note', kind: 'text', encrypted: true }],
      'tenant-a',
      getDekOnlyService(),
    )).rejects.toThrow(/requireWriteDek/)
  })
})
