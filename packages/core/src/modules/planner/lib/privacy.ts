import type { FilterQuery } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type {
  PrivacyCountResult,
  PrivacyEraseOptions,
  PrivacyEraseResult,
  PrivacyExportResult,
  PrivacyHandler,
  PrivacyRecordRef,
  PrivacyRequest,
  PrivacyScope,
} from '@open-mercato/shared/modules/privacy'
import { PlannerAvailabilityRule } from '../data/entities'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : String(value)
}

function emptyEraseResult(): PrivacyEraseResult {
  return {
    deleted: 0,
    anonymized: 0,
    retained: [],
    touched: [],
    deletedRefs: [],
    anonymizedRefs: [],
    filesToDelete: [],
    blockers: [],
    tableBreakdown: [],
  }
}

function buildMemberRulesWhere(scope: PrivacyScope, teamMemberId: string): FilterQuery<PlannerAvailabilityRule> {
  return {
    subjectType: 'member',
    subjectId: teamMemberId,
    tenantId: scope.tenantId,
    ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
  }
}

async function loadMemberRules(
  em: EntityManager,
  scope: PrivacyScope,
  teamMemberId: string,
): Promise<PlannerAvailabilityRule[]> {
  return findWithDecryption(
    em,
    PlannerAvailabilityRule,
    buildMemberRulesWhere(scope, teamMemberId),
    { orderBy: { createdAt: 'asc', id: 'asc' } },
    { tenantId: scope.tenantId, organizationId: scope.organizationId ?? null },
  )
}

export async function deletePlannerRulesForMember(
  em: EntityManager,
  scope: PrivacyScope,
  teamMemberId: string,
  opts?: { dryRun?: boolean },
): Promise<PrivacyEraseResult> {
  if (!scope.tenantId || !teamMemberId || !UUID_RE.test(teamMemberId)) {
    return emptyEraseResult()
  }

  const rows = await loadMemberRules(em, scope, teamMemberId)
  if (rows.length === 0) {
    return emptyEraseResult()
  }

  const deletedRefs: PrivacyRecordRef[] = rows.map((row) => ({
    entityType: 'planner:planner_availability_rule',
    recordId: row.id,
    organizationId: row.organizationId ?? null,
  }))

  if (!opts?.dryRun) {
    await em.nativeDelete(PlannerAvailabilityRule, {
      id: { $in: rows.map((row) => row.id) },
      subjectType: 'member',
      subjectId: teamMemberId,
      tenantId: scope.tenantId,
      ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
    })
  }

  return {
    deleted: rows.length,
    anonymized: 0,
    retained: [],
    touched: deletedRefs,
    deletedRefs,
    anonymizedRefs: [],
    filesToDelete: [],
    blockers: [],
    tableBreakdown: [
      { table: 'planner_availability_rules', action: 'delete', count: rows.length },
    ],
  }
}

export function createPlannerPrivacyHandler(em: EntityManager): PrivacyHandler {
  return {
    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      if (!request.scope.tenantId || !request.subject || request.subject.kind !== 'staff:team_member' || !UUID_RE.test(request.subject.id)) {
        return { sections: [], files: 0 }
      }
      const rows = await loadMemberRules(em, request.scope, request.subject.id)
      return {
        sections: rows.length > 0 ? [{ key: 'planner_availability_rules', records: rows.length }] : [],
        files: 0,
      }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      if (!request.scope.tenantId || !request.subject || request.subject.kind !== 'staff:team_member' || !UUID_RE.test(request.subject.id)) {
        return { sections: [] }
      }
      const rows = await loadMemberRules(em, request.scope, request.subject.id)
      if (rows.length === 0) return { sections: [] }

      return {
        sections: [
          {
            key: 'planner_availability_rules',
            records: rows.map((row) => ({
              id: row.id,
              subjectType: row.subjectType,
              subjectId: row.subjectId,
              organizationId: row.organizationId ?? null,
              timezone: row.timezone,
              rrule: row.rrule,
              exdates: row.exdates,
              kind: row.kind,
              note: row.note ?? null,
              unavailabilityReasonEntryId: row.unavailabilityReasonEntryId ?? null,
              unavailabilityReasonValue: row.unavailabilityReasonValue ?? null,
              createdAt: toIso(row.createdAt),
              updatedAt: toIso(row.updatedAt),
              deletedAt: toIso(row.deletedAt),
            })),
          },
        ],
      }
    },

    async eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      if (!request.scope.tenantId || !request.subject || request.subject.kind !== 'staff:team_member' || !UUID_RE.test(request.subject.id)) {
        return emptyEraseResult()
      }
      const teamMemberId = request.subject.id
      const run = async (ownerTx?: EntityManager): Promise<PrivacyEraseResult> =>
        deletePlannerRulesForMember(ownerTx ?? em, request.scope, teamMemberId, { dryRun: opts.dryRun })
      const withReceipt = opts.dryRun ? undefined : opts.execution?.withReceipt
      return withReceipt ? withReceipt('erase', run) : run()
    },
  }
}
