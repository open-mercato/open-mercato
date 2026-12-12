import { asFunction, type AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { asScopedService, defineProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import { createPrivacyRequestsPrivacyHandler } from './lib/privacyHandler'
import { createPrivacyRequestService } from './lib/requestService'

export function register(container: AppContainer) {
  container.register({
    privacyRequestsPrivacyHandler: asFunction(({ em }: { em: EntityManager }) =>
      createPrivacyRequestsPrivacyHandler(em),
    )
      .scoped()
      .proxy(),
    privacyRequestService: asScopedService((scopedContainer) =>
      createPrivacyRequestService({
        container: scopedContainer as unknown as AwilixContainer,
        em: scopedContainer.resolve('em') as EntityManager,
      }),
    ),
  })
}

defineProcessDiRegistrar(register)
