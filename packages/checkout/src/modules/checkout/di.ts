import { defineProcessDiRegistrar, asScopedService } from '@open-mercato/shared/lib/di/process-registrar'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import {
  createCheckoutPrivacyHandler,
  createCheckoutSessionPrivacyHandler,
  type CheckoutPrivacyModuleConfigServiceLike,
  type PaymentGatewayPrivacyServiceLike,
} from './lib/privacy'

export function register(container: AppContainer): void {
  container.register({
    checkoutPrivacyHandler: asScopedService((scope) =>
      createCheckoutPrivacyHandler({
        em: scope.resolve<EntityManager>('em'),
        paymentGatewayService:
          scope.resolve<PaymentGatewayPrivacyServiceLike>('paymentGatewayService', { allowUnregistered: true }) ?? null,
        moduleConfigService:
          scope.resolve<CheckoutPrivacyModuleConfigServiceLike>('moduleConfigService', { allowUnregistered: true }) ?? null,
      }),
    ),
    checkoutSessionPrivacyHandler: asScopedService((scope) =>
      createCheckoutSessionPrivacyHandler({ em: scope.resolve<EntityManager>('em') }),
    ),
  })
}

export default { register }

defineProcessDiRegistrar(register)
