import {
  createInitiationBinding,
  decryptInitiationBinding,
  encryptInitiationBinding,
} from '../hrd-binding'

describe('HRD initiation binding token', () => {
  const savedSecret = process.env.SSO_STATE_SECRET
  beforeAll(() => {
    process.env.SSO_STATE_SECRET = 'test-secret-0123456789abcdef0123456789abcdef'
  })
  afterAll(() => {
    if (savedSecret === undefined) delete process.env.SSO_STATE_SECRET
    else process.env.SSO_STATE_SECRET = savedSecret
  })

  it('round-trips a valid encrypted binding and normalizes the domain', () => {
    const now = 1_700_000_000_000
    const binding = createInitiationBinding({
      configId: '11111111-1111-4111-8111-111111111111',
      domain: 'Northwind.EXAMPLE',
      tenantId: '22222222-2222-4222-8222-222222222222',
      requestedTenantId: '22222222-2222-4222-8222-222222222222',
      nowMs: now,
      ttlMs: 300_000,
    })

    const token = encryptInitiationBinding(binding)
    const decrypted = decryptInitiationBinding(token, now + 10_000)

    expect(decrypted).toEqual(binding)
    expect(decrypted?.domain).toBe('northwind.example')
  })

  it('rejects expired or tampered tokens', () => {
    const now = 1_700_000_000_000
    const binding = createInitiationBinding({
      configId: '11111111-1111-4111-8111-111111111111',
      domain: 'northwind.example',
      tenantId: null,
      nowMs: now,
      ttlMs: 1_000,
    })
    const token = encryptInitiationBinding(binding)

    expect(decryptInitiationBinding(token, now + 5_000)).toBeNull()
    expect(decryptInitiationBinding(`${token}tampered`, now + 100)).toBeNull()
    expect(decryptInitiationBinding('not-a-valid-token', now + 100)).toBeNull()
  })
})
