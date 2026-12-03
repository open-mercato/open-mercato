import {
  clearRegisteredIntegrations,
  registerBundle,
  registerIntegration,
} from '@open-mercato/shared/modules/integrations/types'
import {
  clearPaymentGatewayDescriptors,
  registerPaymentGatewayDescriptor,
} from '@open-mercato/shared/modules/payment_gateways/types'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { CredentialsEncryptionUnavailableError } from '../../../integrations/lib/credentials-service'
import { createPaymentGatewayDescriptorService } from '../descriptor-service'

const enabledState = {
  isEnabled: true,
  apiVersion: null,
  reauthRequired: false,
  lastHealthStatus: null,
  lastHealthCheckedAt: null,
  lastHealthLatencyMs: null,
  enabledAt: null,
}

function registerGateway(providerKey: string) {
  registerIntegration({
    id: `gateway_${providerKey}`,
    title: providerKey,
    hub: 'payment_gateways',
    providerKey,
  })
  registerPaymentGatewayDescriptor({ providerKey, label: providerKey })
}

describe('createPaymentGatewayDescriptorService', () => {
  const scope = {
    organizationId: 'org_test',
    tenantId: 'tenant_test',
  }

  beforeEach(() => {
    clearRegisteredIntegrations()
    clearPaymentGatewayDescriptors()
  })

  afterEach(() => {
    clearRegisteredIntegrations()
    clearPaymentGatewayDescriptors()
  })

  it('marks unmanaged descriptors as configured by default', async () => {
    registerPaymentGatewayDescriptor({
      providerKey: 'mock',
      label: 'Mock Gateway',
    })

    const service = createPaymentGatewayDescriptorService({
      integrationCredentialsService: {
        resolve: jest.fn(async () => null),
      } as never,
      integrationStateService: {
        resolveState: jest.fn(async () => ({
          isEnabled: false,
          apiVersion: null,
          reauthRequired: false,
          lastHealthStatus: null,
          lastHealthCheckedAt: null,
          lastHealthLatencyMs: null,
          enabledAt: null,
        })),
      } as never,
    })

    await expect(service.getResolved('mock', scope)).resolves.toMatchObject({
      providerKey: 'mock',
      integrationId: null,
      requiresConfiguration: false,
      isConfigured: true,
      configurationStatus: 'unmanaged',
    })
  })

  it('marks integration-backed descriptors as unconfigured when credentials are missing', async () => {
    registerIntegration({
      id: 'gateway_stripe',
      title: 'Stripe',
      hub: 'payment_gateways',
      providerKey: 'stripe',
    })
    registerPaymentGatewayDescriptor({
      providerKey: 'stripe',
      label: 'Stripe',
    })

    const service = createPaymentGatewayDescriptorService({
      integrationCredentialsService: {
        resolve: jest.fn(async () => null),
      } as never,
      integrationStateService: {
        resolveState: jest.fn(async () => ({
          isEnabled: true,
          apiVersion: null,
          reauthRequired: false,
          lastHealthStatus: null,
          lastHealthCheckedAt: null,
          lastHealthLatencyMs: null,
          enabledAt: null,
        })),
      } as never,
    })

    await expect(service.getResolved('stripe', scope)).resolves.toMatchObject({
      providerKey: 'stripe',
      integrationId: 'gateway_stripe',
      requiresConfiguration: true,
      isConfigured: false,
      configurationStatus: 'missing_credentials',
    })
  })

  it('keeps a credential-free integration available without persisted credentials or state', async () => {
    registerBundle({
      id: 'example_bundle',
      title: 'Example bundle',
      description: 'Credential-free test bundle',
      credentials: { fields: [] },
    })
    registerIntegration({
      id: 'example_mock_payment',
      title: 'Example mock payment',
      hub: 'payment_gateways',
      providerKey: 'mock',
      bundleId: 'example_bundle',
    })
    registerPaymentGatewayDescriptor({
      providerKey: 'mock',
      label: 'Mock Gateway',
    })

    const resolveCredentials = jest.fn(async () => null)
    const resolveState = jest.fn(async () => ({
      isEnabled: false,
      apiVersion: null,
      reauthRequired: false,
      lastHealthStatus: null,
      lastHealthCheckedAt: null,
      lastHealthLatencyMs: null,
      enabledAt: null,
    }))
    const service = createPaymentGatewayDescriptorService({
      integrationCredentialsService: { resolve: resolveCredentials } as never,
      integrationStateService: { resolveState } as never,
    })

    await expect(service.getResolved('mock', scope)).resolves.toMatchObject({
      providerKey: 'mock',
      integrationId: 'example_mock_payment',
      requiresConfiguration: false,
      isConfigured: true,
      configurationStatus: 'unmanaged',
    })
    expect(resolveCredentials).not.toHaveBeenCalled()
    expect(resolveState).not.toHaveBeenCalled()
  })

  it('marks integration-backed descriptors as disabled until the integration is enabled', async () => {
    registerIntegration({
      id: 'gateway_stripe',
      title: 'Stripe',
      hub: 'payment_gateways',
      providerKey: 'stripe',
    })
    registerPaymentGatewayDescriptor({
      providerKey: 'stripe',
      label: 'Stripe',
    })

    const service = createPaymentGatewayDescriptorService({
      integrationCredentialsService: {
        resolve: jest.fn(async () => ({ secretKey: 'sk_test_123' })),
      } as never,
      integrationStateService: {
        resolveState: jest.fn(async () => ({
          isEnabled: false,
          apiVersion: null,
          reauthRequired: false,
          lastHealthStatus: null,
          lastHealthCheckedAt: null,
          lastHealthLatencyMs: null,
          enabledAt: null,
        })),
      } as never,
    })

    await expect(service.getResolved('stripe', scope)).resolves.toMatchObject({
      providerKey: 'stripe',
      integrationId: 'gateway_stripe',
      requiresConfiguration: true,
      isConfigured: false,
      configurationStatus: 'disabled',
    })
  })

  it('marks integration-backed descriptors as configured when credentials exist and the integration is enabled', async () => {
    registerIntegration({
      id: 'gateway_stripe',
      title: 'Stripe',
      hub: 'payment_gateways',
      providerKey: 'stripe',
    })
    registerPaymentGatewayDescriptor({
      providerKey: 'stripe',
      label: 'Stripe',
    })

    const service = createPaymentGatewayDescriptorService({
      integrationCredentialsService: {
        resolve: jest.fn(async () => ({ secretKey: 'sk_test_123' })),
      } as never,
      integrationStateService: {
        resolveState: jest.fn(async () => ({
          isEnabled: true,
          apiVersion: '2025-02-24.acacia',
          reauthRequired: false,
          lastHealthStatus: 'healthy',
          lastHealthCheckedAt: null,
          lastHealthLatencyMs: null,
          enabledAt: null,
        })),
      } as never,
    })

    await expect(service.getResolved('stripe', scope)).resolves.toMatchObject({
      providerKey: 'stripe',
      integrationId: 'gateway_stripe',
      requiresConfiguration: true,
      isConfigured: true,
      configurationStatus: 'configured',
    })
  })

  it.each(['undecryptable', 'sealed-while-disabled'] as const)(
    'lists a gateway whose stored credentials are %s as missing credentials without failing the others',
    async (reason) => {
      registerGateway('stripe')
      registerGateway('autopay')
      const service = createPaymentGatewayDescriptorService({
        integrationCredentialsService: {
          resolve: jest.fn(async (integrationId: string) => {
            if (integrationId === 'gateway_stripe') {
              throw new CredentialsEncryptionUnavailableError(scope.tenantId, reason)
            }
            return { secretKey: 'sk_test_123' }
          }),
        } as never,
        integrationStateService: { resolveState: jest.fn(async () => enabledState) } as never,
      })

      const items = await service.listResolved(scope)

      expect(items).toEqual(expect.arrayContaining([
        expect.objectContaining({ providerKey: 'stripe', isConfigured: false, configurationStatus: 'missing_credentials' }),
        expect.objectContaining({ providerKey: 'autopay', isConfigured: true, configurationStatus: 'configured' }),
      ]))
      await expect(service.getResolved('stripe', scope)).resolves.toMatchObject({
        integrationId: 'gateway_stripe',
        requiresConfiguration: true,
        isConfigured: false,
        configurationStatus: 'missing_credentials',
      })
    },
  )

  it('raises a 503 when the tenant key is temporarily unavailable instead of reporting missing credentials', async () => {
    registerGateway('stripe')
    const outage = new CredentialsEncryptionUnavailableError(scope.tenantId, 'no-dek')
    const service = createPaymentGatewayDescriptorService({
      integrationCredentialsService: { resolve: jest.fn(async () => { throw outage }) } as never,
      integrationStateService: { resolveState: jest.fn(async () => enabledState) } as never,
    })

    for (const attempt of [service.getResolved('stripe', scope), service.listResolved(scope)]) {
      await expect(attempt).rejects.toMatchObject<Partial<CrudHttpError>>({
        status: 503,
        body: {
          code: 'payment_gateway_credentials_unavailable',
          error: 'Payment gateway credentials are temporarily unavailable. Try again in a moment.',
        },
        cause: outage,
      })
    }
  })

  it('rethrows credential read failures that are not encryption-availability errors', async () => {
    registerGateway('stripe')
    const service = createPaymentGatewayDescriptorService({
      integrationCredentialsService: { resolve: jest.fn(async () => { throw new Error('database down') }) } as never,
      integrationStateService: { resolveState: jest.fn(async () => enabledState) } as never,
    })

    await expect(service.getResolved('stripe', scope)).rejects.toThrow('database down')
  })
})
