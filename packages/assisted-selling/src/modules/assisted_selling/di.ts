import type { EntityManager } from '@mikro-orm/postgresql'
import { defineProcessDiRegistrar, asScopedService } from '@open-mercato/shared/lib/di/process-registrar'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { registerAssistedSellingCustomerMergeParticipant } from './lib/customer-merge-participant'
import { createAssistedSellingPrivacyHandler } from './lib/privacy'

registerAssistedSellingCustomerMergeParticipant()

export function register(container: AppContainer) {
  container.register({
    assistedSellingPrivacyHandler: asScopedService((scope) =>
      createAssistedSellingPrivacyHandler(scope.resolve<EntityManager>('em')),
    ),
  })
}

defineProcessDiRegistrar(register)
