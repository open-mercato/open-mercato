import { describe, it, expect, beforeEach, afterEach } from '@jest/globals'
import {
  isOperatorEmailCredentials,
  matchesOperatorEmailSecret,
  registerSystemEmailProviderConfigResolver,
} from '../system-email-provider-config'

const REGISTRY_SYMBOL = Symbol.for(
  'open-mercato.communication-channels.system-email-provider-config',
)

type RegistryGlobal = typeof globalThis & {
  [REGISTRY_SYMBOL]?: Map<string, unknown>
}

describe('isOperatorEmailCredentials', () => {
  const originalEnv = process.env
  let savedRegistry: Array<[string, unknown]> = []

  beforeEach(() => {
    process.env = { ...originalEnv, EMAIL_FROM: 'noreply@operator.example' }
    const registry = (globalThis as RegistryGlobal)[REGISTRY_SYMBOL]
    savedRegistry = registry ? Array.from(registry.entries()) : []
    registry?.clear()
  })

  afterEach(() => {
    process.env = originalEnv
    const registry = (globalThis as RegistryGlobal)[REGISTRY_SYMBOL]
    if (registry) {
      registry.clear()
      for (const [key, value] of savedRegistry) {
        registry.set(key, value)
      }
    }
  })

  it('returns false when no system email provider config resolver is registered', () => {
    expect(isOperatorEmailCredentials('imap', { password: 'secret' })).toBe(false)
    expect(isOperatorEmailCredentials('gmail', { accessToken: 'tok' })).toBe(false)
  })

  it('detects matching operator API key for Resend and allows tenant-owned keys', () => {
    registerSystemEmailProviderConfigResolver({
      providerKey: 'resend',
      isConfigured: () => true,
      resolveCredentials: ({ fromAddress }) => ({
        apiKey: 're_operator_secret_key',
        fromAddress,
      }),
    })

    expect(
      isOperatorEmailCredentials('resend', {
        apiKey: 're_operator_secret_key',
        fromAddress: 'noreply@operator.example',
      }),
    ).toBe(true)
    expect(
      isOperatorEmailCredentials('resend', {
        apiKey: '  re_operator_secret_key  ',
        fromAddress: 'spoof@tenant.example',
      }),
    ).toBe(true)
    expect(
      isOperatorEmailCredentials('resend', {
        apiKey: 're_tenant_own_key',
        fromAddress: 'mail@tenant.example',
      }),
    ).toBe(false)
    expect(isOperatorEmailCredentials('resend', {})).toBe(false)
  })

  it('detects matching operator password for SMTP and allows tenant-owned passwords', () => {
    registerSystemEmailProviderConfigResolver({
      providerKey: 'smtp',
      isConfigured: () => true,
      resolveCredentials: ({ fromAddress }) => ({
        host: 'smtp.operator.example',
        port: 587,
        tls: 'starttls',
        user: 'operator',
        password: 'op-smtp-password',
        fromAddress,
      }),
    })

    expect(
      isOperatorEmailCredentials('smtp', {
        host: 'smtp.operator.example',
        port: 587,
        user: 'operator',
        password: 'op-smtp-password',
        fromAddress: 'noreply@operator.example',
      }),
    ).toBe(true)
    expect(
      isOperatorEmailCredentials('smtp', {
        host: 'smtp.tenant.example',
        port: 587,
        user: 'tenant',
        password: 'tenant-password',
        fromAddress: 'mail@tenant.example',
      }),
    ).toBe(false)
  })

  it('classifies ambient-auth providers like SES as operator credentials even with extra keys or missing env region', () => {
    registerSystemEmailProviderConfigResolver({
      providerKey: 'ses',
      isConfigured: () => false,
      resolveCredentials: ({ fromAddress }) => ({ fromAddress }),
      usesOperatorCredentials: () => true,
    })
    expect(
      isOperatorEmailCredentials('ses', {
        region: 'eu-west-1',
        fromAddress: 'mail@tenant.example',
        apiKey: 'dummy-extra-key',
      }),
    ).toBe(true)
  })

  it('returns false for unconfigured secret providers with empty credentials (no false positive)', () => {
    registerSystemEmailProviderConfigResolver({
      providerKey: 'resend',
      isConfigured: () => false,
      resolveCredentials: ({ fromAddress }) => ({ fromAddress }),
    })
    expect(isOperatorEmailCredentials('resend', {})).toBe(false)
  })

  it('compares normalized secrets in constant time with matchesOperatorEmailSecret', () => {
    expect(matchesOperatorEmailSecret('secret-value', 'secret-value')).toBe(true)
    expect(matchesOperatorEmailSecret('  secret-value  ', 'secret-value')).toBe(true)
    expect(matchesOperatorEmailSecret('short', 'much-longer-secret')).toBe(false)
    expect(matchesOperatorEmailSecret('', 'secret')).toBe(false)
    expect(matchesOperatorEmailSecret('secret', '')).toBe(false)
    expect(matchesOperatorEmailSecret(undefined, 'secret')).toBe(false)
  })

  it('distinguishes seeded system test channels from connected test channels', () => {
    registerSystemEmailProviderConfigResolver({
      providerKey: '__test_seed__',
      isConfigured: () => true,
      resolveCredentials: ({ fromAddress }) => ({ testSeed: true, fromAddress }),
    })

    expect(isOperatorEmailCredentials('__test_seed__', { testSeed: true })).toBe(true)
    expect(
      isOperatorEmailCredentials('__test_seed__', {
        username: 'user@test-seed.local',
        fromAddress: 'user@test-seed.local',
      }),
    ).toBe(false)
  })

  it('delegates to resolver.usesOperatorCredentials when provided', () => {
    registerSystemEmailProviderConfigResolver({
      providerKey: 'custom_mail',
      isConfigured: () => false,
      resolveCredentials: ({ fromAddress }) => ({ fromAddress }),
      usesOperatorCredentials: (creds) => creds.shared === true,
    })

    expect(isOperatorEmailCredentials('custom_mail', { shared: true })).toBe(true)
    expect(isOperatorEmailCredentials('custom_mail', { shared: false })).toBe(false)
  })
})
