import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { asScopedService, defineProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import { createMarketingAutomationPrivacyHandler } from './lib/privacy'

export function register(container: AppContainer) {
  container.register({
    marketingAutomationPrivacyHandler: asScopedService((scope) =>
      createMarketingAutomationPrivacyHandler(scope.resolve<EntityManager>('em')),
    ),
  })
}

defineProcessDiRegistrar(register)
