import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  getLookupValuesByKind,
  resolveEffectiveEraseMode,
  type PrivacyCountResult,
  type PrivacyEraseBlocker,
  type PrivacyEraseOptions,
  type PrivacyEraseResult,
  type PrivacyEraseTableBreakdown,
  type PrivacyExportResult,
  type PrivacyHandler,
  type PrivacyLookup,
  type PrivacyRecordRef,
  type PrivacyRequest,
  type PrivacyRetainedEntry,
  type PrivacyScope,
  type PrivacySubject,
} from '@open-mercato/shared/modules/privacy'
import {
  StaffLeaveRequest,
  StaffSupportTicket,
  StaffTeamMember,
  StaffTeamMemberActivity,
  StaffTeamMemberAddress,
  StaffTeamMemberComment,
  StaffTeamMemberJobHistory,
  StaffTimeEntry,
  StaffTimeEntrySegment,
  StaffTimeEntryTag,
  StaffTimeProjectMember,
  StaffTimeReport,
  StaffTimeReportEntry,
  StaffTimeReportEvent,
  StaffTimeTask,
  StaffTimeTaskComment,
  StaffTimesheetPreference,
} from '../data/entities'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : String(value)
}

function scopeWhere(scope: PrivacyScope): Record<string, unknown> {
  if (!scope.organizationId) {
    return { tenantId: scope.tenantId }
  }
  return {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  }
}

function snapshotContainsAny(
  snapshot: Record<string, unknown> | null | undefined,
  ids: ReadonlySet<string>,
  emails: ReadonlySet<string>,
): boolean {
  if (!snapshot || typeof snapshot !== 'object') return false
  const queue: unknown[] = [snapshot]
  while (queue.length > 0) {
    const current = queue.pop()
    if (typeof current === 'string') {
      const trimmed = current.trim()
      if (ids.has(trimmed) || emails.has(trimmed.toLowerCase())) return true
    } else if (Array.isArray(current)) {
      for (const item of current) queue.push(item)
    } else if (current && typeof current === 'object') {
      for (const val of Object.values(current as Record<string, unknown>)) queue.push(val)
    }
  }
  return false
}

type ResolvedStaffRecords = {
  members: StaffTeamMember[]
  addresses: StaffTeamMemberAddress[]
  jobHistories: StaffTeamMemberJobHistory[]
  comments: StaffTeamMemberComment[]
  activities: StaffTeamMemberActivity[]
  timesheetPreferences: StaffTimesheetPreference[]
  projectMemberships: StaffTimeProjectMember[]
  entryTags: StaffTimeEntryTag[]
  leaveRequests: StaffLeaveRequest[]
  timeEntries: StaffTimeEntry[]
  timeEntrySegments: StaffTimeEntrySegment[]
  timeReportEntries: StaffTimeReportEntry[]
  timeReportEvents: StaffTimeReportEvent[]
  timeReports: StaffTimeReport[]
  supportTickets: StaffSupportTicket[]
  taskComments: StaffTimeTaskComment[]
}

