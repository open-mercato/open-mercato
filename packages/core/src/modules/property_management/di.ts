import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { asScopedService, defineProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import { createPropertyManagementPrivacyHandler } from './lib/privacy'

export function register(container: AppContainer) {
  container.register({
    propertyManagementPrivacyHandler: asScopedService((scope) =>
      createPropertyManagementPrivacyHandler(scope.resolve<EntityManager>('em')),
    ),
  })
}

defineProcessDiRegistrar(register)
