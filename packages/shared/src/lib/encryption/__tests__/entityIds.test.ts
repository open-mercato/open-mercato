import { getEntityIds, registerEntityIds, resolveEntityIdFromMetadata } from '../entityIds'
import { getEntityFields, registerEntityFields } from '../entityFields'

describe('encryption bootstrap registries globalThis persistence', () => {
  afterEach(() => {
    delete (globalThis as Record<string, unknown>).__openMercatoEntityIds__
    delete (globalThis as Record<string, unknown>).__openMercatoEntityIdLookup__
    delete (globalThis as Record<string, unknown>).__openMercatoEntityFieldsRegistry__
    jest.resetModules()
  })

  it('shares registered entity IDs across duplicated module instances', async () => {
    registerEntityIds({
      onboarding: {
        onboarding_request: 'onboarding:onboarding_request',
      },
    })

    expect(getEntityIds()).toEqual({
      onboarding: {
        onboarding_request: 'onboarding:onboarding_request',
      },
    })

    jest.resetModules()
    const reloaded = await import('../entityIds')
    expect(reloaded.getEntityIds()).toEqual({
      onboarding: {
        onboarding_request: 'onboarding:onboarding_request',
      },
    })
    expect(
      reloaded.resolveEntityIdFromMetadata({
        className: 'OnboardingRequest',
        tableName: 'onboarding_requests',
      } as any),
    ).toBe('onboarding:onboarding_request')
  })

  it('invalidates the lookup cache when entity IDs are re-registered', () => {
    registerEntityIds({
      onboarding: {
        onboarding_request: 'onboarding:onboarding_request',
      },
    })
    expect(
      resolveEntityIdFromMetadata({
        className: 'OnboardingRequest',
        tableName: 'onboarding_requests',
      } as any),
    ).toBe('onboarding:onboarding_request')

    registerEntityIds({
      auth: {
        user: 'auth:user',
      },
    })
    expect(
      resolveEntityIdFromMetadata({
        className: 'OnboardingRequest',
        tableName: 'onboarding_requests',
      } as any),
    ).toBeNull()
    expect(
      resolveEntityIdFromMetadata({
        className: 'User',
        tableName: 'users',
      } as any),
    ).toBe('auth:user')
  })

  it('shares registered entity fields across duplicated module instances', async () => {
    registerEntityFields({
      onboarding_request: {
        email: 'email',
      },
    })

    expect(getEntityFields('onboarding_request')).toEqual({ email: 'email' })

    jest.resetModules()
    const reloaded = await import('../entityFields')
    expect(reloaded.getEntityFields('onboarding_request')).toEqual({ email: 'email' })
  })
})
