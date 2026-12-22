import { defineProcessDiRegistrar, asScopedService } from '@open-mercato/shared/lib/di/process-registrar'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import {
  createReportsActorPrivacyHandler,
  createReportsResultCopiesPrivacyHandler,
  createReportsScheduleRecipientsPrivacyHandler,
} from './lib/privacy'
import { resolveReportsCache } from './lib/result-cache'

export function register(container: AppContainer): void {
  container.register({
    reportsActorPrivacyHandler: asScopedService((scope) =>
      createReportsActorPrivacyHandler(scope.resolve<EntityManager>('em')),
    ),
    reportsScheduleRecipientsPrivacyHandler: asScopedService((scope) =>
      createReportsScheduleRecipientsPrivacyHandler(scope.resolve<EntityManager>('em')),
    ),
    reportsResultCopiesPrivacyHandler: asScopedService((scope) =>
      createReportsResultCopiesPrivacyHandler(scope.resolve<EntityManager>('em'), resolveReportsCache(scope)),
    ),
  })
}

defineProcessDiRegistrar(register)
