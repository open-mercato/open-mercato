import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { resolveUserEmail } from '../userEmail'

const CIPHERTEXT = 'iv:payload:tag:v1'
const user = { email: CIPHERTEXT, tenantId: 'tenant-1', organizationId: 'org-1' }

function service(decryptEntityPayload: jest.Mock): TenantDataEncryptionService {
  return { isEnabled: () => true, getReadDeks: async () => [], decryptEntityPayload } as unknown as TenantDataEncryptionService
}

describe('resolveUserEmail', () => {
  const previousToggle = process.env.TENANT_DATA_ENCRYPTION

  beforeAll(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
  })

  afterAll(() => {
    if (previousToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = previousToggle
  })

  it('returns the decrypted e-mail', async () => {
    await expect(resolveUserEmail(user as never, service(jest.fn().mockResolvedValue({ email: 'ada@example.com' }))))
      .resolves.toBe('ada@example.com')
  })

  it('rethrows EncryptionUnavailableError instead of returning the stored ciphertext (D37)', async () => {
    const unavailable = new EncryptionUnavailableError()

    await expect(resolveUserEmail(user as never, service(jest.fn().mockRejectedValue(unavailable)))).rejects.toBe(unavailable)
  })

  it('keeps the stored value for another decryption error', async () => {
    await expect(resolveUserEmail(user as never, service(jest.fn().mockRejectedValue(new Error('corrupt')))))
      .resolves.toBe(CIPHERTEXT)
  })
})
