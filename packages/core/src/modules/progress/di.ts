import { createActorPrivacyHandler } from './lib/actorPrivacy'
import { asScopedService, defineProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createProgressService } from './lib/progressServiceImpl'

export function register(container: AppContainer) {
  container.register({
    progressActorPrivacyHandler: asScopedService((scope) =>
      createActorPrivacyHandler(scope.resolve<EntityManager>('em')),
    ),
    progressService: {
      resolve: (c) => {
        const em = c.resolve<EntityManager>('em')
        const eventBus = c.resolve('eventBus') as { emit: (event: string, payload: Record<string, unknown>) => Promise<void> }
        return createProgressService(em, eventBus)
      },
    },
  })
}

defineProcessDiRegistrar(register)
