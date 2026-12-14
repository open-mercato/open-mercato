import type { EntityManager } from '@mikro-orm/postgresql'
import { asScopedService, defineProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import { registerDocumentCustomerMergeParticipant } from './lib/customer-merge-participant'
import { asValue } from 'awilix'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import {
  Document,
  DocumentAttachment,
  DocumentComment,
  DocumentContent,
  DocumentFolder,
  DocumentEntityLink,
  DocumentFavorite,
  DocumentShare,
  DocumentTemplate,
  DocumentVersion,
  DocumentWatcher,
} from './data/entities'
import { createDocumentsPrivacyHandler } from './lib/privacy'
import { createActorPrivacyHandler } from './lib/actorPrivacy'
import { registerDocumentDealMergeParticipant } from './lib/deal-merge-participant'

registerDocumentDealMergeParticipant()
registerDocumentCustomerMergeParticipant()

export function register(container: AppContainer) {
  container.register({
    Document: asValue(Document),
    DocumentAttachment: asValue(DocumentAttachment),
    DocumentComment: asValue(DocumentComment),
    DocumentContent: asValue(DocumentContent),
    DocumentFolder: asValue(DocumentFolder),
    DocumentEntityLink: asValue(DocumentEntityLink),
    DocumentFavorite: asValue(DocumentFavorite),
    DocumentShare: asValue(DocumentShare),
    DocumentTemplate: asValue(DocumentTemplate),
    DocumentVersion: asValue(DocumentVersion),
    DocumentWatcher: asValue(DocumentWatcher),
    documentsActorPrivacyHandler: asScopedService((scope) =>
      createActorPrivacyHandler(scope.resolve<EntityManager>('em')),
    ),
    documentsPrivacyHandler: asScopedService((scope) =>
      createDocumentsPrivacyHandler(scope.resolve<EntityManager>('em')),
    ),
  })
}

export default { register }

defineProcessDiRegistrar(register)
