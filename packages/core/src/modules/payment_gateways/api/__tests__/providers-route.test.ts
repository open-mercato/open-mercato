/** @jest-environment node */
import {
  clearRegisteredIntegrations,
  registerIntegration,
} from '@open-mercato/shared/modules/integrations/types'
import {
  clearPaymentGatewayDescriptors,
  registerPaymentGatewayDescriptor,
} from '@open-mercato/shared/modules/payment_gateways/types'
import { CredentialsEncryptionUnavailableError } from '../../../integrations/lib/credentials-service'
import { createPaymentGatewayDescriptorService } from '../../lib/descriptor-service'
import { GET as listProviders } from '../providers/route'
import { GET as getProvider } from '../providers/[providerKey]/route'

const mockResolveCredentials = jest.fn()
const mockGetAuth = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => {
      if (token !== 'paymentGatewayDescriptorService') throw new Error(`[internal] unexpected dependency ${token}`)
      return createPaymentGatewayDescriptorService({
        integrationCredentialsService: { resolve: mockResolveCredentials } as never,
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
    },
  })),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuth(...args),
}))

const KEY_OUTAGE_BODY = {
  code: 'payment_gateway_credentials_unavailable',
  error: 'Payment gateway credentials are temporarily unavailable. Try again in a moment.',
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

function failCredentialsFor(integrationId: string, error: Error) {
  mockResolveCredentials.mockImplementation(async (requestedId: string) => {
    if (requestedId === integrationId) throw error
    return { secretKey: 'sk_test_123' }
  })
}

const listRequest = () => new Request('http://localhost/api/payment_gateways/providers')
const detailRequest = (providerKey: string) => new Request(`http://localhost/api/payment_gateways/providers/${providerKey}`)

describe('payment gateway provider routes with unreadable credentials', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    clearRegisteredIntegrations()
    clearPaymentGatewayDescriptors()
    registerGateway('stripe')
    registerGateway('autopay')
    mockGetAuth.mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
  })

  afterEach(() => {
    clearRegisteredIntegrations()
    clearPaymentGatewayDescriptors()
  })

  it('keeps listing every provider when one has credentials no key opens', async () => {
    failCredentialsFor('gateway_stripe', new CredentialsEncryptionUnavailableError('tenant-1', 'undecryptable'))

    const response = await listProviders(listRequest())

    expect(response.status).toBe(200)
    const body = await response.json() as { items: Array<{ providerKey: string; configurationStatus: string }> }
    expect(body.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ providerKey: 'stripe', isConfigured: false, configurationStatus: 'missing_credentials' }),
      expect.objectContaining({ providerKey: 'autopay', isConfigured: true, configurationStatus: 'configured' }),
    ]))
  })

  it('reports a single provider with credentials no key opens as missing credentials', async () => {
    failCredentialsFor('gateway_stripe', new CredentialsEncryptionUnavailableError('tenant-1', 'undecryptable'))

    const response = await getProvider(detailRequest('stripe'), { params: { providerKey: 'stripe' } })

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      providerKey: 'stripe',
      isConfigured: false,
      configurationStatus: 'missing_credentials',
    })
  })

  it('answers 503 from the list while the tenant key is temporarily unavailable', async () => {
    failCredentialsFor('gateway_stripe', new CredentialsEncryptionUnavailableError('tenant-1', 'no-dek'))

    const response = await listProviders(listRequest())

    expect(response.status).toBe(503)
    await expect(response.json()).resolves.toEqual(KEY_OUTAGE_BODY)
  })

  it('answers 503 for a single provider while the tenant key is temporarily unavailable', async () => {
    failCredentialsFor('gateway_stripe', new CredentialsEncryptionUnavailableError('tenant-1', 'no-dek'))

    const response = await getProvider(detailRequest('stripe'), { params: { providerKey: 'stripe' } })

    expect(response.status).toBe(503)
    await expect(response.json()).resolves.toEqual(KEY_OUTAGE_BODY)
  })

  it('does not swallow unrelated failures', async () => {
    failCredentialsFor('gateway_stripe', new Error('database down'))

    await expect(listProviders(listRequest())).rejects.toThrow('database down')
    await expect(getProvider(detailRequest('stripe'), { params: { providerKey: 'stripe' } })).rejects.toThrow('database down')
  })
})
