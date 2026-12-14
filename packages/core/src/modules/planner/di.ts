import { defineProcessDiRegistrar, asScopedService } from '@open-mercato/shared/lib/di/process-registrar'
import { asFunction } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { DefaultPlannerAvailabilityService } from './services/plannerAvailabilityService'
import { createPlannerPrivacyHandler } from './lib/privacy'

export function register(container: AppContainer) {
  container.register({
    plannerAvailabilityService: asFunction(() => {
      return new DefaultPlannerAvailabilityService()
    }).scoped(),
    plannerPrivacyHandler: asScopedService((scope) =>
      createPlannerPrivacyHandler(scope.resolve<EntityManager>('em')),
    ),
  })
}

defineProcessDiRegistrar(register)
