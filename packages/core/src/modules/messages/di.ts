import { asFunction } from 'awilix'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
<<<<<<< HEAD
=======
import { asScopedService, defineProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import { EXTERNAL_EMAIL_BUDGET_SERVICE, type ExternalEmailBudgetService } from '@open-mercato/core/helpers/email/externalEmailBudget'
>>>>>>> 0ffa89b374 (fix(security): enforce server-side authorization and execution boundaries (#11886))
import { createMessageAuditRedactionProvider } from './lib/auditRedaction'
import { checkExternalEmailBudget } from './lib/externalEmailBudget'

export function register(container: AppContainer) {
  container.register({
<<<<<<< HEAD
    'actionLogRedactionProvider.messages': asFunction(() => createMessageAuditRedactionProvider(container)).scoped(),
=======
    [EXTERNAL_EMAIL_BUDGET_SERVICE]: asScopedService<ExternalEmailBudgetService>((scope) => ({
      reserve: (recipientScope, recipients) => checkExternalEmailBudget(scope, recipientScope, recipients),
    })),
    'actionLogRedactionProvider.messages': asScopedService(createMessageAuditRedactionProvider),
>>>>>>> 0ffa89b374 (fix(security): enforce server-side authorization and execution boundaries (#11886))
  })
}
