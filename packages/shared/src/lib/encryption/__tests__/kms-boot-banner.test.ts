import {
  buildKmsBootBannerLines,
  createKmsService,
  describeKmsMode,
  resetKmsBootBannerForTests,
  writeKmsBootBanner,
  type KmsService,
} from '../kms'
import { runWithKmsWarningWriter } from '../kms-warning-presentation'
import { resetEncryptionUnavailablePolicyWarningForTests } from '../toggles'

jest.mock('../../logger', () => {
  const logger: Record<string, unknown> = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  }
  logger.child = () => logger
  return { createLogger: () => logger }
})

const ENV_KEYS = [
  'NODE_ENV',
  'TENANT_DATA_ENCRYPTION',
  'TENANT_DATA_ENCRYPTION_FALLBACK_KEY',
  'TENANT_DATA_ENCRYPTION_KEY',
  'ALLOW_DERIVED_KMS_FALLBACK',
  'VAULT_ADDR',
  'VAULT_TOKEN',
  'OM_KMS_DRIVER',
  'OM_ENCRYPTION_UNAVAILABLE_POLICY',
] as const
const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))

function restoreEnv(): void {
  for (const key of ENV_KEYS) {
    const value = saved[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

function clearKeySources(): void {
  for (const key of ENV_KEYS) {
    if (key !== 'NODE_ENV') delete process.env[key]
  }
  process.env.TENANT_DATA_ENCRYPTION = 'yes'
}

function captureBanner(kms: KmsService): string[][] {
  const printed: string[][] = []
  runWithKmsWarningWriter((lines) => { printed.push([...lines]) }, () => writeKmsBootBanner(kms))
  return printed
}

function bannerFor(configure: () => void): string[][] {
  clearKeySources()
  configure()
  const kms = createKmsService()
  process.env.NODE_ENV = 'development'
  return captureBanner(kms)
}

describe('KMS boot banner', () => {
  beforeEach(() => {
    resetKmsBootBannerForTests()
    resetEncryptionUnavailablePolicyWarningForTests()
  })

  afterEach(() => {
    restoreEnv()
    resetKmsBootBannerForTests()
  })

  it('names the env-key mode and the default reject policy', () => {
    const printed = bannerFor(() => { process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = 'unit-test-key' })
    expect(printed).toHaveLength(1)
    expect(printed[0][0]).toContain('KMS mode env-key')
    expect(printed[0].join('\n')).toContain('OM_ENCRYPTION_UNAVAILABLE_POLICY=reject')
  })

  it('names the vault mode and the plaintext policy', () => {
    const printed = bannerFor(() => {
      process.env.VAULT_ADDR = 'http://vault.invalid'
      process.env.VAULT_TOKEN = 'token'
      process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
    })
    expect(printed[0][0]).toContain('KMS mode vault')
    expect(printed[0][0]).not.toContain('env-fallback')
    expect(printed[0].join('\n')).toContain('OM_ENCRYPTION_UNAVAILABLE_POLICY=plaintext')
  })

  it('names the vault+env-fallback mode', () => {
    const printed = bannerFor(() => {
      process.env.VAULT_ADDR = 'http://vault.invalid'
      process.env.VAULT_TOKEN = 'token'
      process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = 'unit-test-key'
    })
    expect(printed[0][0]).toContain('KMS mode vault+env-fallback')
    expect(printed[0].join('\n')).toContain('OM_ENCRYPTION_UNAVAILABLE_POLICY=reject')
  })

  it('marks the env fallback key read-only in the vault+env-fallback mode and adds no plaintext line under reject', () => {
    const printed = bannerFor(() => {
      process.env.VAULT_ADDR = 'http://vault.invalid'
      process.env.VAULT_TOKEN = 'token'
      process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = 'unit-test-key'
    })
    const text = printed[0].join('\n')
    expect(text).toMatch(/env fallback key: read-only/i)
    expect(text).not.toMatch(/stored without encryption/i)
    expect(printed[0][printed[0].length - 1]).toContain('OM_ENCRYPTION_UNAVAILABLE_POLICY=reject')
  })

  it('discloses plaintext writes during a Vault outage in the vault+env-fallback mode under plaintext (D63)', () => {
    const printed = bannerFor(() => {
      process.env.VAULT_ADDR = 'http://vault.invalid'
      process.env.VAULT_TOKEN = 'token'
      process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = 'unit-test-key'
      process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
    })
    const text = printed[0].join('\n')
    expect(printed[0][0]).toContain('KMS mode vault+env-fallback')
    expect(text).toMatch(/env fallback key: read-only/i)
    expect(text).toContain('While Vault is unavailable, encrypted fields are stored without encryption')
    expect(text).toContain('OM_ENCRYPTION_UNAVAILABLE_POLICY=plaintext')
    expect(text).not.toContain('http://vault.invalid')
    expect(text).not.toContain('unit-test-key')
  })

  it('adds neither line outside the vault+env-fallback mode', () => {
    for (const mode of ['vault', 'env-key', 'custom'] as const) {
      const text = buildKmsBootBannerLines(mode, 'plaintext').join('\n')
      expect(text).not.toMatch(/read-only/i)
      expect(text).not.toMatch(/stored without encryption/i)
    }
  })

  it('keeps the missing-token configuration error for vault+env-fallback without the D63 line', () => {
    clearKeySources()
    process.env.VAULT_ADDR = 'http://vault.invalid'
    const lines = buildKmsBootBannerLines('vault+env-fallback', 'plaintext')
    expect(lines.join('\n')).toContain('VAULT_TOKEN is empty')
    expect(lines.join('\n')).not.toMatch(/stored without encryption/i)
  })

  it('keeps describeMode at vault+env-fallback', () => {
    clearKeySources()
    process.env.VAULT_ADDR = 'http://vault.invalid'
    process.env.VAULT_TOKEN = 'token'
    process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = 'unit-test-key'
    expect(describeKmsMode(createKmsService())).toBe('vault+env-fallback')
  })

  it('names the none mode with the remedy and no automatic recovery claim', () => {
    const printed = bannerFor(() => {})
    const text = printed[0].join('\n')
    expect(printed[0][0]).toContain('KMS mode none')
    expect(text).toContain('TENANT_DATA_ENCRYPTION_FALLBACK_KEY')
    expect(text).toContain('OM_ENCRYPTION_UNAVAILABLE_POLICY=reject')
    expect(text).not.toMatch(/resumes automatically/i)
  })

  it('names a selected driver and no policy', () => {
    clearKeySources()
    process.env.OM_KMS_DRIVER = 'open-mercato/vault'
    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
    process.env.NODE_ENV = 'development'
    const driverHandle: KmsService = {
      isHealthy: () => true,
      getTenantDek: async () => null,
      createTenantDek: async () => null,
    }
    expect(describeKmsMode(driverHandle)).toBe('driver:open-mercato/vault')
    const printed = captureBanner(driverHandle)
    expect(printed[0][0]).toContain('KMS mode driver:open-mercato/vault')
    expect(printed[0].join('\n')).not.toContain('OM_ENCRYPTION_UNAVAILABLE_POLICY=')
  })

  it('prints nothing while encryption is disabled', () => {
    const printed = bannerFor(() => { process.env.TENANT_DATA_ENCRYPTION = 'no' })
    expect(printed).toEqual([])
  })

  it('prints once per process, whichever entry point runs second', () => {
    const first = bannerFor(() => { process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = 'unit-test-key' })
    const second = captureBanner(createKmsService())
    expect(first).toHaveLength(1)
    expect(second).toEqual([])
  })

  it('stays silent under NODE_ENV=test', () => {
    clearKeySources()
    process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = 'unit-test-key'
    process.env.NODE_ENV = 'test'
    expect(captureBanner(createKmsService())).toEqual([])
  })

  it('reports custom for a KMS without describeMode', () => {
    clearKeySources()
    const custom: KmsService = { isHealthy: () => true, getTenantDek: async () => null, createTenantDek: async () => null }
    expect(describeKmsMode(custom)).toBe('custom')
    expect(buildKmsBootBannerLines('custom', 'reject')[1]).toContain('OM_ENCRYPTION_UNAVAILABLE_POLICY=reject')
  })
})
