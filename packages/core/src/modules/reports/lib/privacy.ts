import type { EntityManager } from '@mikro-orm/postgresql'
import { createActorRetentionPrivacyHandler } from '@open-mercato/shared/modules/privacy-actor-retention'
import {
  getLookupValuesByKind,
  type PrivacyEraseOptions,
  type PrivacyEraseResult,
  type PrivacyHandler,
  type PrivacyPostEraseContext,
  type PrivacyRequest,
  type PrivacyScope,
} from '@open-mercato/shared/modules/privacy'
import {
  Report,
  ReportDashboard,
  ReportExecution,
  ReportFolder,
  ReportFolderShare,
  ReportMaterialization,
  ReportSchedule,
  ReportSnapshot,
} from '../data/entities'
import type { ReportsCacheService } from './result-cache'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function scopeWhere(scope: PrivacyScope): { tenantId: string; organizationId?: string } {
  return scope.organizationId
    ? { tenantId: scope.tenantId, organizationId: scope.organizationId }
    : { tenantId: scope.tenantId }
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

/**
 * Staff attribution on report artifacts (owner, grantor, run-as user). The rows
 * stay: other users work with these folders, reports and dashboards. They are
 * reported as retained attribution, and the user record itself is anonymized.
 */
export function createReportsActorPrivacyHandler(em: EntityManager): PrivacyHandler {
  return createActorRetentionPrivacyHandler([
    {
      table: 'reports_folders',
      count: (scope, actorId) => em.count(ReportFolder, { ...scopeWhere(scope), ownerUserId: actorId }),
    },
    {
      table: 'reports_folder_shares',
      count: (scope, actorId) => em.count(ReportFolderShare, {
        ...scopeWhere(scope),
        $or: [{ grantedByUserId: actorId }, { principalType: 'user', principalId: actorId }],
      } as Record<string, unknown>),
    },
    {
      table: 'reports_reports',
      count: (scope, actorId) => em.count(Report, { ...scopeWhere(scope), ownerUserId: actorId }),
    },
    {
      table: 'reports_dashboards',
      count: (scope, actorId) => em.count(ReportDashboard, {
        ...scopeWhere(scope),
        $or: [{ ownerUserId: actorId }, { runAsUserId: actorId }],
      }),
    },
    {
      table: 'reports_snapshots',
      count: (scope, actorId) => em.count(ReportSnapshot, { ...scopeWhere(scope), ownerUserId: actorId }),
    },
  ])
}

type ScheduleRecipient =
  | { type: 'user'; userId: string }
  | { type: 'role'; roleId: string }
  | { type: 'email'; email: string }

function readRecipients(value: unknown): ScheduleRecipient[] {
  return Array.isArray(value) ? (value as ScheduleRecipient[]) : []
}

type RecipientMatcher = { userId: string | null; emails: ReadonlySet<string> }

function buildMatcher(request: PrivacyRequest): RecipientMatcher {
  const subject = request.subject
  const userId = subject?.kind === 'auth:user' && UUID_RE.test(subject.id) ? subject.id : null
  const emails = new Set(
    getLookupValuesByKind(request.lookup, 'email').map((email) => email.trim().toLowerCase()).filter(Boolean),
  )
  return { userId, emails }
}

function recipientMatches(recipient: ScheduleRecipient, matcher: RecipientMatcher): boolean {
  if (recipient?.type === 'user') return matcher.userId !== null && recipient.userId === matcher.userId
  if (recipient?.type === 'email') return typeof recipient.email === 'string' && matcher.emails.has(recipient.email.trim().toLowerCase())
  return false
}

async function findSchedulesSendingTo(em: EntityManager, scope: PrivacyScope, matcher: RecipientMatcher): Promise<ReportSchedule[]> {
  if (!matcher.userId && matcher.emails.size === 0) return []
  const schedules = await em.find(ReportSchedule, { ...scopeWhere(scope), deletedAt: null }, { orderBy: { createdAt: 'asc', id: 'asc' } })
  return schedules.filter((schedule) => readRecipients(schedule.recipientsJson).some((recipient) => recipientMatches(recipient, matcher)))
}

async function countOwnedSchedules(em: EntityManager, scope: PrivacyScope, userId: string | null): Promise<number> {
  if (!userId) return 0
  return em.count(ReportSchedule, { ...scopeWhere(scope), ownerUserId: userId })
}

/**
 * Report schedule recipients. A recipient is a user id or a free email address,
 * so the subject is matched by its user id and by the emails of the lookup.
 * Erasure removes the subject from the recipient list; a schedule left without
 * recipients is disabled. The schedule owner stays as retained attribution.
 */
export function createReportsScheduleRecipientsPrivacyHandler(em: EntityManager): PrivacyHandler {
  return {
    async findSubjects(scope, lookup) {
      if (!scope.tenantId) return []
      const userIds = getLookupValuesByKind(lookup, 'user_id').filter((id) => UUID_RE.test(id))
      if (userIds.length === 0) return []
      const schedules = await em.find(ReportSchedule, { ...scopeWhere(scope), deletedAt: null })
      const found = new Set<string>()
      for (const schedule of schedules) {
        if (schedule.ownerUserId && userIds.includes(schedule.ownerUserId)) found.add(schedule.ownerUserId)
        for (const recipient of readRecipients(schedule.recipientsJson)) {
          if (recipient?.type === 'user' && userIds.includes(recipient.userId)) found.add(recipient.userId)
        }
      }
      return Array.from(found).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map((id) => ({ kind: 'auth:user', id }))
    },

    async countSubject(request) {
      if (!request.scope.tenantId) return { sections: [], files: 0 }
      const schedules = await findSchedulesSendingTo(em, request.scope, buildMatcher(request))
      return {
        sections: schedules.length > 0 ? [{ key: 'reports_schedules', records: schedules.length }] : [],
        files: 0,
      }
    },

    async exportSubject(request) {
      if (!request.scope.tenantId) return { sections: [] }
      const matcher = buildMatcher(request)
      const schedules = await findSchedulesSendingTo(em, request.scope, matcher)
      if (schedules.length === 0) return { sections: [] }
      return {
        sections: [{
          key: 'reports_schedules',
          records: schedules.map((schedule) => ({
            id: schedule.id,
            organizationId: schedule.organizationId,
            reportId: schedule.reportId,
            name: schedule.name,
            cadence: schedule.cadence,
            timezone: schedule.timezone,
            enabled: schedule.enabled,
            recipients: readRecipients(schedule.recipientsJson).filter((recipient) => recipientMatches(recipient, matcher)),
            createdAt: schedule.createdAt?.toISOString() ?? null,
            updatedAt: schedule.updatedAt?.toISOString() ?? null,
          })),
        }],
      }
    },

    async eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      if (!request.scope.tenantId) return emptyEraseResult()
      const matcher = buildMatcher(request)
      const run = async (ownerTx?: EntityManager): Promise<PrivacyEraseResult> => {
        const tx = ownerTx ?? em
        const schedules = await findSchedulesSendingTo(tx, request.scope, matcher)
        const owned = await countOwnedSchedules(tx, request.scope, matcher.userId)
        const result = emptyEraseResult()
        if (schedules.length > 0) {
          result.anonymized = schedules.length
          result.touched = schedules.map((schedule) => ({
            entityType: 'reports:report_schedule',
            recordId: schedule.id,
            organizationId: schedule.organizationId,
          }))
          result.anonymizedRefs = result.touched
          result.tableBreakdown!.push({ table: 'reports_schedules', action: 'anonymize', count: schedules.length })
        }
        if (owned > 0 && request.subject) {
          result.retained.push({
            table: 'reports_schedules',
            count: owned,
            reason: 'other_party',
            retainedUntil: null,
            subject: request.subject,
            disposition: 'retained_personal_data',
            requiresRootRef: request.subject,
          })
          result.tableBreakdown!.push({ table: 'reports_schedules', action: 'retain', count: owned, reason: 'other_party' })
        }
        if (!opts.dryRun && schedules.length > 0) {
          for (const schedule of schedules) {
            const remaining = readRecipients(schedule.recipientsJson).filter((recipient) => !recipientMatches(recipient, matcher))
            schedule.recipientsJson = remaining
            if (remaining.length === 0) schedule.enabled = false
          }
          await tx.flush()
        }
        return result
      }
      const withReceipt = opts.dryRun ? undefined : opts.execution?.withReceipt
      return withReceipt ? withReceipt('erase', run) : run()
    },
  }
}

