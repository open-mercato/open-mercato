import type { FilterQuery } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type {
  PrivacyCountResult,
  PrivacyExportResult,
  PrivacyHandler,
  PrivacyRequest,
  PrivacyScope,
} from '@open-mercato/shared/modules/privacy'
import { DashboardAttentionState, DashboardViewShare } from '../data/entities'

const SUBJECT_KIND = 'auth:user'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : String(value)
}

function resolveUserId(request: PrivacyRequest): string | null {
  if (!request.subject || request.subject.kind !== SUBJECT_KIND) return null
  return UUID_RE.test(request.subject.id) ? request.subject.id : null
}

function organizationConditions(scope: PrivacyScope): Array<Record<string, unknown>> {
  if (!scope.organizationId) return []
  return [{ $or: [{ organizationId: scope.organizationId }, { organizationId: null }] }]
}

function viewShareWhere(scope: PrivacyScope, userId: string): FilterQuery<DashboardViewShare> {
  return {
    tenantId: scope.tenantId,
    $and: [
      { $or: [{ ownerUserId: userId }, { recipientUserId: userId }] },
      ...organizationConditions(scope),
    ],
  }
}

function attentionStateWhere(scope: PrivacyScope, userId: string): FilterQuery<DashboardAttentionState> {
  return {
    tenantId: scope.tenantId,
    userId,
    $and: organizationConditions(scope),
  }
}

export function createDashboardsPrivacyHandler(em: EntityManager): PrivacyHandler {
  return {
    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      const userId = resolveUserId(request)
      if (!userId) return { sections: [], files: 0 }

      const [viewShares, attentionStates] = await Promise.all([
        em.count(DashboardViewShare, viewShareWhere(request.scope, userId)),
        em.count(DashboardAttentionState, attentionStateWhere(request.scope, userId)),
      ])

      return {
        sections: [
          ...(viewShares > 0 ? [{ key: 'dashboard_view_shares', records: viewShares }] : []),
          ...(attentionStates > 0 ? [{ key: 'dashboard_attention_states', records: attentionStates }] : []),
        ],
        files: 0,
      }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      const userId = resolveUserId(request)
      if (!userId) return { sections: [] }

      const decryptScope = { tenantId: request.scope.tenantId, organizationId: request.scope.organizationId }
      const [viewShares, attentionStates] = await Promise.all([
        findWithDecryption(em, DashboardViewShare, viewShareWhere(request.scope, userId), undefined, decryptScope),
        findWithDecryption(em, DashboardAttentionState, attentionStateWhere(request.scope, userId), undefined, decryptScope),
      ])

      const sections: PrivacyExportResult['sections'] = []

      if (viewShares.length > 0) {
        sections.push({
          key: 'dashboard_view_shares',
          records: viewShares.map((entry) => ({
            id: entry.id,
            organizationId: entry.organizationId ?? null,
            presetId: entry.presetId,
            ownerUserId: entry.ownerUserId,
            recipientUserId: entry.recipientUserId ?? null,
            recipientRoleId: entry.recipientRoleId ?? null,
            isDefault: entry.isDefault,
            hiddenAt: toIso(entry.hiddenAt),
            createdAt: toIso(entry.createdAt),
            updatedAt: toIso(entry.updatedAt),
            deletedAt: toIso(entry.deletedAt),
          })),
        })
      }

      if (attentionStates.length > 0) {
        sections.push({
          key: 'dashboard_attention_states',
          records: attentionStates.map((entry) => ({
            id: entry.id,
            organizationId: entry.organizationId ?? null,
            ruleId: entry.ruleId,
            state: entry.state,
            snoozedUntil: toIso(entry.snoozedUntil),
            countAtState: entry.countAtState,
            createdAt: toIso(entry.createdAt),
            updatedAt: toIso(entry.updatedAt),
          })),
        })
      }

      return { sections }
    },
  }
}
