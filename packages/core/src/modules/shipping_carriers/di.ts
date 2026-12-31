import { defineProcessDiRegistrar, asScopedService } from '@open-mercato/shared/lib/di/process-registrar'
import { asFunction, asValue } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import type { CredentialsService } from '../integrations/lib/credentials-service'
import type { WebhookReferenceCache } from '../integrations/lib/untrusted-webhook-admission'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { CarrierShipment } from './data/entities'
import { createShippingCarrierService } from './lib/shipping-service'
import { createShippingCarriersPrivacyHandler } from './lib/privacy'

type Cradle = {
  em: EntityManager
  integrationCredentialsService: CredentialsService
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
      module: 'shipping_carriers',
      code: 'shipping_carriers.webhook_reference_cache_resolve_failed',
    })
    return null
  }
}

export function register(container: AppContainer) {
  container.register({
    shippingCarrierService: asScopedService((scopedContainer) => (asFunction(({ em, integrationCredentialsService }: Cradle) =>
      createShippingCarrierService({
        em,
        integrationCredentialsService,
        cache: resolveOptionalCache(scopedContainer),
      }),
    ).scoped().proxy()).resolve(scopedContainer)),
    shippingCarriersPrivacyHandler: asScopedService(() => createShippingCarriersPrivacyHandler()),
    CarrierShipment: asValue(CarrierShipment),
  })
}

defineProcessDiRegistrar(register)
