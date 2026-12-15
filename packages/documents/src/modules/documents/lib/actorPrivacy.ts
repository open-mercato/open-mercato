import type { EntityManager } from '@mikro-orm/postgresql'
import { createActorRetentionPrivacyHandler } from '@open-mercato/shared/modules/privacy-actor-retention'
import { Document, DocumentFolder, DocumentVersion, DocumentComment, DocumentAttachment, DocumentTemplate } from '../data/entities'

export function createActorPrivacyHandler(em: EntityManager) {
  return createActorRetentionPrivacyHandler([
    {
      table: 'documents',
      count: (scope, actorId) => em.count(Document, {
        tenantId: scope.tenantId,
        ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
        $or: [{ ownerUserId: actorId }, { createdByUserId: actorId }],
      }),
    },
    {
      table: 'document_folders',
      count: (scope, actorId) => em.count(DocumentFolder, {
        tenantId: scope.tenantId,
        ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
        ownerUserId: actorId,
      }),
    },
    {
      table: 'document_versions',
      count: (scope, actorId) => em.count(DocumentVersion, {
        tenantId: scope.tenantId,
        ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
        createdByUserId: actorId,
      }),
    },
    {
      table: 'document_comments',
      count: (scope, actorId) => em.count(DocumentComment, {
        tenantId: scope.tenantId,
        ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
        $or: [
          { authorUserId: actorId },
          { resolvedByUserId: actorId },
          { mentions: { $contains: [{ userId: actorId }] } },
        ],
      }),
    },
    {
      table: 'document_attachments',
      count: (scope, actorId) => em.count(DocumentAttachment, {
        tenantId: scope.tenantId,
        ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
        createdByUserId: actorId,
      }),
    },
    {
      table: 'document_templates',
      count: (scope, actorId) => em.count(DocumentTemplate, {
        tenantId: scope.tenantId,
        ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
        createdByUserId: actorId,
      }),
    },
  ])
}
