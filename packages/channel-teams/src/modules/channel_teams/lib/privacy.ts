import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type {
  PrivacyCountResult,
  PrivacyEraseResult,
  PrivacyExportResult,
  PrivacyHandler,
  PrivacyRecordRef,
  PrivacyRequest,
  PrivacyScope,
} from '@open-mercato/shared/modules/privacy'
import { TeamsNotificationDelivery, TeamsUserLink } from '../data/entities'

const USER_SUBJECT_KIND = 'auth:user'

function toIso(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null
}

function scopeWhere(scope: PrivacyScope, userId: string) {
  return {
    userId,
    tenantId: scope.tenantId,
    ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
  }
}

export function createChannelTeamsPrivacyHandler(em: EntityManager): PrivacyHandler {
  const decryptScope = (scope: PrivacyScope) => ({ tenantId: scope.tenantId, organizationId: scope.organizationId })

  const load = async (request: PrivacyRequest) => {
    if (request.subject?.kind !== USER_SUBJECT_KIND) return null
    const where = scopeWhere(request.scope, request.subject.id)
    const [links, deliveries] = await Promise.all([
      findWithDecryption(em, TeamsUserLink, where, undefined, decryptScope(request.scope)),
      findWithDecryption(em, TeamsNotificationDelivery, where, undefined, decryptScope(request.scope)),
    ])
    return { links, deliveries }
  }

  return {
    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      const loaded = await load(request)
      if (!loaded) return { sections: [], files: 0 }
      return {
        sections: [
          ...(loaded.links.length > 0 ? [{ key: 'channel_teams_user_links', records: loaded.links.length }] : []),
          ...(loaded.deliveries.length > 0
            ? [{ key: 'channel_teams_notification_deliveries', records: loaded.deliveries.length }]
            : []),
        ],
        files: 0,
      }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      const loaded = await load(request)
      if (!loaded) return { sections: [] }
      return {
        sections: [
          ...(loaded.links.length > 0
            ? [
                {
                  key: 'channel_teams_user_links',
                  records: loaded.links.map((link) => ({
                    id: link.id,
                    status: link.status,
                    teamsTenantId: link.teamsTenantId,
                    aadObjectId: link.aadObjectId,
                    teamsUserId: link.teamsUserId,
                    displayName: link.displayName ?? null,
                    linkedAt: toIso(link.linkedAt),
                    createdAt: toIso(link.createdAt),
                  })),
                },
              ]
            : []),
          ...(loaded.deliveries.length > 0
            ? [
                {
                  key: 'channel_teams_notification_deliveries',
                  records: loaded.deliveries.map((delivery) => ({
                    id: delivery.id,
                    notificationId: delivery.notificationId,
                    notificationTypeId: delivery.notificationTypeId,
                    status: delivery.status,
                    attempts: delivery.attempts,
                    sentAt: toIso(delivery.sentAt),
                    createdAt: toIso(delivery.createdAt),
                  })),
                },
              ]
            : []),
        ],
      }
    },

    async eraseSubject(request: PrivacyRequest, opts: { dryRun: boolean }): Promise<PrivacyEraseResult> {
      const loaded = await load(request)
      if (!loaded) return { deleted: 0, anonymized: 0, retained: [], touched: [], filesToDelete: [] }
      const records = [...loaded.links, ...loaded.deliveries]
      if (!opts.dryRun && records.length > 0) {
        await em.nativeDelete(TeamsNotificationDelivery, { id: { $in: loaded.deliveries.map((row) => row.id) } })
        await em.nativeDelete(TeamsUserLink, { id: { $in: loaded.links.map((row) => row.id) } })
      }
      const touched: PrivacyRecordRef[] = []
      return { deleted: records.length, anonymized: 0, retained: [], touched, filesToDelete: [] }
    },
  }
}
