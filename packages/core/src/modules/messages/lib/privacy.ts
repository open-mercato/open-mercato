import type { EntityManager } from '@mikro-orm/postgresql'
import { lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  getLookupValuesByKind,
  type PrivacyCountResult,
  type PrivacyExportResult,
  type PrivacyHandler,
  type PrivacyRequest,
} from '@open-mercato/shared/modules/privacy'
import { MessageExternalParticipant } from '../data/entities'

export function createMessagesPrivacyHandler(em: EntityManager): PrivacyHandler {
  const findParticipants = async (request: PrivacyRequest): Promise<MessageExternalParticipant[]> => {
    const { scope } = request
    const emails = getLookupValuesByKind(request.lookup, 'email')
    if (!scope.tenantId || emails.length === 0) return []
    const hashes = Array.from(new Set(emails.flatMap((email) => lookupHashCandidates(email))))
    return findWithDecryption(
      em,
      MessageExternalParticipant,
      {
        tenantId: scope.tenantId,
        ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
        emailHash: { $in: hashes },
      },
      { orderBy: { createdAt: 'asc' } },
      { tenantId: scope.tenantId, organizationId: scope.organizationId },
    )
  }

  return {
    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      const rows = await findParticipants(request)
      return { sections: rows.length > 0 ? [{ key: 'external_participants', records: rows.length }] : [], files: 0 }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      const rows = await findParticipants(request)
      return {
        sections: rows.length > 0
          ? [{
              key: 'external_participants',
              records: rows.map((row) => ({
                id: row.id,
                messageId: row.messageId,
                role: row.role,
                email: row.email,
                name: row.name ?? null,
                deliveryStatus: row.deliveryStatus ?? null,
                sentAt: row.sentAt?.toISOString() ?? null,
                createdAt: row.createdAt.toISOString(),
              })),
            }]
          : [],
      }
    },
  }
}
