import {
  getAllIntegrations,
  resolveIntegrationCredentialsSchema,
  type IntegrationScope,
} from '@open-mercato/shared/modules/integrations/types'
import {
  getPaymentGatewayDescriptor,
  listPaymentGatewayDescriptors,
  type PaymentGatewayDescriptor,
} from '@open-mercato/shared/modules/payment_gateways/types'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  isCredentialsEncryptionUnavailableError,
  type CredentialsService,
} from '../../integrations/lib/credentials-service'
import type { IntegrationStateService } from '../../integrations/lib/state-service'
import { resolvePaymentGatewayTranslator } from './order-amount-reconciliation'

export type PaymentGatewayConfigurationStatus =
  | 'configured'
  | 'missing_credentials'
  | 'disabled'
  | 'unmanaged'

export type ResolvedPaymentGatewayDescriptor = PaymentGatewayDescriptor & {
  integrationId: string | null
  requiresConfiguration: boolean
  isConfigured: boolean
  configurationStatus: PaymentGatewayConfigurationStatus
}

export type PaymentGatewayDescriptorService = ReturnType<typeof createPaymentGatewayDescriptorService>

type Deps = {
  integrationCredentialsService: CredentialsService
  integrationStateService: IntegrationStateService
}

function findGatewayIntegration(providerKey: string) {
  return getAllIntegrations().find(
    (integration) => integration.hub === 'payment_gateways' && integration.providerKey === providerKey,
  )
}

async function resolveReadableCredentials(
  integrationId: string,
  scope: IntegrationScope,
  deps: Deps,
): Promise<Record<string, unknown> | null> {
  try {
    return await deps.integrationCredentialsService.resolve(integrationId, scope)
  } catch (error: unknown) {
    if (!isCredentialsEncryptionUnavailableError(error)) throw error
    if (error.reason !== 'no-dek') return null
    const translate = await resolvePaymentGatewayTranslator()
    throw new CrudHttpError(503, {
      code: 'payment_gateway_credentials_unavailable',
      error: translate(
        'payment_gateways.errors.credentialsTemporarilyUnavailable',
        'Payment gateway credentials are temporarily unavailable. Try again in a moment.',
      ),
    }, { cause: error })
  }
}

async function resolveDescriptor(
  descriptor: PaymentGatewayDescriptor,
  scope: IntegrationScope,
  deps: Deps,
): Promise<ResolvedPaymentGatewayDescriptor> {
  const integration = findGatewayIntegration(descriptor.providerKey)
  if (!integration) {
    return {
      ...descriptor,
      integrationId: null,
      requiresConfiguration: false,
      isConfigured: true,
      configurationStatus: 'unmanaged',
    }
  }

  const credentialsSchema = resolveIntegrationCredentialsSchema(integration.id)
  if (credentialsSchema?.fields.length === 0) {
    return {
      ...descriptor,
      integrationId: integration.id,
      requiresConfiguration: false,
      isConfigured: true,
      configurationStatus: 'unmanaged',
    }
  }

  const [credentials, state] = await Promise.all([
    resolveReadableCredentials(integration.id, scope, deps),
    deps.integrationStateService.resolveState(integration.id, scope),
  ])

  if (!credentials) {
    return {
      ...descriptor,
      integrationId: integration.id,
      requiresConfiguration: true,
      isConfigured: false,
      configurationStatus: 'missing_credentials',
    }
  }

  if (!state.isEnabled) {
    return {
      ...descriptor,
      integrationId: integration.id,
      requiresConfiguration: true,
      isConfigured: false,
      configurationStatus: 'disabled',
    }
  }

  return {
    ...descriptor,
    integrationId: integration.id,
    requiresConfiguration: true,
    isConfigured: true,
    configurationStatus: 'configured',
  }
}

export function createPaymentGatewayDescriptorService(deps: Deps) {
  return {
    list(): PaymentGatewayDescriptor[] {
      return listPaymentGatewayDescriptors()
    },

    get(providerKey: string): PaymentGatewayDescriptor | null {
      return getPaymentGatewayDescriptor(providerKey) ?? null
    },

    async listResolved(scope: IntegrationScope): Promise<ResolvedPaymentGatewayDescriptor[]> {
      return Promise.all(
        listPaymentGatewayDescriptors().map((descriptor) => resolveDescriptor(descriptor, scope, deps)),
      )
    },

    async getResolved(providerKey: string, scope: IntegrationScope): Promise<ResolvedPaymentGatewayDescriptor | null> {
      const descriptor = getPaymentGatewayDescriptor(providerKey)
      if (!descriptor) return null
      return resolveDescriptor(descriptor, scope, deps)
    },
  }
}
