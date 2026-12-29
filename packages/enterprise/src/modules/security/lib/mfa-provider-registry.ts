import { mfaProviderSupportsAudience, type MfaProviderAudience, type MfaProviderSetup } from './mfa-provider-interface'

export class MfaProviderRegistry {
  private readonly providers = new Map<string, MfaProviderSetup>()

  register(provider: MfaProviderSetup): void {
    if (this.providers.has(provider.type)) {
      throw new Error(`MFA provider '${provider.type}' is already registered`)
    }
    this.providers.set(provider.type, provider)
  }

  get(type: string): MfaProviderSetup | undefined {
    return this.providers.get(type)
  }

  listAll(): MfaProviderSetup[] {
    return Array.from(this.providers.values())
  }

  listForAudience(audience: MfaProviderAudience): MfaProviderSetup[] {
    return this.listAll().filter((provider) => mfaProviderSupportsAudience(provider, audience))
  }

  listAvailable(allowedMethods?: string[] | null, audience?: MfaProviderAudience): MfaProviderSetup[] {
    const providers = audience ? this.listForAudience(audience) : this.listAll()
    if (!allowedMethods?.length) return providers
    return providers.filter((provider) => allowedMethods.includes(provider.type))
  }
}
