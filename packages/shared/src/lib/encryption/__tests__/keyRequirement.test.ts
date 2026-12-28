import { KmsDriverError, resetKmsDriverStateForTests } from '../kms-driver'
import { createKmsService, NoopKmsService, resetKmsServiceForTests } from '../kms'
import {
  DEV_SERVER_CHILD_ENV,
  TenantEncryptionKeyMissingError,
  assertTenantEncryptionKeyConfigured,
  isTenantEncryptionKeyMissingError,
  refuseNoopKmsInProduction,
  resetTenantEncryptionKeyRequirementLogsForTests,
} from '../keyRequirement'

jest.mock('../../logger', () => {
  const logger: Record<string, unknown> = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  logger.child = () => logger
  return { createLogger: () => logger }
})

type MockLogger = { warn: jest.Mock }
const mockLogger = (jest.requireMock('../../logger') as { createLogger: () => MockLogger }).createLogger()

const KEY_ENV_NAMES = [
  'TENANT_DATA_ENCRYPTION',
  'TENANT_DATA_ENCRYPTION_KEY',
  'TENANT_DATA_ENCRYPTION_FALLBACK_KEY',
  'VAULT_ADDR',
  'VAULT_TOKEN',
  'VAULT_TOKEN_FILE',
  'OM_KMS_DRIVER',
  'NEXT_PHASE',
  'ALLOW_DERIVED_KMS_FALLBACK',
  DEV_SERVER_CHILD_ENV,
]

const savedEnv = { ...process.env }

function setEnv(values: Record<string, string>): void {
  for (const name of KEY_ENV_NAMES) delete process.env[name]
  Object.assign(process.env, values)
}

beforeEach(() => {
  jest.clearAllMocks()
  resetKmsServiceForTests()
  resetKmsDriverStateForTests()
  resetTenantEncryptionKeyRequirementLogsForTests()
})

afterAll(() => {
  process.env = savedEnv
  resetKmsServiceForTests()
})

describe('assertTenantEncryptionKeyConfigured', () => {
  it('refuses a production process with encryption on and no key source', () => {
    expect(() => assertTenantEncryptionKeyConfigured({ NODE_ENV: 'production' })).toThrow(TenantEncryptionKeyMissingError)
  })

  it('names the variables that fix it and the explicit opt-out', () => {
    let caught: unknown
    try {
      assertTenantEncryptionKeyConfigured({ NODE_ENV: 'production', TENANT_DATA_ENCRYPTION: 'yes' })
    } catch (error) {
      caught = error
    }
    expect(isTenantEncryptionKeyMissingError(caught)).toBe(true)
    const message = (caught as Error).message
    expect(message).toContain('TENANT_DATA_ENCRYPTION_KEY')
    expect(message).toContain('VAULT_ADDR')
    expect(message).toContain('TENANT_DATA_ENCRYPTION=no')
    expect(message).toContain('OM_KMS_DRIVER')
  })

  it('refuses when VAULT_ADDR is set without a token and no tenant key exists', () => {
    expect(() => assertTenantEncryptionKeyConfigured({ NODE_ENV: 'production', VAULT_ADDR: 'https://vault.test' }))
      .toThrow(TenantEncryptionKeyMissingError)
  })

  it.each([
    ['a tenant key', { TENANT_DATA_ENCRYPTION_KEY: 'tenant-key-value' }],
    ['a fallback key', { TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'fallback-key-value' }],
    ['Vault with a token', { VAULT_ADDR: 'https://vault.test', VAULT_TOKEN: 'vault-token' }],
    ['Vault with a token file', { VAULT_ADDR: 'https://vault.test', VAULT_TOKEN_FILE: '/run/secrets/vault' }],
    ['a selected KMS driver', { OM_KMS_DRIVER: 'acme/kms' }],
  ])('accepts production with %s', (_label, extra) => {
    expect(() => assertTenantEncryptionKeyConfigured({ NODE_ENV: 'production', ...extra })).not.toThrow()
  })

  it('treats a quoted empty key as missing', () => {
    expect(() => assertTenantEncryptionKeyConfigured({ NODE_ENV: 'production', TENANT_DATA_ENCRYPTION_KEY: '""' }))
      .toThrow(TenantEncryptionKeyMissingError)
  })

  it('rejects a blank driver selector before starting in production', () => {
    expect(() => assertTenantEncryptionKeyConfigured({ NODE_ENV: 'production', OM_KMS_DRIVER: '' }))
      .toThrow(KmsDriverError)
  })

  it('starts with TENANT_DATA_ENCRYPTION=no and logs once that encryption is off', () => {
    const env = { NODE_ENV: 'production', TENANT_DATA_ENCRYPTION: 'no' }
    expect(() => assertTenantEncryptionKeyConfigured(env)).not.toThrow()
    expect(() => assertTenantEncryptionKeyConfigured(env)).not.toThrow()
    expect(mockLogger.warn).toHaveBeenCalledTimes(1)
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('Tenant data encryption is off'))
  })

  it.each([
    ['development', { NODE_ENV: 'development' }],
    ['test', { NODE_ENV: 'test' }],
    ['an unset NODE_ENV', {}],
    ['next build', { NODE_ENV: 'production', NEXT_PHASE: 'phase-production-build' }],
  ])('keeps the warning-only behaviour in %s', (_label, env) => {
    expect(() => assertTenantEncryptionKeyConfigured(env)).not.toThrow()
  })

  it('lets direct children of mercato server dev run with a warning', () => {
    const env = { NODE_ENV: 'production', [DEV_SERVER_CHILD_ENV]: '4242' }
    expect(() => assertTenantEncryptionKeyConfigured(env, 4242)).not.toThrow()
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('mercato server dev'))
  })

  it.each(['1', 'true', '4243'])('ignores a dev marker %s that does not name the parent process', (marker) => {
    const env = { NODE_ENV: 'production', [DEV_SERVER_CHILD_ENV]: marker }
    expect(() => assertTenantEncryptionKeyConfigured(env, 4242)).toThrow(TenantEncryptionKeyMissingError)
  })

  it('ignores the dev marker when the parent is pid 1 (an init process such as tini)', () => {
    const env = { NODE_ENV: 'production', [DEV_SERVER_CHILD_ENV]: '1' }
    expect(() => assertTenantEncryptionKeyConfigured(env, 1)).toThrow(TenantEncryptionKeyMissingError)
  })

  it('treats a Vault address made only of slashes as missing', () => {
    expect(() => assertTenantEncryptionKeyConfigured({ NODE_ENV: 'production', VAULT_ADDR: '/', VAULT_TOKEN: 'vault-token' }))
      .toThrow(TenantEncryptionKeyMissingError)
  })
})

