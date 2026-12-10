import { isEncryptedReadEnabled } from '../readGate'

describe('isEncryptedReadEnabled', () => {
  const originalToggle = process.env.TENANT_DATA_ENCRYPTION

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
  })

  afterAll(() => {
    if (originalToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = originalToggle
  })

  it('opens the gate for a service that resolves read keys, whatever isEnabled says', () => {
    expect(isEncryptedReadEnabled({ isEnabled: () => false, getReadDeks: async () => [] })).toBe(true)
  })

  it('opens the gate for a getDek-only replacement, whatever isEnabled says (Step 13)', () => {
    expect(isEncryptedReadEnabled({ isEnabled: () => false, getDek: async () => null })).toBe(true)
  })

  it('keeps the isEnabled answer for a service with neither accessor', () => {
    expect(isEncryptedReadEnabled({ isEnabled: () => false })).toBe(false)
    expect(isEncryptedReadEnabled({ isEnabled: () => true })).toBe(true)
  })

  it('stays closed with encryption off or without a service', () => {
    expect(isEncryptedReadEnabled(null)).toBe(false)
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    expect(isEncryptedReadEnabled({ getDek: async () => null })).toBe(false)
  })
})
