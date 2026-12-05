import { decryptWithAesGcm, encryptWithAesGcm } from '../aes'
import { encryptCustomEntityDocument } from '../customEntityDoc'
import { decryptCustomFieldValue, encryptCustomFieldValue } from '../customFieldValues'
import { isEncryptionUnavailableError } from '../encryptionUnavailableError'
import type { TenantDek } from '../kms'
import type { TenantDataEncryptionService } from '../tenantDataEncryptionService'
import { resetPlaintextWriteWarningsForTests } from '../tenantDataEncryptionService'

const key = Buffer.alloc(32, 41).toString('base64')
const provisioned = Buffer.alloc(32, 42).toString('base64')

function tenantDek(value: string): TenantDek {
  return { tenantId: 'tenant-a', key: value, fetchedAt: 0 }
}

function getDekOnlyService(dek: TenantDek | null = tenantDek(key), createDek: () => Promise<TenantDek | null> = async () => null) {
  return {
    isEnabled: () => true,
    getDek: jest.fn(async () => dek),
    createDek: jest.fn(createDek),
  }
}

function getWriteDekOnlyService(dek: TenantDek | null = tenantDek(key)) {
  return {
    isEnabled: () => true,
    getWriteDek: jest.fn(async () => dek),
  }
}

function asService(double: object): TenantDataEncryptionService {
  return double as unknown as TenantDataEncryptionService
}

const encryptedField = [{ key: 'note', kind: 'text', encrypted: true }]

describe('a replacement encryption service without the Phase 2 write methods (D42)', () => {
  const originalToggle = process.env.TENANT_DATA_ENCRYPTION
  const originalPolicy = process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
  const originalDriver = process.env.OM_KMS_DRIVER

  beforeAll(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    delete process.env.OM_KMS_DRIVER
  })

  beforeEach(() => {
    delete process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
    resetPlaintextWriteWarningsForTests()
  })

  afterAll(() => {
    if (originalToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = originalToggle
    if (originalPolicy === undefined) delete process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
    else process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = originalPolicy
    if (originalDriver === undefined) delete process.env.OM_KMS_DRIVER
    else process.env.OM_KMS_DRIVER = originalDriver
  })

  it('still decrypts a custom field value through getDek', async () => {
    const sealed = encryptWithAesGcm('hello', key).value as string
    await expect(decryptCustomFieldValue(sealed, 'tenant-a', asService(getDekOnlyService()), undefined, { kind: 'text' })).resolves.toBe('hello')
  })

  it.each([
    ['getDek', () => getDekOnlyService()],
    ['getWriteDek', () => getWriteDekOnlyService()],
  ])('seals a custom field value with a %s-only replacement', async (_name, build) => {
    const sealed = await encryptCustomFieldValue('hello', 'tenant-a', asService(build()))
    expect(sealed).not.toBe('hello')
    expect(decryptWithAesGcm(String(sealed), key)).toBe('hello')
  })

  it.each([
    ['getDek', () => getDekOnlyService()],
    ['getWriteDek', () => getWriteDekOnlyService()],
  ])('seals a custom entity document with a %s-only replacement', async (_name, build) => {
    const sealed = await encryptCustomEntityDocument({ note: 'hello' }, encryptedField, 'tenant-a', asService(build()))
    expect(sealed.note).not.toBe('hello')
    expect(decryptWithAesGcm(String(sealed.note), key)).toBe('hello')
  })

  it.each([
    ['getDek', () => getDekOnlyService(null)],
    ['getWriteDek', () => getWriteDekOnlyService(null)],
  ])('refuses a write without a key under reject (%s-only)', async (_name, build) => {
    const fieldError = await encryptCustomFieldValue('hello', 'tenant-a', asService(build())).catch((err: unknown) => err)
    expect(isEncryptionUnavailableError(fieldError)).toBe(true)
    const docError = await encryptCustomEntityDocument({ note: 'hello' }, encryptedField, 'tenant-a', asService(build())).catch((err: unknown) => err)
    expect(isEncryptionUnavailableError(docError)).toBe(true)
  })

  it.each([
    ['getDek', () => getDekOnlyService(null)],
    ['getWriteDek', () => getWriteDekOnlyService(null)],
  ])('stores the value as is without a key under plaintext (%s-only)', async (_name, build) => {
    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
    await expect(encryptCustomFieldValue('hello', 'tenant-a', asService(build()))).resolves.toBe('hello')
    await expect(encryptCustomEntityDocument({ note: 'hello' }, encryptedField, 'tenant-a', asService(build()))).resolves.toEqual({ note: 'hello' })
  })

  it('counts a throwing getDek as no key', async () => {
    const service = getDekOnlyService()
    service.getDek.mockRejectedValue(new Error('[internal] replacement key store down'))
    const error = await encryptCustomFieldValue('hello', 'tenant-a', asService(service)).catch((err: unknown) => err)
    expect(isEncryptionUnavailableError(error)).toBe(true)
    expect(service.createDek).not.toHaveBeenCalled()
  })

  it('provisions through createDek when getDek returns null', async () => {
    const service = getDekOnlyService(null, async () => tenantDek(provisioned))
    const sealed = await encryptCustomFieldValue('hello', 'tenant-a', asService(service))
    expect(service.createDek).toHaveBeenCalledWith('tenant-a')
    expect(decryptWithAesGcm(String(sealed), provisioned)).toBe('hello')
  })
})
