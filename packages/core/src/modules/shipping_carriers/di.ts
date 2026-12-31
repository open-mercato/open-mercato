import { defineProcessDiRegistrar, asScopedService } from '@open-mercato/shared/lib/di/process-registrar'
import { asFunction, asValue } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import type { CredentialsService } from '../integrations/lib/credentials-service'
import type { WebhookReferenceCache } from '../integrations/lib/untrusted-webhook-admission'
import { CarrierShipment } from './data/entities'
import { createShippingCarrierService } from './lib/shipping-service'
import { createShippingCarriersPrivacyHandler } from './lib/privacy'

type Cradle = {
  em: EntityManager
  integrationCredentialsService: CredentialsService
}

function resolveOptionalCache(container: AppContainer): WebhookReferenceCache | null {
  if (!container.hasRegistration('cache')) return null
  const candidate = container.resolve('cache', { allowUnregistered: true }) as Partial<WebhookReferenceCache> | null | undefined
  return candidate && typeof candidate.get === 'function' && typeof candidate.set === 'function'
    ? (candidate as WebhookReferenceCache)
    : null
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
