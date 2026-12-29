/** @jest-environment node */

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({ tenantId: 'tenant-1', orgId: 'org-1', sub: 'user-1' })),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: async () => 'org-1',
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    t: (key: string) => key,
    translate: (key: string, fallback?: string, params?: Record<string, string | number>) => {
      const template = fallback ?? key
      if (!params) return template
      return template.replace(/\{(\w+)\}/g, (match, name: string) =>
        Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
      )
    },
  }),
}))
jest.mock('@open-mercato/core/modules/integrations/events', () => ({ emitIntegrationsEvent: jest.fn() }))

import { asValue, createContainer } from 'awilix'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { clearRegisteredIntegrations, registerIntegration } from '@open-mercato/shared/modules/integrations/types'
import { registerMutationGuards } from '@open-mercato/shared/lib/crud/mutation-guard-store'
import { clearGatewayAdapters, clearPaymentGatewayDescriptors, clearWebhookHandlers } from '@open-mercato/shared/modules/payment_gateways/types'
import { MASKED_SECRET_VALUE } from '@open-mercato/core/modules/integrations/lib/credentials-masking'
import { PUT } from '@open-mercato/core/modules/integrations/api/[id]/credentials/route'
import { register } from '../di'
import { integration } from '../integration'

const validCredentials = {
  publishableKey: 'pk_test_123',
  secretKey: 'sk_test_123',
  webhookSecret: 'whsec_123',
}

const saveMock = jest.fn()
const resolveMock = jest.fn()

async function putStripeCredentials(
  credentials: Record<string, unknown>,
  unchangedSecretFields?: string[],
): Promise<Response> {
  return PUT(
    new Request('http://localhost/api/integrations/gateway_stripe/credentials', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ credentials, unchangedSecretFields }),
    }),
    { params: { id: 'gateway_stripe' } },
  )
}

describe('gateway_stripe credentials save validation (#13941)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    clearRegisteredIntegrations()
    registerIntegration(integration)
    registerMutationGuards([])
    resolveMock.mockResolvedValue(null)
    const container = createContainer()
    register(container)
    container.register({
      integrationCredentialsService: asValue({
        getSchema: () => integration.credentials,
        resolve: resolveMock,
        resolveUpdatedAt: async () => null,
        save: saveMock,
      }),
      rbacService: asValue({ getGrantedFeatures: async () => ['integrations.credentials.manage'] }),
    })
    jest.mocked(createRequestContainer).mockResolvedValue(container)
  })

  afterEach(() => {
    registerMutationGuards([])
    clearRegisteredIntegrations()
    clearGatewayAdapters()
    clearPaymentGatewayDescriptors()
    clearWebhookHandlers()
  })

  it.each([
    ['empty webhookSecret', { ...validCredentials, webhookSecret: '' }],
    ['whitespace webhookSecret', { ...validCredentials, webhookSecret: '   ' }],
    ['null webhookSecret', { ...validCredentials, webhookSecret: null }],
    ['single-field empty webhookSecret', { webhookSecret: '' }],
    ['omitted webhookSecret', { publishableKey: validCredentials.publishableKey, secretKey: validCredentials.secretKey }],
    ['empty secretKey', { ...validCredentials, secretKey: '' }],
    ['omitted secretKey', { publishableKey: validCredentials.publishableKey, webhookSecret: validCredentials.webhookSecret }],
    ['empty publishableKey', { ...validCredentials, publishableKey: '' }],
    ['omitted publishableKey', { secretKey: validCredentials.secretKey, webhookSecret: validCredentials.webhookSecret }],
  ])('rejects %s with 422 without persisting', async (_label, payload) => {
    const response = await putStripeCredentials(payload)
    expect(response.status).toBe(422)
    expect(saveMock).not.toHaveBeenCalled()
  })

  it('rejects empty webhookSecret even when listed in unchangedSecretFields', async () => {
    resolveMock.mockResolvedValue(validCredentials)
    const response = await putStripeCredentials(
      { ...validCredentials, webhookSecret: '' },
      ['webhookSecret'],
    )
    expect(response.status).toBe(422)
    const body = await response.json()
    expect(body.error).toBe('gateway_stripe.credentials.errors.requiredFields')
    expect(saveMock).not.toHaveBeenCalled()
  })

  it.each([
    ['no prior credentials', null],
    ['pre-saved empty webhookSecret', { ...validCredentials, webhookSecret: '' }],
    ['pre-saved whitespace webhookSecret', { ...validCredentials, webhookSecret: '   ' }],
  ])('rejects masked/unchanged webhookSecret when stored state has %s', async (_label, stored) => {
    resolveMock.mockResolvedValue(stored)

    const maskedRes = await putStripeCredentials({
      ...validCredentials,
      webhookSecret: MASKED_SECRET_VALUE,
    })
    expect(maskedRes.status).toBe(422)

    const unchangedRes = await putStripeCredentials(
      { publishableKey: validCredentials.publishableKey, secretKey: validCredentials.secretKey },
      ['webhookSecret'],
    )
    expect(unchangedRes.status).toBe(422)
    expect(saveMock).not.toHaveBeenCalled()
  })

  it('preserves stored secrets on partial masked and unchangedSecretFields updates', async () => {
    resolveMock.mockResolvedValue(validCredentials)

    const viaUnchanged = await putStripeCredentials(
      { publishableKey: 'pk_test_rotated' },
      ['secretKey', 'webhookSecret'],
    )
    expect(viaUnchanged.status).toBe(200)
    expect(saveMock).toHaveBeenLastCalledWith(
      'gateway_stripe',
      {
        publishableKey: 'pk_test_rotated',
        secretKey: 'sk_test_123',
        webhookSecret: 'whsec_123',
      },
      { organizationId: 'org-1', tenantId: 'tenant-1' },
    )

    const viaMask = await putStripeCredentials({
      publishableKey: 'pk_test_rotated_2',
      secretKey: MASKED_SECRET_VALUE,
      webhookSecret: MASKED_SECRET_VALUE,
    })
    expect(viaMask.status).toBe(200)
    expect(saveMock).toHaveBeenLastCalledWith(
      'gateway_stripe',
      {
        publishableKey: 'pk_test_rotated_2',
        secretKey: 'sk_test_123',
        webhookSecret: 'whsec_123',
      },
      { organizationId: 'org-1', tenantId: 'tenant-1' },
    )
  })

  it('saves complete trimmed Stripe credentials and still allows full clear with empty object', async () => {
    const saved = await putStripeCredentials({
      publishableKey: ' pk_test_123 ',
      secretKey: ' sk_test_123 ',
      webhookSecret: ' whsec_123 ',
    })
    expect(saved.status).toBe(200)
    expect(saveMock).toHaveBeenLastCalledWith(
      'gateway_stripe',
      validCredentials,
      { organizationId: 'org-1', tenantId: 'tenant-1' },
    )

    const cleared = await putStripeCredentials({})
    expect(cleared.status).toBe(200)
    expect(saveMock).toHaveBeenLastCalledWith(
      'gateway_stripe',
      {},
      { organizationId: 'org-1', tenantId: 'tenant-1' },
    )
  })
})
