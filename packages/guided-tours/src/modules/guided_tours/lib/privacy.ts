import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  getLookupValuesByKind,
  type PrivacyCountResult,
  type PrivacyEraseResult,
  type PrivacyExportResult,
  type PrivacyHandler,
  type PrivacyLookup,
  type PrivacyRequest,
  type PrivacyScope,
  type PrivacySubject,
} from '@open-mercato/shared/modules/privacy'
import { GuidedTourState } from '../data/entities'

export const GUIDED_TOUR_STATES_SECTION = 'guided_tour_states'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function subjectWhere(request: PrivacyRequest): FilterQuery<GuidedTourState> | null {
  if (!request.subject || request.subject.kind !== 'auth:user') return null
  if (!UUID_RE.test(request.subject.id)) return null
  return {
    tenantId: request.scope.tenantId,
    ...(request.scope.organizationId ? { organizationId: request.scope.organizationId } : {}),
    userId: request.subject.id,
  }
}

function iso(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null
}

export function createGuidedToursPrivacyHandler(em: EntityManager): PrivacyHandler {
  return {
    async findSubjects(scope: PrivacyScope, lookup: PrivacyLookup): Promise<PrivacySubject[]> {
      const userIds = getLookupValuesByKind(lookup, 'user_id').filter((id) => UUID_RE.test(id))
      if (userIds.length === 0) return []
      const rows = await findWithDecryption(
        em,
        GuidedTourState,
        {
          tenantId: scope.tenantId,
          ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
          userId: { $in: userIds },
        },
        { fields: ['id', 'userId'] },
        { tenantId: scope.tenantId, organizationId: scope.organizationId ?? null },
      )
      return Array.from(new Set(rows.map((row) => row.userId))).map((id) => ({ kind: 'auth:user', id }))
    },

    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      const where = subjectWhere(request)
      if (!where) return { sections: [], files: 0 }
      const records = await em.count(GuidedTourState, where)
      return { sections: records > 0 ? [{ key: GUIDED_TOUR_STATES_SECTION, records }] : [], files: 0 }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      const where = subjectWhere(request)
      if (!where) return { sections: [] }
      const rows = await findWithDecryption(em, GuidedTourState, where, undefined, {
        tenantId: request.scope.tenantId,
        organizationId: request.scope.organizationId ?? null,
      })
      if (rows.length === 0) return { sections: [] }
      return {
        sections: [
          {
            key: GUIDED_TOUR_STATES_SECTION,
            records: rows.map((row) => ({
              id: row.id,
              organizationId: row.organizationId,
              tourId: row.tourId,
              tourVersion: row.tourVersion,
              status: row.status,
              stepKey: row.stepKey ?? null,
              startedAt: iso(row.startedAt),
              completedAt: iso(row.completedAt),
              dismissedAt: iso(row.dismissedAt),
              createdAt: iso(row.createdAt),
              updatedAt: iso(row.updatedAt),
              deletedAt: iso(row.deletedAt),
            })),
          },
        ],
      }
    },

    async eraseSubject(request: PrivacyRequest, opts: { dryRun: boolean }): Promise<PrivacyEraseResult> {
      const empty: PrivacyEraseResult = { deleted: 0, anonymized: 0, retained: [], touched: [], filesToDelete: [] }
      const where = subjectWhere(request)
      if (!where) return empty
      const rows = await findWithDecryption(em, GuidedTourState, where, { fields: ['id', 'organizationId'] }, {
        tenantId: request.scope.tenantId,
        organizationId: request.scope.organizationId ?? null,
      })
      if (rows.length === 0) return empty
      const touched = rows.map((row) => ({
        entityType: 'guided_tours:guided_tour_state',
        recordId: row.id,
        organizationId: row.organizationId,
      }))
      const deleted = opts.dryRun
        ? rows.length
        : await em.nativeDelete(GuidedTourState, { id: { $in: rows.map((row) => row.id) } })
      return { ...empty, deleted, touched }
    },
  }
}
