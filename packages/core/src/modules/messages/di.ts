import { asValue } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { asScopedService, defineProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import { EXTERNAL_EMAIL_BUDGET_SERVICE, type ExternalEmailBudgetService } from '@open-mercato/core/helpers/email/externalEmailBudget'
import { MESSAGE_DELIVERY_READER } from '@open-mercato/core/helpers/email/deliveryReaders'
import { createMessageAuditRedactionProvider } from './lib/auditRedaction'
import {
  clearChannelInboxStatesForMessages,
  clearChannelInboxStatesForThread,
  clearChannelInboxStatesForThreads,
  pruneIneligibleChannelInboxStatesForTenant,
  type MessagesClearChannelInboxStatesService,
} from './lib/channelInboxRecipient'
import { checkExternalEmailBudget } from './lib/externalEmailBudget'
import { createMessageDeliveryReader } from './lib/messageDeliveryReader'
import { MESSAGE_THREAD_READER, createMessageThreadReader, type MessageThreadReader } from './lib/messageThreadReader'
import { createMessagesPrivacyHandler, createMessagesPrivacyService } from './lib/privacy'

const messagesClearChannelInboxStates: MessagesClearChannelInboxStatesService = {
  clearForThread: clearChannelInboxStatesForThread,
  clearForThreads: clearChannelInboxStatesForThreads,
  clearForMessages: clearChannelInboxStatesForMessages,
  pruneForTenant: pruneIneligibleChannelInboxStatesForTenant,
}

export function register(container: AppContainer) {
  container.register({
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
    [MESSAGE_DELIVERY_READER]: asScopedService((scope) =>
      createMessageDeliveryReader(scope.resolve<EntityManager>('em')),
    ),
    [MESSAGE_THREAD_READER]: asScopedService<MessageThreadReader>((scope) =>
      createMessageThreadReader(scope.resolve<EntityManager>('em')),
    ),
  })
}

defineProcessDiRegistrar(register)