/**
 * Stored report results (async execution results, materialised results) copy
 * dataset rows, which may hold an erased subject's data. They are recomputable
 * caches, so after any erasure in scope the stored results are dropped:
 * executions lose their inline result, materialisations turn stale and are
 * recomputed by the refresh worker, and cached results of the scope are evicted.
 */
export function createReportsResultCopiesPrivacyHandler(em: EntityManager, cache: ReportsCacheService | null = null): PrivacyHandler {
  return {
    async exportSubject() {
      return { sections: [] }
    },

    async postErase(context: PrivacyPostEraseContext, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      const changed = context.deletedRefs.length + context.anonymizedRefs.length + context.touchedRefs.length
      if (!context.scope.tenantId || changed === 0) return emptyEraseResult()
      const where = scopeWhere(context.scope)
      const executionWhere = { ...where, resultJson: { $ne: null } } as Record<string, unknown>
      const materializationWhere = { ...where, deletedAt: null, resultJson: { $ne: null } } as Record<string, unknown>
      const [executions, materializations] = await Promise.all([
        em.count(ReportExecution, executionWhere),
        em.count(ReportMaterialization, materializationWhere),
      ])
      const result = emptyEraseResult()
      if (executions > 0) result.tableBreakdown!.push({ table: 'reports_executions', action: 'delete', count: executions })
      if (materializations > 0) result.tableBreakdown!.push({ table: 'reports_materializations', action: 'delete', count: materializations })
      result.deleted = executions + materializations
      if (opts.dryRun) return result
      if (cache) {
        const tag = context.scope.organizationId ? `reports:org:${context.scope.organizationId}` : `tenant:${context.scope.tenantId}`
        await cache.deleteByTags([tag])
      }
      if (result.deleted === 0) return result
      if (executions > 0) {
        await em.nativeUpdate(ReportExecution, executionWhere, { resultJson: null, resultMetaJson: null } as Record<string, unknown>)
      }
      if (materializations > 0) {
        await em.nativeUpdate(ReportMaterialization, materializationWhere, {
          resultJson: null,
          asOf: null,
          rowCount: null,
          status: 'stale',
          nextRefreshAt: new Date(),
        } as Record<string, unknown>)
      }
      return result
    },
  }
}
