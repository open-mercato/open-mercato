import { resolveEncryptionRetryAfterSeconds } from '../kms'

describe('resolveEncryptionRetryAfterSeconds', () => {
  const keys = ['VAULT_ADDR', 'OM_KMS_DRIVER', 'VAULT_RECOVERY_COOLDOWN_MS'] as const
  const saved: Partial<Record<(typeof keys)[number], string | undefined>> = {}

  beforeEach(() => {
    for (const key of keys) {
      saved[key] = process.env[key]
      delete process.env[key]
    }
  })

  afterEach(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  })

  it('omits Retry-After when no remote key store is configured', () => {
    expect(resolveEncryptionRetryAfterSeconds()).toBeNull()
    process.env.VAULT_ADDR = '   '
    expect(resolveEncryptionRetryAfterSeconds()).toBeNull()
  })

  it('uses the Vault recovery cooldown while Vault is configured', () => {
    process.env.VAULT_ADDR = 'http://127.0.0.1:8200'
    expect(resolveEncryptionRetryAfterSeconds()).toBe(30)
    process.env.VAULT_RECOVERY_COOLDOWN_MS = '4500'
    expect(resolveEncryptionRetryAfterSeconds()).toBe(5)
  })

  it('uses the cooldown under a selected KMS driver', () => {
    process.env.OM_KMS_DRIVER = 'open-mercato/vault'
    expect(resolveEncryptionRetryAfterSeconds()).toBe(30)
  })
})
