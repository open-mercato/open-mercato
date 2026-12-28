import { defineProcessDiRegistrar, asScopedService } from '@open-mercato/shared/lib/di/process-registrar'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { createPerspectivesPrivacyHandler } from './lib/privacy'

export function register(container: AppContainer): void {
  container.register({
    perspectivesPrivacyHandler: asScopedService((scope) =>
      createPerspectivesPrivacyHandler(scope.resolve<EntityManager>('em')),
    ),
  })
}

defineProcessDiRegistrar(register)
