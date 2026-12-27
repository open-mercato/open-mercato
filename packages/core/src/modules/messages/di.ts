import { asValue } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { registerMessageCustomerMergeParticipant } from './lib/customer-merge-participant'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { asScopedService, defineProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import { EXTERNAL_EMAIL_BUDGET_SERVICE, type ExternalEmailBudgetService } from '@open-mercato/core/helpers/email/externalEmailBudget'
import { createMessageAuditRedactionProvider } from './lib/auditRedaction'
import {
  clearChannelInboxStatesForMessages,
  clearChannelInboxStatesForThread,
  clearChannelInboxStatesForThreads,
  pruneIneligibleChannelInboxStatesForTenant,
  type MessagesClearChannelInboxStatesService,
} from './lib/channelInboxRecipient'
import { checkExternalEmailBudget } from './lib/externalEmailBudget'
import { registerMessageDealMergeParticipant } from './lib/deal-merge-participant'
import { MESSAGE_THREAD_READER, createMessageThreadReader, type MessageThreadReader } from './lib/messageThreadReader'
import { createMessagesPrivacyHandler, createMessagesPrivacyService } from './lib/privacy'

registerMessageDealMergeParticipant()
registerMessageCustomerMergeParticipant()
const messagesClearChannelInboxStates: MessagesClearChannelInboxStatesService = {
  clearForThread: clearChannelInboxStatesForThread,
  clearForThreads: clearChannelInboxStatesForThreads,
  clearForMessages: clearChannelInboxStatesForMessages,
  pruneForTenant: pruneIneligibleChannelInboxStatesForTenant,
}

export function register(container: AppContainer) {
  container.register({
    [EXTERNAL_EMAIL_BUDGET_SERVICE]: asScopedService<ExternalEmailBudgetService>((scope) => ({
      reserve: (recipientScope, recipients) => checkExternalEmailBudget(scope, recipientScope, recipients),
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
  })
}

defineProcessDiRegistrar(register)