describe('refuseNoopKmsInProduction', () => {
  it('throws only in production', () => {
    expect(() => refuseNoopKmsInProduction({ NODE_ENV: 'production' })).toThrow(TenantEncryptionKeyMissingError)
    expect(() => refuseNoopKmsInProduction({ NODE_ENV: 'development' })).not.toThrow()
  })
})

describe('isTenantEncryptionKeyMissingError', () => {
  it('recognises the brand and rejects other errors', () => {
    expect(isTenantEncryptionKeyMissingError(new TenantEncryptionKeyMissingError())).toBe(true)
    expect(isTenantEncryptionKeyMissingError(new Error('TenantEncryptionKeyMissingError'))).toBe(false)
    expect(isTenantEncryptionKeyMissingError(null)).toBe(false)
  })
})

describe('createKmsService without a key source', () => {
  const originalNodeEnv = process.env.NODE_ENV

  afterEach(() => {
    ;(process.env as Record<string, string | undefined>).NODE_ENV = originalNodeEnv
  })

  it('throws in production instead of returning the no-op KMS', () => {
    setEnv({ TENANT_DATA_ENCRYPTION: 'yes' })
    ;(process.env as Record<string, string | undefined>).NODE_ENV = 'production'
    expect(() => createKmsService()).toThrow(TenantEncryptionKeyMissingError)
  })

  it('throws in production when VAULT_ADDR has no token and no fallback key exists', () => {
    setEnv({ TENANT_DATA_ENCRYPTION: 'yes', VAULT_ADDR: 'https://vault.test' })
    ;(process.env as Record<string, string | undefined>).NODE_ENV = 'production'
    expect(() => createKmsService()).toThrow(TenantEncryptionKeyMissingError)
  })

  it('keeps returning the no-op KMS outside production', () => {
    setEnv({ TENANT_DATA_ENCRYPTION: 'yes' })
    ;(process.env as Record<string, string | undefined>).NODE_ENV = 'development'
    expect(createKmsService()).toBeInstanceOf(NoopKmsService)
  })

  it('rechecks the runtime when the implicit KMS was initialized before production startup', () => {
    setEnv({ TENANT_DATA_ENCRYPTION: 'yes' })
    ;(process.env as Record<string, string | undefined>).NODE_ENV = 'development'
    expect(createKmsService()).toBeInstanceOf(NoopKmsService)

    ;(process.env as Record<string, string | undefined>).NODE_ENV = 'production'
    expect(() => createKmsService()).toThrow(TenantEncryptionKeyMissingError)
  })

  it('returns the no-op KMS in production when encryption is explicitly off', () => {
    setEnv({ TENANT_DATA_ENCRYPTION: 'no' })
    ;(process.env as Record<string, string | undefined>).NODE_ENV = 'production'
    expect(createKmsService()).toBeInstanceOf(NoopKmsService)
  })

  it('returns the no-op KMS for a production-mode child of mercato server dev', () => {
    setEnv({ TENANT_DATA_ENCRYPTION: 'yes', [DEV_SERVER_CHILD_ENV]: String(process.ppid) })
    ;(process.env as Record<string, string | undefined>).NODE_ENV = 'production'
    expect(createKmsService()).toBeInstanceOf(NoopKmsService)
  })
})
