import { MfaProviderRegistry } from '../mfa-provider-registry'
import { createMfaProviderSetup } from '../mfa-provider-interface'
import { TotpProvider } from '../providers/TotpProvider'
import { PasskeyProvider } from '../providers/PasskeyProvider'
import { OtpEmailProvider } from '../providers/OtpEmailProvider'
import { defaultSecurityModuleConfig } from '../security-config'
import { createDefaultMfaProviders } from '../../security.mfa-providers'

const TEST_SETUP_TOKEN_SECRET = 'test-mfa-setup-secret'

describe('MfaProviderRegistry', () => {
  test('registers built-in providers and resolves them by type', () => {
    const registry = new MfaProviderRegistry()
    registry.register(new TotpProvider(defaultSecurityModuleConfig, TEST_SETUP_TOKEN_SECRET))
    registry.register(new PasskeyProvider(defaultSecurityModuleConfig, TEST_SETUP_TOKEN_SECRET))
    registry.register(new OtpEmailProvider())

    expect(registry.get('totp')?.label).toBe('Authenticator App')
    expect(registry.get('passkey')?.label).toBe('Passkey')
    expect(registry.get('otp_email')?.label).toBe('Email OTP')
  })

  test('prevents duplicate provider types', () => {
    const registry = new MfaProviderRegistry()
    registry.register(new TotpProvider(defaultSecurityModuleConfig, TEST_SETUP_TOKEN_SECRET))

    expect(() => registry.register(new TotpProvider(defaultSecurityModuleConfig, TEST_SETUP_TOKEN_SECRET))).toThrow("MFA provider 'totp' is already registered")
  })

  test('filters providers by allowed method list', () => {
    const registry = new MfaProviderRegistry()
    registry.register(new TotpProvider(defaultSecurityModuleConfig, TEST_SETUP_TOKEN_SECRET))
    registry.register(new PasskeyProvider(defaultSecurityModuleConfig, TEST_SETUP_TOKEN_SECRET))
    registry.register(new OtpEmailProvider())

    const available = registry.listAvailable(['passkey', 'otp_email'])
    expect(available.map((provider) => provider.type).sort()).toEqual(['otp_email', 'passkey'])
  })

  test('lists providers by audience, treating an absent declaration as both audiences', () => {
    const registry = new MfaProviderRegistry()
    registry.register(new TotpProvider(defaultSecurityModuleConfig, TEST_SETUP_TOKEN_SECRET))
    registry.register({ ...createMfaProviderSetup(new OtpEmailProvider()), audiences: ['backoffice'] })

    expect(registry.listForAudience('portal').map((provider) => provider.type)).toEqual(['totp'])
    expect(registry.listForAudience('backoffice').map((provider) => provider.type).sort()).toEqual(['otp_email', 'totp'])
  })

  test('built-in providers declare their audiences and portal listings exclude otp_email', () => {
    const registry = new MfaProviderRegistry()
    for (const provider of createDefaultMfaProviders(defaultSecurityModuleConfig, TEST_SETUP_TOKEN_SECRET)) {
      registry.register(provider)
    }

    expect(registry.get('totp')?.audiences).toEqual(['backoffice', 'portal'])
    expect(registry.get('passkey')?.audiences).toEqual(['backoffice', 'portal'])
    expect(registry.get('otp_email')?.audiences).toEqual(['backoffice'])
    expect(registry.listForAudience('portal').map((provider) => provider.type)).toEqual(['totp', 'passkey'])
    expect(registry.listAvailable(null, 'portal').map((provider) => provider.type)).toEqual(['totp', 'passkey'])
    expect(registry.listAvailable(['otp_email', 'passkey'], 'portal').map((provider) => provider.type)).toEqual(['passkey'])
    expect(registry.listAvailable(null, 'backoffice').map((provider) => provider.type)).toEqual(['totp', 'passkey', 'otp_email'])
    expect(registry.listAvailable(null).map((provider) => provider.type)).toEqual(['totp', 'passkey', 'otp_email'])
  })
})
