import type { EntityManager, EntityName, FilterQuery, QueryOrderMap } from '@mikro-orm/postgresql'
import { readAddressCoordinates } from './addressCoordinates'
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
  StaffTimeProject,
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

// Encrypted snapshots cannot be filtered in SQL. Read a bounded page outside the
// identity map, then load only matches as managed records for transactional erasure.
async function matchingSnapshotIds<Row extends { id: string; customerSnapshot?: Record<string, unknown> | null }>(
  em: EntityManager, entity: EntityName<Row>, scope: PrivacyScope, ids: Set<string>, emails: Set<string>,
): Promise<string[]> {
  const matches: string[] = []
  if (!ids.size && !emails.size) return matches
  const limit = 100
  let cursor: string | undefined
  for (;;) {
    const where = {
      ...scopeWhere(scope), customerSnapshot: { $ne: null }, ...(cursor ? { id: { $gt: cursor } } : {}),
    }
    const rows = await findWithDecryption<Row>(em, entity, where as FilterQuery<Row>, {
      fields: ['id', 'tenantId', 'organizationId', 'customerSnapshot'],
      orderBy: { id: 'asc' } as QueryOrderMap<Row>, limit, disableIdentityMap: true,
    }, scope)
    for (const row of rows) {
      if (snapshotContainsAny(row.customerSnapshot, ids, emails)) matches.push(row.id)
    }
    if (rows.length < limit) return matches
    cursor = rows[rows.length - 1].id
  }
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
  portalTasks: StaffTimeTask[]
  customerProjects: StaffTimeProject[]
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
      portalTasks: [],
      customerProjects: [],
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

    // A linked subject gets its own request. Do not mix HR and customer
    // records when the privacy orchestrator passes a shared identifier set.
    if (subject?.kind === 'auth:user' || subject?.kind === 'staff:team_member') {
      personIds.clear()
      portalUserIds.clear()
      emails.clear()
    } else if (subject) {
      memberIds.clear()
      userIds.clear()
    }

    const memberFilters: Record<string, unknown>[] = []
    if (memberIds.size > 0) memberFilters.push({ id: { $in: Array.from(memberIds) } })
    if (userIds.size > 0) memberFilters.push({ userId: { $in: Array.from(userIds) } })

    const members: StaffTeamMember[] = memberFilters.length > 0
      ? await findWithDecryption(targetEm, StaffTeamMember, { ...base, $or: memberFilters } as never, undefined, decryptScope)
      : []

    const resolvedMemberIds = members.map((m) => m.id)
    for (const member of members) if (member.userId) userIds.add(member.userId)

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
            findWithDecryption<StaffTimeReport>(targetEm, StaffTimeReport, { ...base, id: { $in: reportIds } }, undefined, decryptScope),
            targetEm.find(StaffTimeReportEvent, { ...base, reportId: { $in: reportIds } }),
          ])
          timeReports = reports
          timeReportEvents = events
        }
      }
    }

    const taskCommentMap = new Map<string, StaffTimeTaskComment>()
    const ticketMap = new Map<string, StaffSupportTicket>()
    const taskMap = new Map<string, StaffTimeTask>()
    const reportMap = new Map<string, StaffTimeReport>(timeReports.map((r) => [r.id, r]))
    let customerProjects: StaffTimeProject[] = []

    if (userIds.size || portalUserIds.size) {
      const comments = await findWithDecryption(targetEm, StaffTimeTaskComment, {
        ...base,
        $or: [
          ...(userIds.size ? [{ authorUserId: { $in: [...userIds] } }] : []),
          ...(portalUserIds.size ? [{ authorCustomerUserId: { $in: [...portalUserIds] } }] : []),
        ],
      }, undefined, decryptScope)
      for (const comment of comments) taskCommentMap.set(comment.id, comment)
    }

    if (portalUserIds.size || personIds.size || emails.size) {
      const [ticketIds, projectIds, reportIds] = await Promise.all([
        matchingSnapshotIds(targetEm, StaffSupportTicket, request.scope, new Set([...personIds, ...portalUserIds]), emails),
        matchingSnapshotIds(targetEm, StaffTimeProject, request.scope, new Set(), emails),
        matchingSnapshotIds(targetEm, StaffTimeReport, request.scope, new Set(), emails),
      ])
      const byCustomer = personIds.size ? [{ customerId: { $in: [...personIds] } }] : []
      if (personIds.size || projectIds.length) {
        customerProjects = await findWithDecryption<StaffTimeProject>(targetEm, StaffTimeProject, {
          ...base, $or: [...byCustomer, { id: { $in: projectIds } }],
        }, undefined, decryptScope)
      }
      if (personIds.size || reportIds.length) {
        const reports = await findWithDecryption<StaffTimeReport>(targetEm, StaffTimeReport, {
          ...base, $or: [...byCustomer, { id: { $in: reportIds } }],
        }, undefined, decryptScope)
        for (const report of reports) reportMap.set(report.id, report)
      }
      if (personIds.size) {
        const tasks = await findWithDecryption(targetEm, StaffTimeTask, {
          ...base, source: 'portal', customerId: { $in: [...personIds] },
        }, undefined, decryptScope)
        for (const task of tasks) taskMap.set(task.id, task)
      }

      const ticketFilters = [
        ...(portalUserIds.size ? [{ reportedByCustomerUserId: { $in: [...portalUserIds] } }] : []),
        ...(ticketIds.length ? [{ id: { $in: ticketIds } }] : []),
        ...(taskMap.size ? [{ taskId: { $in: [...taskMap.keys()] } }] : []),
      ]
      if (ticketFilters.length) {
        const tickets = await findWithDecryption<StaffSupportTicket>(targetEm, StaffSupportTicket, {
          ...base, $or: ticketFilters,
        }, undefined, decryptScope)
        for (const ticket of tickets) ticketMap.set(ticket.id, ticket)
        const taskIds = tickets.map(ticket => ticket.taskId).filter(id => !taskMap.has(id))
        if (taskIds.length) {
          const tasks = await findWithDecryption(targetEm, StaffTimeTask, {
            ...base, source: 'portal', id: { $in: taskIds },
          }, undefined, decryptScope)
          for (const task of tasks) taskMap.set(task.id, task)
        }
      }
      // A person may own a ticket reported from multiple portal accounts. Only
      // resolve customer comments on their own tasks, never internal discussion.
      if (personIds.size && taskMap.size) {
        const customerTasks = [...taskMap.values()].filter(task => task.customerId && personIds.has(task.customerId))
        const comments = await findWithDecryption(targetEm, StaffTimeTaskComment, {
          ...base, taskId: { $in: customerTasks.map(task => task.id) }, authorKind: 'customer',
        }, undefined, decryptScope)
        for (const comment of comments) taskCommentMap.set(comment.id, comment)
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
      portalTasks: Array.from(taskMap.values()),
      customerProjects,
      taskComments: Array.from(taskCommentMap.values()),
    }
  }

  return {
    async findSubjects(scope: PrivacyScope, lookup: PrivacyLookup): Promise<PrivacySubject[]> {
      if (!scope.tenantId) return []
      const records = await resolveRecords(em, { scope, lookup })
      const found = new Map<string, PrivacySubject>()
      const add = (kind: string, id?: string | null) => {
        if (id && UUID_RE.test(id)) found.set(`${kind}:${id}`, { kind, id })
      }
      for (const member of records.members) {
        add('staff:team_member', member.id)
        add('auth:user', member.userId)
      }
      for (const ticket of records.supportTickets) add('customer_accounts:user', ticket.reportedByCustomerUserId)
      for (const comment of records.taskComments) {
        add('customer_accounts:user', comment.authorCustomerUserId)
        add('auth:user', comment.authorUserId)
      }
      for (const record of [...records.portalTasks, ...records.customerProjects, ...records.timeReports]) {
        if ('customerSnapshot' in record && record.customerSnapshot?.kind === 'company') continue
        if (record instanceof StaffTimeReport && records.members.length) continue
        add('customers:person', record.customerId)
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
        ...(records.timeReportEvents.length > 0 ? [{ key: 'staff_time_report_events', records: records.timeReportEvents.length }] : []),
        ...(records.portalTasks.length > 0 ? [{ key: 'staff_time_tasks', records: records.portalTasks.length }] : []),
        ...(records.customerProjects.length > 0 ? [{ key: 'staff_time_projects', records: records.customerProjects.length }] : []),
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
            purpose: a.purpose ?? null,
            companyName: a.companyName ?? null,
            addressLine1: a.addressLine1,
            addressLine2: a.addressLine2 ?? null,
            region: a.region ?? null,
            buildingNumber: a.buildingNumber ?? null,
            flatNumber: a.flatNumber ?? null,
            ...readAddressCoordinates(a),
            isPrimary: a.isPrimary,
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
            unavailabilityReasonValue: l.unavailabilityReasonValue ?? null,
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

      const project = <Row extends object>(key: string, rows: Row[], ...fields: (keyof Row & string)[]) => {
        if (!rows.length) return
        sections.push({
          key,
          records: rows.map(row => Object.fromEntries(fields.map(field => {
            const value = row[field]
            return [field, value instanceof Date ? toIso(value) : value ?? null]
          }))),
        })
      }
      project('staff_timesheet_preferences', records.timesheetPreferences, 'id', 'staffMemberId', 'lastProjectId', 'createdAt')
      project('staff_time_project_members', records.projectMemberships, 'id', 'timeProjectId', 'role', 'status', 'assignedStartDate', 'assignedEndDate', 'isAssigner', 'showInGrid')
      project('staff_time_entry_tags', records.entryTags, 'id', 'timeEntryId', 'tagId')
      project('staff_time_entry_segments', records.timeEntrySegments, 'id', 'timeEntryId', 'segmentType', 'startedAt', 'endedAt')
      project('staff_time_report_entries', records.timeReportEntries, 'id', 'reportId', 'timeEntryId', 'frozenRawMinutes', 'frozenRoundedMinutes', 'frozenIsBillable')
      project('staff_time_report_events', records.timeReportEvents, 'id', 'reportId', 'eventType', 'createdAt')
      const customer = request.subject?.kind === 'customers:person' || request.subject?.kind === 'customer_accounts:user'
      if (customer) {
        project('staff_time_reports', records.timeReports, 'id', 'reference', 'periodFrom', 'periodTo', 'status', 'customerSnapshot')
      } else {
        project('staff_time_reports', records.timeReports, 'id', 'reference', 'periodFrom', 'periodTo', 'status')
      }
      project('staff_time_projects', records.customerProjects, 'id', 'customerId', 'customerSnapshot')
      // Staff may have edited the task. The customer's original subject and
      // description are already exported from the immutable request snapshot.
      project('staff_time_tasks', records.portalTasks, 'id', 'reference', 'customerId', 'createdAt')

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

        const membersToScrub = records.members.filter(member =>
          member.userId || member.displayName !== '[redacted]' || member.description != null || member.tags.length > 0,
        )
        const entriesToScrub = records.timeEntries.filter(entry => entry.notes != null)
        const leavesToScrub = records.leaveRequests.filter(leave =>
          leave.note != null || leave.decisionComment != null || leave.unavailabilityReasonValue != null,
        )
        const customerProjectsToScrub = records.customerProjects.filter(project => project.customerSnapshot != null)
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

        for (const m of membersToScrub) pushAnonymized('staff:staff_team_member', m.id, m.organizationId)
        for (const e of entriesToScrub) pushAnonymized('staff:staff_time_entry', e.id, e.organizationId)
        for (const p of customerProjectsToScrub) pushAnonymized('staff:staff_time_project', p.id, p.organizationId)
        for (const t of records.portalTasks) pushAnonymized('staff:staff_time_task', t.id, t.organizationId)
        for (const l of leavesToScrub) pushAnonymized('staff:staff_leave_request', l.id, l.organizationId)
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
          ...(membersToScrub.length ? [{ table: 'staff_team_members', action: 'anonymize' as const, count: membersToScrub.length }] : []),
          ...(entriesToScrub.length ? [{ table: 'staff_time_entries', action: 'anonymize' as const, count: entriesToScrub.length }] : []),
          ...(customerProjectsToScrub.length ? [{ table: 'staff_time_projects', action: 'anonymize' as const, count: customerProjectsToScrub.length }] : []),
          ...(records.portalTasks.length ? [{ table: 'staff_time_tasks', action: 'anonymize' as const, count: records.portalTasks.length }] : []),
          ...(leavesToScrub.length > 0 ? [{ table: 'staff_leave_requests', action: 'anonymize' as const, count: leavesToScrub.length }] : []),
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
          await ownerEm.nativeDelete(StaffTeamMemberAddress, { ...scopeWhere(request.scope), id: { $in: records.addresses.map((r) => r.id) } })
        }
        if (records.jobHistories.length > 0) {
          await ownerEm.nativeDelete(StaffTeamMemberJobHistory, { ...scopeWhere(request.scope), id: { $in: records.jobHistories.map((r) => r.id) } })
        }
        if (records.comments.length > 0) {
          await ownerEm.nativeDelete(StaffTeamMemberComment, { ...scopeWhere(request.scope), id: { $in: records.comments.map((r) => r.id) } })
        }
        if (records.activities.length > 0) {
          await ownerEm.nativeDelete(StaffTeamMemberActivity, { ...scopeWhere(request.scope), id: { $in: records.activities.map((r) => r.id) } })
        }
        if (records.timesheetPreferences.length > 0) {
          await ownerEm.nativeDelete(StaffTimesheetPreference, { ...scopeWhere(request.scope), id: { $in: records.timesheetPreferences.map((r) => r.id) } })
        }
        if (records.projectMemberships.length > 0) {
          await ownerEm.nativeDelete(StaffTimeProjectMember, { ...scopeWhere(request.scope), id: { $in: records.projectMemberships.map((r) => r.id) } })
        }
        if (records.entryTags.length > 0) {
          await ownerEm.nativeDelete(StaffTimeEntryTag, { ...scopeWhere(request.scope), id: { $in: records.entryTags.map((r) => r.id) } })
        }

        for (const member of membersToScrub) {
          member.displayName = '[redacted]'
          member.description = null
          member.tags = []
          member.userId = null
          member.isActive = false
        }
        for (const entry of entriesToScrub) entry.notes = null
        for (const project of customerProjectsToScrub) project.customerSnapshot = null
        for (const task of records.portalTasks) {
          task.title = '[redacted]'
          task.description = null
          task.customerId = null
        }
        for (const leave of leavesToScrub) {
          leave.unavailabilityReasonValue = null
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
          comment.authorUserId = null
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