export function createStaffPrivacyHandler(em: EntityManager): PrivacyHandler {
  const resolveRecords = async (
    targetEm: EntityManager,
    request: PrivacyRequest,
  ): Promise<ResolvedStaffRecords> => {
    const empty: ResolvedStaffRecords = {
      members: [],
      addresses: [],
      jobHistories: [],
      comments: [],
      activities: [],
      timesheetPreferences: [],
      projectMemberships: [],
      entryTags: [],
      leaveRequests: [],
      timeEntries: [],
      timeEntrySegments: [],
      timeReportEntries: [],
      timeReportEvents: [],
      timeReports: [],
      supportTickets: [],
      taskComments: [],
    }
    if (!request.scope.tenantId) return empty

    const base = scopeWhere(request.scope)
    const decryptScope = { tenantId: request.scope.tenantId, organizationId: request.scope.organizationId }
    const subject = request.subject

    const memberIds = new Set<string>(
      getLookupValuesByKind(request.lookup, 'team_member_id').filter((id) => UUID_RE.test(id)),
    )
    const userIds = new Set<string>(
      getLookupValuesByKind(request.lookup, 'user_id').filter((id) => UUID_RE.test(id)),
    )
    const personIds = new Set<string>(
      getLookupValuesByKind(request.lookup, 'person_id').filter((id) => UUID_RE.test(id)),
    )
    const portalUserIds = new Set<string>(
      getLookupValuesByKind(request.lookup, 'portal_user_id').filter((id) => UUID_RE.test(id)),
    )
    const emails = new Set<string>(
      getLookupValuesByKind(request.lookup, 'email').map((e) => e.trim().toLowerCase()).filter(Boolean),
    )

    if (subject && UUID_RE.test(subject.id)) {
      if (subject.kind === 'staff:team_member') memberIds.add(subject.id)
      else if (subject.kind === 'auth:user') userIds.add(subject.id)
      else if (subject.kind === 'customers:person') personIds.add(subject.id)
      else if (subject.kind === 'customer_accounts:user') portalUserIds.add(subject.id)
    }

    const memberFilters: Record<string, unknown>[] = []
    if (memberIds.size > 0) memberFilters.push({ id: { $in: Array.from(memberIds) } })
    if (userIds.size > 0) memberFilters.push({ userId: { $in: Array.from(userIds) } })

    const members: StaffTeamMember[] = memberFilters.length > 0
      ? await findWithDecryption(targetEm, StaffTeamMember, { ...base, $or: memberFilters } as never, undefined, decryptScope)
      : []

    const resolvedMemberIds = members.map((m) => m.id)

    let addresses: StaffTeamMemberAddress[] = []
    let jobHistories: StaffTeamMemberJobHistory[] = []
    let comments: StaffTeamMemberComment[] = []
    let activities: StaffTeamMemberActivity[] = []
    let timesheetPreferences: StaffTimesheetPreference[] = []
    let projectMemberships: StaffTimeProjectMember[] = []
    let leaveRequests: StaffLeaveRequest[] = []
    let timeEntries: StaffTimeEntry[] = []
    let timeEntrySegments: StaffTimeEntrySegment[] = []
    let entryTags: StaffTimeEntryTag[] = []
    let timeReportEntries: StaffTimeReportEntry[] = []
    let timeReportEvents: StaffTimeReportEvent[] = []
    let timeReports: StaffTimeReport[] = []

    if (resolvedMemberIds.length > 0) {
      const [
        foundAddresses,
        foundJobs,
        foundComments,
        foundActivities,
        foundPrefs,
        foundProjMembers,
        foundLeaves,
        foundEntries,
      ] = await Promise.all([
        findWithDecryption(targetEm, StaffTeamMemberAddress, { ...base, member: { $in: resolvedMemberIds } }, undefined, decryptScope),
        findWithDecryption(targetEm, StaffTeamMemberJobHistory, { ...base, member: { $in: resolvedMemberIds } }, undefined, decryptScope),
        findWithDecryption(targetEm, StaffTeamMemberComment, { ...base, member: { $in: resolvedMemberIds } }, undefined, decryptScope),
        findWithDecryption(targetEm, StaffTeamMemberActivity, { ...base, member: { $in: resolvedMemberIds } }, undefined, decryptScope),
        targetEm.find(StaffTimesheetPreference, { ...base, staffMemberId: { $in: resolvedMemberIds } }),
        targetEm.find(StaffTimeProjectMember, { ...base, staffMemberId: { $in: resolvedMemberIds } }),
        findWithDecryption(targetEm, StaffLeaveRequest, { ...base, member: { $in: resolvedMemberIds } }, undefined, decryptScope),
        targetEm.find(StaffTimeEntry, { ...base, staffMemberId: { $in: resolvedMemberIds } }),
      ])

      addresses = foundAddresses
      jobHistories = foundJobs
      comments = foundComments
      activities = foundActivities
      timesheetPreferences = foundPrefs
      projectMemberships = foundProjMembers
      leaveRequests = foundLeaves
      timeEntries = foundEntries

      const entryIds = timeEntries.map((e) => e.id)
      if (entryIds.length > 0) {
        const [segments, tags, reportEntries] = await Promise.all([
          targetEm.find(StaffTimeEntrySegment, { ...base, timeEntryId: { $in: entryIds } }),
          targetEm.find(StaffTimeEntryTag, { ...base, timeEntryId: { $in: entryIds } }),
          targetEm.find(StaffTimeReportEntry, { ...base, timeEntryId: { $in: entryIds } }),
        ])
        timeEntrySegments = segments
        entryTags = tags
        timeReportEntries = reportEntries

        const reportIds = Array.from(new Set(reportEntries.map((re) => re.reportId)))
        if (reportIds.length > 0) {
          const [reports, events] = await Promise.all([
            targetEm.find(StaffTimeReport, { ...base, id: { $in: reportIds } }),
            targetEm.find(StaffTimeReportEvent, { ...base, reportId: { $in: reportIds } }),
          ])
          timeReports = reports
          timeReportEvents = events
        }
      }
    }

    // Customer / portal user copies on support tickets, task comments, and time reports
    const ticketMap = new Map<string, StaffSupportTicket>()
    const taskCommentMap = new Map<string, StaffTimeTaskComment>()
    const reportMap = new Map<string, StaffTimeReport>(timeReports.map((r) => [r.id, r]))

    if (portalUserIds.size > 0 || personIds.size > 0 || emails.size > 0) {
      const customerIds = new Set<string>([...personIds, ...portalUserIds])

      if (portalUserIds.size > 0) {
        const [portalTickets, portalComments] = await Promise.all([
          targetEm.find(StaffSupportTicket, { ...base, reportedByCustomerUserId: { $in: Array.from(portalUserIds) } }),
          targetEm.find(StaffTimeTaskComment, { ...base, authorCustomerUserId: { $in: Array.from(portalUserIds) } }),
        ])
        for (const t of portalTickets) ticketMap.set(t.id, t)
        for (const c of portalComments) taskCommentMap.set(c.id, c)
      }

      if (personIds.size > 0) {
        const personIdList = Array.from(personIds)
        const [customerTasks, customerReports] = await Promise.all([
          targetEm.find(StaffTimeTask, { ...base, customerId: { $in: personIdList } }, { fields: ['id'] }),
          targetEm.find(StaffTimeReport, { ...base, customerId: { $in: personIdList } }),
        ])
        for (const r of customerReports) reportMap.set(r.id, r)

        const taskIds = customerTasks.map((t) => t.id)
        if (taskIds.length > 0) {
          const [taskTickets, taskCustomerComments] = await Promise.all([
            targetEm.find(StaffSupportTicket, { ...base, taskId: { $in: taskIds } }),
            targetEm.find(StaffTimeTaskComment, { ...base, taskId: { $in: taskIds }, authorKind: 'customer' }),
          ])
          for (const t of taskTickets) ticketMap.set(t.id, t)
          for (const c of taskCustomerComments) taskCommentMap.set(c.id, c)
        }
      }

      if (emails.size > 0 || customerIds.size > 0) {
        const candidateTickets = await targetEm.find(StaffSupportTicket, {
          ...base,
          customerSnapshot: { $ne: null },
        })
        for (const ticket of candidateTickets) {
          if (snapshotContainsAny(ticket.customerSnapshot, customerIds, emails)) {
            ticketMap.set(ticket.id, ticket)
          }
        }
      }
    }

    return {
      members,
      addresses,
      jobHistories,
      comments,
      activities,
      timesheetPreferences,
      projectMemberships,
      entryTags,
      leaveRequests,
      timeEntries,
      timeEntrySegments,
      timeReportEntries,
      timeReportEvents,
      timeReports: Array.from(reportMap.values()),
      supportTickets: Array.from(ticketMap.values()),
      taskComments: Array.from(taskCommentMap.values()),
    }
  }

  return {
    async findSubjects(scope: PrivacyScope, lookup: PrivacyLookup): Promise<PrivacySubject[]> {
      if (!scope.tenantId) return []
      const base = scopeWhere(scope)
      const found = new Map<string, PrivacySubject>()
      const add = (kind: string, id: string) => found.set(`${kind}:${id}`, { kind, id })

      const memberIds = getLookupValuesByKind(lookup, 'team_member_id').filter((id) => UUID_RE.test(id))
      if (memberIds.length > 0) {
        const rows = await em.find(StaffTeamMember, { ...base, id: { $in: memberIds } }, { fields: ['id'] })
        for (const row of rows) add('staff:team_member', row.id)
      }

      const userIds = getLookupValuesByKind(lookup, 'user_id').filter((id) => UUID_RE.test(id))
      if (userIds.length > 0) {
        const rows = await em.find(StaffTeamMember, { ...base, userId: { $in: userIds } }, { fields: ['id', 'userId'] })
        for (const row of rows) {
          add('staff:team_member', row.id)
          if (row.userId) add('auth:user', row.userId)
        }
      }

      const portalUserIds = getLookupValuesByKind(lookup, 'portal_user_id').filter((id) => UUID_RE.test(id))
      if (portalUserIds.length > 0) {
        const [tickets, comments] = await Promise.all([
          em.find(StaffSupportTicket, { ...base, reportedByCustomerUserId: { $in: portalUserIds } }, { fields: ['reportedByCustomerUserId'] }),
          em.find(StaffTimeTaskComment, { ...base, authorCustomerUserId: { $in: portalUserIds } }, { fields: ['authorCustomerUserId'] }),
        ])
        for (const t of tickets) {
          if (t.reportedByCustomerUserId) add('customer_accounts:user', t.reportedByCustomerUserId)
        }
        for (const c of comments) {
          if (c.authorCustomerUserId) add('customer_accounts:user', c.authorCustomerUserId)
        }
      }

      return Array.from(found.values())
    },

    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      const records = await resolveRecords(em, request)
      const sections = [
        ...(records.members.length > 0 ? [{ key: 'staff_team_members', records: records.members.length }] : []),
        ...(records.addresses.length > 0 ? [{ key: 'staff_team_member_addresses', records: records.addresses.length }] : []),
        ...(records.jobHistories.length > 0 ? [{ key: 'staff_team_member_job_histories', records: records.jobHistories.length }] : []),
        ...(records.comments.length > 0 ? [{ key: 'staff_team_member_comments', records: records.comments.length }] : []),
        ...(records.activities.length > 0 ? [{ key: 'staff_team_member_activities', records: records.activities.length }] : []),
        ...(records.timesheetPreferences.length > 0 ? [{ key: 'staff_timesheet_preferences', records: records.timesheetPreferences.length }] : []),
        ...(records.projectMemberships.length > 0 ? [{ key: 'staff_time_project_members', records: records.projectMemberships.length }] : []),
        ...(records.entryTags.length > 0 ? [{ key: 'staff_time_entry_tags', records: records.entryTags.length }] : []),
        ...(records.leaveRequests.length > 0 ? [{ key: 'staff_leave_requests', records: records.leaveRequests.length }] : []),
        ...(records.timeEntries.length > 0 ? [{ key: 'staff_time_entries', records: records.timeEntries.length }] : []),
        ...(records.timeEntrySegments.length > 0 ? [{ key: 'staff_time_entry_segments', records: records.timeEntrySegments.length }] : []),
        ...(records.timeReportEntries.length > 0 ? [{ key: 'staff_time_report_entries', records: records.timeReportEntries.length }] : []),
        ...(records.timeReports.length > 0 ? [{ key: 'staff_time_reports', records: records.timeReports.length }] : []),
        ...(records.supportTickets.length > 0 ? [{ key: 'staff_support_tickets', records: records.supportTickets.length }] : []),
        ...(records.taskComments.length > 0 ? [{ key: 'staff_time_task_comments', records: records.taskComments.length }] : []),
      ]
      return { sections, files: 0 }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      const records = await resolveRecords(em, request)
      const sections: PrivacyExportResult['sections'] = []
      const related: PrivacySubject[] = []

      if (request.subject?.kind === 'auth:user') {
        for (const member of records.members) {
          related.push({ kind: 'staff:team_member', id: member.id })
        }
      }

      if (records.members.length > 0) {
        sections.push({
          key: 'staff_team_members',
          records: records.members.map((m) => ({
            id: m.id,
            displayName: m.displayName,
            description: m.description ?? null,
            userId: m.userId ?? null,
            isActive: m.isActive,
            createdAt: toIso(m.createdAt),
          })),
        })
      }
      if (records.addresses.length > 0) {
        sections.push({
          key: 'staff_team_member_addresses',
          records: records.addresses.map((a) => ({
            id: a.id,
            name: a.name ?? null,
            addressLine1: a.addressLine1,
            city: a.city ?? null,
            postalCode: a.postalCode ?? null,
            country: a.country ?? null,
          })),
        })
      }
      if (records.jobHistories.length > 0) {
        sections.push({
          key: 'staff_team_member_job_histories',
          records: records.jobHistories.map((j) => ({
            id: j.id,
            name: j.name,
            companyName: j.companyName ?? null,
            description: j.description ?? null,
            startDate: toIso(j.startDate),
            endDate: toIso(j.endDate),
          })),
        })
      }
      if (records.comments.length > 0) {
        sections.push({
          key: 'staff_team_member_comments',
          records: records.comments.map((c) => ({
            id: c.id,
            body: c.body,
            createdAt: toIso(c.createdAt),
          })),
        })
      }
      if (records.activities.length > 0) {
        sections.push({
          key: 'staff_team_member_activities',
          records: records.activities.map((a) => ({
            id: a.id,
            activityType: a.activityType,
            subject: a.subject ?? null,
            body: a.body ?? null,
            occurredAt: toIso(a.occurredAt),
          })),
        })
      }
      if (records.leaveRequests.length > 0) {
        sections.push({
          key: 'staff_leave_requests',
          records: records.leaveRequests.map((l) => ({
            id: l.id,
            startDate: toIso(l.startDate),
            endDate: toIso(l.endDate),
            status: l.status,
            note: l.note ?? null,
            decisionComment: l.decisionComment ?? null,
          })),
        })
      }
      if (records.timeEntries.length > 0) {
        sections.push({
          key: 'staff_time_entries',
          records: records.timeEntries.map((e) => ({
            id: e.id,
            date: toIso(e.date),
            durationMinutes: e.durationMinutes,
            notes: e.notes ?? null,
            isBillable: e.isBillable,
          })),
        })
      }
      if (records.supportTickets.length > 0) {
        sections.push({
          key: 'staff_support_tickets',
          records: records.supportTickets.map((t) => ({
            id: t.id,
            supportReference: t.supportReference,
            customerSnapshot: t.customerSnapshot ?? null,
            customerRequestSnapshot: t.customerRequestSnapshot,
            createdAt: toIso(t.createdAt),
          })),
        })
      }
      if (records.taskComments.length > 0) {
        sections.push({
          key: 'staff_time_task_comments',
          records: records.taskComments.map((c) => ({
            id: c.id,
            taskId: c.taskId,
            body: c.body,
            authorDisplaySnapshot: c.authorDisplaySnapshot ?? null,
            createdAt: toIso(c.createdAt),
          })),
        })
      }

      return { sections, related: related.length > 0 ? related : undefined }
    },

    async eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      const runErase = async (ownerEm: EntityManager): Promise<PrivacyEraseResult> => {
        const records = await resolveRecords(ownerEm, request)
        const mode = resolveEffectiveEraseMode(opts, 'anonymize')
        const fallbackToAnonymize = opts.fallbackToAnonymize === true

        const isCustomerSubject =
          request.subject?.kind === 'customers:person' || request.subject?.kind === 'customer_accounts:user'

        const retained: PrivacyRetainedEntry[] = []
        const blockers: PrivacyEraseBlocker[] = []

        if (!isCustomerSubject && records.members.length > 0) {
          const pushRetained = (table: string, count: number) => {
            if (count <= 0) return
            retained.push({
              table,
              count,
              reason: 'legal_retention',
              retainedUntil: null,
              ...(request.subject ? { subject: request.subject } : {}),
            })
          }
          pushRetained('staff_team_members', records.members.length)
          pushRetained('staff_leave_requests', records.leaveRequests.length)
          pushRetained('staff_time_entries', records.timeEntries.length)
          pushRetained('staff_time_entry_segments', records.timeEntrySegments.length)
          pushRetained('staff_time_report_entries', records.timeReportEntries.length)
          pushRetained('staff_time_report_events', records.timeReportEvents.length)
          pushRetained('staff_time_reports', records.timeReports.length)

          if (mode === 'hard_delete' && !fallbackToAnonymize) {
            blockers.push({
              table: 'staff_team_members',
              count: records.members.length,
              reason: 'legal_retention',
              retainedUntil: null,
              canFallbackAnonymize: true,
              ...(request.subject ? { subject: request.subject } : {}),
            })
          }
        }

        const decidedLeaveRequests = records.leaveRequests.filter(
          (l) => (l.status === 'approved' || l.status === 'rejected') && (l.note != null || l.decisionComment != null),
        )
        const customerReportsToScrub = isCustomerSubject
          ? records.timeReports.filter((r) => r.customerSnapshot != null)
          : []

        const touched: PrivacyRecordRef[] = []
        const deletedRefs: PrivacyRecordRef[] = []
        const anonymizedRefs: PrivacyRecordRef[] = []
        const pushDeleted = (entityType: string, recordId: string, organizationId: string) => {
          const ref: PrivacyRecordRef = { entityType, recordId, organizationId }
          touched.push(ref)
          deletedRefs.push(ref)
        }
        const pushAnonymized = (entityType: string, recordId: string, organizationId: string) => {
          const ref: PrivacyRecordRef = { entityType, recordId, organizationId }
          touched.push(ref)
          anonymizedRefs.push(ref)
        }

        for (const a of records.addresses) pushDeleted('staff:staff_team_member_address', a.id, a.organizationId)
        for (const j of records.jobHistories) pushDeleted('staff:staff_team_member_job_history', j.id, j.organizationId)
        for (const c of records.comments) pushDeleted('staff:staff_team_member_comment', c.id, c.organizationId)
        for (const a of records.activities) pushDeleted('staff:staff_team_member_activity', a.id, a.organizationId)
        for (const p of records.timesheetPreferences) pushDeleted('staff:staff_timesheet_preference', p.id, p.organizationId)
        for (const m of records.projectMemberships) pushDeleted('staff:staff_time_project_member', m.id, m.organizationId)
        for (const t of records.entryTags) pushDeleted('staff:staff_time_entry_tag', t.id, t.organizationId)

        for (const l of decidedLeaveRequests) pushAnonymized('staff:staff_leave_request', l.id, l.organizationId)
        for (const t of records.supportTickets) pushAnonymized('staff:staff_support_ticket', t.id, t.organizationId)
        for (const c of records.taskComments) pushAnonymized('staff:staff_time_task_comment', c.id, c.organizationId)
        for (const r of customerReportsToScrub) pushAnonymized('staff:staff_time_report', r.id, r.organizationId)

        const tableBreakdown: PrivacyEraseTableBreakdown[] = [
          ...(records.addresses.length > 0 ? [{ table: 'staff_team_member_addresses', action: 'delete' as const, count: records.addresses.length }] : []),
          ...(records.jobHistories.length > 0 ? [{ table: 'staff_team_member_job_histories', action: 'delete' as const, count: records.jobHistories.length }] : []),
          ...(records.comments.length > 0 ? [{ table: 'staff_team_member_comments', action: 'delete' as const, count: records.comments.length }] : []),
          ...(records.activities.length > 0 ? [{ table: 'staff_team_member_activities', action: 'delete' as const, count: records.activities.length }] : []),
          ...(records.timesheetPreferences.length > 0 ? [{ table: 'staff_timesheet_preferences', action: 'delete' as const, count: records.timesheetPreferences.length }] : []),
          ...(records.projectMemberships.length > 0 ? [{ table: 'staff_time_project_members', action: 'delete' as const, count: records.projectMemberships.length }] : []),
          ...(records.entryTags.length > 0 ? [{ table: 'staff_time_entry_tags', action: 'delete' as const, count: records.entryTags.length }] : []),
          ...(decidedLeaveRequests.length > 0 ? [{ table: 'staff_leave_requests', action: 'anonymize' as const, count: decidedLeaveRequests.length }] : []),
          ...(records.supportTickets.length > 0 ? [{ table: 'staff_support_tickets', action: 'anonymize' as const, count: records.supportTickets.length }] : []),
          ...(records.taskComments.length > 0 ? [{ table: 'staff_time_task_comments', action: 'anonymize' as const, count: records.taskComments.length }] : []),
          ...(customerReportsToScrub.length > 0 ? [{ table: 'staff_time_reports', action: 'anonymize' as const, count: customerReportsToScrub.length }] : []),
          ...retained.map((entry) => ({
            table: entry.table,
            action: (blockers.length > 0 ? 'blocked' : 'retain') as 'blocked' | 'retain',
            count: entry.count,
            reason: entry.reason,
          })),
        ]

        if (opts.dryRun || blockers.length > 0) {
          return {
            deleted: blockers.length > 0 ? 0 : deletedRefs.length,
            anonymized: blockers.length > 0 ? 0 : anonymizedRefs.length,
            retained,
            touched: blockers.length > 0 ? [] : touched,
            filesToDelete: [],
            deletedRefs: blockers.length > 0 ? [] : deletedRefs,
            anonymizedRefs: blockers.length > 0 ? [] : anonymizedRefs,
            blockers,
            tableBreakdown,
          }
        }

        if (records.addresses.length > 0) {
          await ownerEm.nativeDelete(StaffTeamMemberAddress, { id: { $in: records.addresses.map((r) => r.id) } })
        }
        if (records.jobHistories.length > 0) {
          await ownerEm.nativeDelete(StaffTeamMemberJobHistory, { id: { $in: records.jobHistories.map((r) => r.id) } })
        }
        if (records.comments.length > 0) {
          await ownerEm.nativeDelete(StaffTeamMemberComment, { id: { $in: records.comments.map((r) => r.id) } })
        }
        if (records.activities.length > 0) {
          await ownerEm.nativeDelete(StaffTeamMemberActivity, { id: { $in: records.activities.map((r) => r.id) } })
        }
        if (records.timesheetPreferences.length > 0) {
          await ownerEm.nativeDelete(StaffTimesheetPreference, { id: { $in: records.timesheetPreferences.map((r) => r.id) } })
        }
        if (records.projectMemberships.length > 0) {
          await ownerEm.nativeDelete(StaffTimeProjectMember, { id: { $in: records.projectMemberships.map((r) => r.id) } })
        }
        if (records.entryTags.length > 0) {
          await ownerEm.nativeDelete(StaffTimeEntryTag, { id: { $in: records.entryTags.map((r) => r.id) } })
        }

        for (const leave of decidedLeaveRequests) {
          leave.note = null
          leave.decisionComment = null
        }

        for (const ticket of records.supportTickets) {
          ticket.customerSnapshot = null
          ticket.reportedByCustomerUserId = null
          ticket.customerRequestSnapshot = { subject: '', body: '' }
        }

        for (const comment of records.taskComments) {
          comment.body = ''
          comment.authorCustomerUserId = null
          comment.authorDisplaySnapshot = null
        }

        for (const report of customerReportsToScrub) {
          report.customerSnapshot = null
        }

        await ownerEm.flush()

        return {
          deleted: deletedRefs.length,
          anonymized: anonymizedRefs.length,
          retained,
          touched,
          filesToDelete: [],
          deletedRefs,
          anonymizedRefs,
          blockers: [],
          tableBreakdown,
        }
      }

      if (!opts.dryRun && opts.execution?.withReceipt) {
        return opts.execution.withReceipt('erase', (tx) => runErase(tx))
      }
      return runErase(em)
    },
  }
}
