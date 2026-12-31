import { defineProcessDiRegistrar, asScopedService } from '@open-mercato/shared/lib/di/process-registrar'
import { asFunction, asValue } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import type { CredentialsService } from '../integrations/lib/credentials-service'
import type { IntegrationLogService } from '../integrations/lib/log-service'
import type { IntegrationStateService } from '../integrations/lib/state-service'
import type { WebhookReferenceCache } from '../integrations/lib/untrusted-webhook-admission'
import type { PaymentOrderTotalResolver } from '@open-mercato/shared/modules/payment_gateways/types'
import type { CurrencyPrecisionResolver } from '@open-mercato/shared/lib/currencyPrecision'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { GatewayTransaction, WebhookProcessedEvent } from './data/entities'
import { createPaymentGatewayDescriptorService } from './lib/descriptor-service'
import { createPaymentGatewayService } from './lib/gateway-service'
import { createPaymentGatewaysPrivacyHandler } from './lib/privacy'
import { isPaymentOrderTotalResolver } from './lib/order-amount-reconciliation'

type Cradle = {
  em: EntityManager
  integrationCredentialsService: CredentialsService
  integrationLogService: IntegrationLogService
  integrationStateService: IntegrationStateService
}

const ORDER_TOTAL_RESOLVER_NAME = 'paymentOrderTotalResolver'
const CURRENCY_PRECISION_SERVICE_NAME = 'currencyPrecisionService'

/**
 * The order-total resolver is owned by whichever module owns orders (`sales`
 * registers the default one). Its absence is the only supported reason to skip
 * amount reconciliation, so this only tolerates a missing registration: a
 * registered resolver that fails to build or does not satisfy the contract
 * throws instead of silently disabling the check.
 */
function resolveOrderTotalResolver(container: AppContainer, cradle: Cradle): PaymentOrderTotalResolver | null {
  if (!container.hasRegistration(ORDER_TOTAL_RESOLVER_NAME)) return null
  const candidate = (cradle as Cradle & { paymentOrderTotalResolver?: unknown })[ORDER_TOTAL_RESOLVER_NAME]
  if (!isPaymentOrderTotalResolver(candidate)) {
    throw new Error(`[internal] ${ORDER_TOTAL_RESOLVER_NAME} does not implement resolveOrderTotal`)
  }
  return candidate
}

function resolveCurrencyPrecisionResolver(container: AppContainer, cradle: Cradle): CurrencyPrecisionResolver | null {
  if (!container.hasRegistration(CURRENCY_PRECISION_SERVICE_NAME)) return null
  const candidate = (cradle as Cradle & { currencyPrecisionService?: CurrencyPrecisionResolver })[CURRENCY_PRECISION_SERVICE_NAME]
  return candidate ?? null
}

function resolveOptionalCache(container: AppContainer): WebhookReferenceCache | null {
  if (!container.hasRegistration('cache')) return null
  try {
    const candidate = container.resolve('cache', { allowUnregistered: true }) as Partial<WebhookReferenceCache> | null | undefined
    return candidate && typeof candidate.get === 'function' && typeof candidate.set === 'function'
      ? (candidate as WebhookReferenceCache)
      : null
  } catch (error) {
    reportTelemetryError(error, {
      module: 'payment_gateways',
      code: 'payment_gateways.webhook_reference_cache_resolve_failed',
    })
    return null
  }
}

export function register(container: AppContainer) {
  container.register({
    paymentGatewayService: asScopedService((container) => (asFunction((cradle: Cradle) =>
      createPaymentGatewayService({
        em: cradle.em,
        integrationCredentialsService: cradle.integrationCredentialsService,
        integrationLogService: cradle.integrationLogService,
        integrationStateService: cradle.integrationStateService,
        paymentOrderTotalResolver: resolveOrderTotalResolver(container, cradle),
        currencyPrecisionResolver: resolveCurrencyPrecisionResolver(container, cradle),
        cache: resolveOptionalCache(container),
      }),
    ).scoped().proxy()).resolve(container)),
    paymentGatewayDescriptorService: asFunction(({ integrationCredentialsService, integrationStateService }: Cradle) =>
      createPaymentGatewayDescriptorService({ integrationCredentialsService, integrationStateService }),
    ).scoped().proxy(),
    paymentGatewaysPrivacyHandler: asScopedService(() => createPaymentGatewaysPrivacyHandler()),

    GatewayTransaction: asValue(GatewayTransaction),
    WebhookProcessedEvent: asValue(WebhookProcessedEvent),
  })
}

defineProcessDiRegistrar(register)
