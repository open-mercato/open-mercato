import type { EntityManager } from '@mikro-orm/postgresql'
import { registerMessageCustomerMergeParticipant } from './lib/customer-merge-participant'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { asScopedService, defineProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import { EXTERNAL_EMAIL_BUDGET_SERVICE, type ExternalEmailBudgetService } from '@open-mercato/core/helpers/email/externalEmailBudget'
import { createMessageAuditRedactionProvider } from './lib/auditRedaction'
import { checkExternalEmailBudget } from './lib/externalEmailBudget'
import { createMessagesPrivacyHandler, createMessagesPrivacyService } from './lib/privacy'
import { registerMessageDealMergeParticipant } from './lib/deal-merge-participant'

registerMessageDealMergeParticipant()
registerMessageCustomerMergeParticipant()

export function register(container: AppContainer) {
  container.register({
    [EXTERNAL_EMAIL_BUDGET_SERVICE]: asScopedService<ExternalEmailBudgetService>((scope) => ({
      reserve: (recipientScope, recipients) => checkExternalEmailBudget(scope, recipientScope, recipients),
    })),
    'actionLogRedactionProvider.messages': asScopedService(createMessageAuditRedactionProvider),
    messagesPrivacyHandler: asScopedService((scope) =>
      createMessagesPrivacyHandler(scope.resolve<EntityManager>('em')),
    ),
    messagesPrivacyService: asScopedService((scope) =>
      createMessagesPrivacyService(scope.resolve<EntityManager>('em')),
    ),
  })
}

defineProcessDiRegistrar(register)
