import { defineProcessDiRegistrar, asScopedService } from '@open-mercato/shared/lib/di/process-registrar'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { createOnboardingPrivacyHandler } from './lib/privacy'

export function register(container: AppContainer): void {
  container.register({
    onboardingPrivacyHandler: asScopedService((scope) =>
      createOnboardingPrivacyHandler(scope.resolve<EntityManager>('em')),
    ),
  })
}

defineProcessDiRegistrar(register)
