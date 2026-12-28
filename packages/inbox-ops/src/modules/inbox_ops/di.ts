import type { EntityManager } from '@mikro-orm/postgresql'
import { asScopedService, defineProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import { asValue } from 'awilix'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import {
  InboxSettings,
  InboxEmail,
  InboxProposal,
  InboxProposalAction,
  InboxDiscrepancy,
} from './data/entities'
import { createInboxOpsPrivacyHandler, type MessagesPrivacyServiceLike } from './lib/privacy'

export function register(container: AppContainer) {
  container.register({
    InboxSettings: asValue(InboxSettings),
    InboxEmail: asValue(InboxEmail),
    InboxProposal: asValue(InboxProposal),
    InboxProposalAction: asValue(InboxProposalAction),
    InboxDiscrepancy: asValue(InboxDiscrepancy),
    inboxOpsPrivacyHandler: asScopedService((scope) =>
      createInboxOpsPrivacyHandler(
        scope.resolve<EntityManager>('em'),
        scope.resolve<MessagesPrivacyServiceLike>('messagesPrivacyService', { allowUnregistered: true }) ?? null,
      ),
    ),
  })
}

defineProcessDiRegistrar(register)
