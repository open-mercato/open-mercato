import { asFunction } from 'awilix'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { createMessageAuditRedactionProvider } from './lib/auditRedaction'

export function register(container: AppContainer) {
  container.register({
<<<<<<< HEAD
    'actionLogRedactionProvider.messages': asFunction(() => createMessageAuditRedactionProvider(container)).scoped(),
=======
    [EXTERNAL_EMAIL_BUDGET_SERVICE]: asScopedService<ExternalEmailBudgetService>((scope) => ({
      reserve: (recipientScope, recipients, options) =>
        checkExternalEmailBudget(scope, recipientScope, recipients, options),
    })),
    'actionLogRedactionProvider.messages': asScopedService(createMessageAuditRedactionProvider),
    messagesClearChannelInboxStates: asValue(messagesClearChannelInboxStates),
    messagesPrivacyHandler: asScopedService((scope) =>
      createMessagesPrivacyHandler(scope.resolve<EntityManager>('em')),
    ),
    messagesPrivacyService: asScopedService((scope) =>
      createMessagesPrivacyService(scope.resolve<EntityManager>('em')),
    ),
    [MESSAGE_THREAD_READER]: asScopedService<MessageThreadReader>((scope) =>
      createMessageThreadReader(scope.resolve<EntityManager>('em')),
    ),
>>>>>>> 524f05d14c (fix(forms,sales): enforce external email budget on form invitations and quote emails (#14991))
  })
}
