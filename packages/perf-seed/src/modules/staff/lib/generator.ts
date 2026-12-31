import {
  createRng,
  seedRecordId,
  type CustomFieldDraft,
  type SqlRow,
} from '@open-mercato/shared/lib/perfSeed'
import {
  divideMoney,
  multiplyMoney,
  restoreMoney,
  serializeMoney,
  sumMoney,
} from '@open-mercato/shared/lib/money'
import { E } from '@open-mercato/core/generated/entities.ids.generated'
import { roundMinutes } from '@open-mercato/core/modules/staff/lib/time-tracking/rounding'
import { formatTaskReference } from '@open-mercato/core/modules/staff/lib/timesheets-tasks/taskReference'
import { REPORT_REFERENCE_PREFIX } from '@open-mercato/core/modules/staff/lib/timesheets-reports/reportReference'
import type {
  StaffLeaveRequestStatus,
  StaffSupportPortalStatus,
  StaffTimeReportGrouping,
  StaffTimeReportNonBillableMode,
  StaffTimeReportPeriodKind,
  StaffTimeReportStatus,
} from '@open-mercato/core/modules/staff/data/entities'
import {
  ACTIVITY_OUTCOMES,
  CITIES,
  EMPLOYMENT_TYPES,
  FIRST_NAMES,
  LAST_NAME_HEADS,
  LAST_NAME_TAILS,
  LEAVE_REASONS,
  LEAVE_REQUEST_STATUSES,
  MEMBER_TAG_POOL,
  PREVIOUS_EMPLOYERS,
  REPORT_GROUPINGS,
  REPORT_NONBILLABLE_MODES,
  REPORT_PERIOD_KINDS,
  REPORT_STATUSES,
  SUPPORT_PORTAL_STATUS_BY_TASK_SLUG,
  TIME_ENTRY_DURATIONS,
  TIME_ENTRY_SOURCES,
  TIMEZONES,
  UNIQUE_SURNAME_PREFIX,
  WORK_MODES,
} from './profile'
import type {
  GeneratedEntryBatch,
  GeneratedMemberBatch,
  GeneratedReportBatch,
  GeneratedTaskBatch,
  StaffGeneratorContext,
  StaffProjectRef,
} from './types'

const DAY_MS = 86_400_000
const MINUTE_MS = 60_000

const TASK_TITLES = [
  'API pagination and index audit',
  'Customer onboarding workflow refinement',
  'Timesheet export formatting check',
  'Permission guard review for portal routes',
  'Scheduled report reconciliation pass',
  'Telemetry alert threshold tuning',
  'SSO session refresh hardening',
  'Mobile quick-log keyboard polish',
  'Billing rate override edge-case test',
  'Database query plan baseline capture',
] as const

const ENTRY_NOTE_TEMPLATES = [
  'Implemented service validation and regression assertions',
  'Reviewed sprint deliverable and resolved QA feedback',
  'Paired with stakeholder team on milestone acceptance',
  'Investigated production trace and tuned query filters',
  'Prepared technical handoff notes and deployment checklist',
  'Completed code review and updated integration fixtures',
] as const

const SUPPORT_SUBJECTS = [
  'Unable to export monthly timesheet summary',
  'Permission error when assigning project lead',
  'Clarification requested on billable rounding policy',
  'Need onboarding access for new team member',
  'Invoice reconciliation mismatch on Q3 retainer',
] as const

function addDays(base: Date, days: number): Date {
  return new Date(base.getTime() + days * DAY_MS)
}

function utcMidnight(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 0, 0, 0, 0))
}

function isoDateOnly(date: Date): string {
  return date.toISOString().slice(0, 10)
}

function namespaceTag(namespace: string): string {
  return seedRecordId(namespace, 'ns-tag').replace(/-/g, '').slice(0, 6).toUpperCase()
}

export function customFieldRowId(namespace: string, draft: CustomFieldDraft): string {
  return seedRecordId(namespace, 'cfv', draft.entityId, draft.recordId, draft.fieldKey)
}

export function computeTimeEntryMoneyAmount(input: {
  isBillable: boolean
  roundedMinutes: number
  rateAmount: string | null
  currencyCode: string
}): string | null {
  if (!input.isBillable || input.rateAmount === null) return null
  const rate = restoreMoney({
    amount: input.rateAmount,
    currencyCode: input.currencyCode,
    currencyDecimalPlaces: 2,
  })
  const gross = multiplyMoney(rate, input.roundedMinutes)
  const rounded = divideMoney(gross, 60, { decimalPlaces: 2, mode: 'halfUp' })
  return serializeMoney(rounded).amount
}

export function sumMoneyAmounts(currencyCode: string, amounts: readonly (string | null | undefined)[]): string {
  const zero = restoreMoney({ amount: '0', currencyCode, currencyDecimalPlaces: 2 })
  const items = amounts
    .filter((amount): amount is string => typeof amount === 'string' && amount.length > 0)
    .map((amount) => restoreMoney({ amount, currencyCode, currencyDecimalPlaces: 2 }))
  return serializeMoney(sumMoney(zero.currency, items)).amount
}

export type PlannedTeamMember = {
  index: number
  id: string
  firstName: string
  lastName: string
  uniqueSurname: boolean
  displayName: string
  teamIndex: number
  teamId: string
  roleIds: string[]
  tags: string[]
  userId: string | null
  isActive: boolean
  projectIndices: number[]
  hourlyRate: string
  currencyCode: string
  employmentDate: string
  employmentType: (typeof EMPLOYMENT_TYPES)[number]
  workMode: (typeof WORK_MODES)[number]
  yearsOfExperience: number
  onboarded: boolean
  addressCount: number
  jobHistoryCount: number
  commentCount: number
  activityCount: number
  leaveCount: number
  createdAt: Date
}

export function planTeamMember(ctx: StaffGeneratorContext, memberIndex: number): PlannedTeamMember {
  const rng = createRng(`${ctx.namespace}|member|${memberIndex}`)
  const id = seedRecordId(ctx.namespace, 'member', memberIndex)
  const firstName = FIRST_NAMES[memberIndex % FIRST_NAMES.length]
  const uniqueSurname = memberIndex % Math.max(1, Math.round(1 / ctx.profile.uniqueSurnameRate)) === 0
  const lastName = uniqueSurname
    ? `${UNIQUE_SURNAME_PREFIX}${String(memberIndex + 1).padStart(6, '0')}`
    : `${LAST_NAME_HEADS[rng.int(0, LAST_NAME_HEADS.length - 1)]}${LAST_NAME_TAILS[rng.int(0, LAST_NAME_TAILS.length - 1)]}`
  const displayName = `${firstName} ${lastName}`

  const teamIndex = memberIndex % ctx.refs.teams.length
  const team = ctx.refs.teams[teamIndex]
  const teamRoles = ctx.refs.roles.filter((role) => role.teamId === team.id)
  const primaryRole = teamRoles[memberIndex % teamRoles.length] ?? ctx.refs.roles[memberIndex % ctx.refs.roles.length]
  const secondaryRole =
    teamRoles.length > 1 && memberIndex % 3 === 0
      ? teamRoles[(memberIndex + 1) % teamRoles.length]
      : null
  const roleIds = secondaryRole && secondaryRole.id !== primaryRole.id
    ? [primaryRole.id, secondaryRole.id]
    : [primaryRole.id]

  const tagCount = 1 + (memberIndex % 3)
  const tagIndices = rng.distinctIndices(MEMBER_TAG_POOL.length, tagCount, () => rng.int(0, MEMBER_TAG_POOL.length - 1))
  const tags = tagIndices.map((idx) => MEMBER_TAG_POOL[idx])

  const userId = memberIndex < ctx.refs.owners.length ? ctx.refs.owners[memberIndex] : null
  const isActive = memberIndex % 10 !== 9

  const primaryProjectIndex = memberIndex % ctx.refs.projects.length
  const projectIndices = [primaryProjectIndex]
  if (ctx.refs.projects.length > 1 && memberIndex % 2 === 0) {
    projectIndices.push((primaryProjectIndex + 1) % ctx.refs.projects.length)
  }

  const currencyCode = ctx.profile.currencies[memberIndex % ctx.profile.currencies.length]
  const hourlyRateMoney = restoreMoney({
    amount: String(95 + (memberIndex % 12) * 10),
    currencyCode,
    currencyDecimalPlaces: 2,
  })
  const hourlyRate = serializeMoney(hourlyRateMoney).amount
  const employmentDate = isoDateOnly(addDays(ctx.anchor, -(180 + (memberIndex % 1000))))
  const employmentType = EMPLOYMENT_TYPES[memberIndex % EMPLOYMENT_TYPES.length]
  const workMode = WORK_MODES[memberIndex % WORK_MODES.length]
  const yearsOfExperience = 1 + (memberIndex % 15)
  const onboarded = memberIndex % 8 !== 7
  const createdAt = addDays(ctx.anchor, -(90 - (memberIndex % 60)))

  return {
    index: memberIndex,
    id,
    firstName,
    lastName,
    uniqueSurname,
    displayName,
    teamIndex,
    teamId: team.id,
    roleIds,
    tags,
    userId,
    isActive,
    projectIndices,
    hourlyRate,
    currencyCode,
    employmentDate,
    employmentType,
    workMode,
    yearsOfExperience,
    onboarded,
    addressCount: memberIndex % 3 === 0 ? 2 : 1,
    jobHistoryCount: memberIndex % 2 === 0 ? 2 : 1,
    commentCount: memberIndex % 2 === 0 ? 2 : 1,
    activityCount: 1 + (memberIndex % 2),
    leaveCount: memberIndex % 3 === 0 ? 2 : 1,
    createdAt,
  }
}

export function buildMemberBatch(
  ctx: StaffGeneratorContext,
  start: number,
  end: number,
): GeneratedMemberBatch {
  const safeStart = Math.max(0, start)
  const safeEnd = Math.min(ctx.memberCount, end)
  const rows: GeneratedMemberBatch['rows'] = {
    staff_team_members: [],
    staff_team_member_addresses: [],
    staff_team_member_job_histories: [],
    staff_team_member_comments: [],
    staff_team_member_activities: [],
    staff_leave_requests: [],
    staff_time_project_members: [],
    staff_timesheet_preferences: [],
  }
  const customFields: CustomFieldDraft[] = []

  const { addressTypes, activityTypes } = ctx.refs.dictionaries
  const { owners, projects } = ctx.refs

  for (let memberIndex = safeStart; memberIndex < safeEnd; memberIndex += 1) {
    const plan = planTeamMember(ctx, memberIndex)
    const authorUserId = owners.length > 0 ? owners[memberIndex % owners.length] : null

    rows.staff_team_members.push({
      id: plan.id,
      tenant_id: ctx.scope.tenantId,
      organization_id: ctx.scope.organizationId,
      team_id: plan.teamId,
      display_name: plan.displayName,
      description: `${plan.displayName} — ${plan.employmentType.replace('_', ' ')} specialist (${plan.workMode}).`,
      user_id: plan.userId,
      role_ids: JSON.stringify(plan.roleIds),
      tags: JSON.stringify(plan.tags),
      availability_rule_set_id: null,
      is_active: plan.isActive,
      created_at: plan.createdAt,
      updated_at: plan.createdAt,
      deleted_at: null,
    })

    customFields.push(
      { entityId: E.staff.staff_team_member, recordId: plan.id, fieldKey: 'hourly_rate', value: Number(plan.hourlyRate) },
      { entityId: E.staff.staff_team_member, recordId: plan.id, fieldKey: 'currency_code', value: plan.currencyCode },
      { entityId: E.staff.staff_team_member, recordId: plan.id, fieldKey: 'employment_date', value: plan.employmentDate },
      { entityId: E.staff.staff_team_member, recordId: plan.id, fieldKey: 'employment_type', value: plan.employmentType },
      { entityId: E.staff.staff_team_member, recordId: plan.id, fieldKey: 'onboarded', value: plan.onboarded },
      { entityId: E.staff.staff_team_member, recordId: plan.id, fieldKey: 'years_of_experience', value: plan.yearsOfExperience },
      { entityId: E.staff.staff_team_member, recordId: plan.id, fieldKey: 'work_mode', value: plan.workMode },
      {
        entityId: E.staff.staff_team_member,
        recordId: plan.id,
        fieldKey: 'bio',
        value: `${plan.displayName} brings ${plan.yearsOfExperience} years of delivery experience.`,
      },
    )

    for (let addrOrdinal = 0; addrOrdinal < plan.addressCount; addrOrdinal += 1) {
      const city = CITIES[(memberIndex + addrOrdinal) % CITIES.length]
      const purposeEntry = addressTypes[(memberIndex + addrOrdinal) % addressTypes.length]
      const addressId = seedRecordId(ctx.namespace, 'member-address', memberIndex, addrOrdinal)
      rows.staff_team_member_addresses.push({
        id: addressId,
        tenant_id: ctx.scope.tenantId,
        organization_id: ctx.scope.organizationId,
        member_id: plan.id,
        name: addrOrdinal === 0 ? 'Primary address' : 'Secondary office',
        purpose: purposeEntry.value,
        company_name: purposeEntry.value === 'job address' ? 'Open Mercato' : null,
        address_line1: `${10 + ((memberIndex * 7 + addrOrdinal) % 890)} Meridian Ave`,
        address_line2: addrOrdinal === 1 ? `Suite ${100 + (memberIndex % 40)}` : null,
        city: city.city,
        region: city.region,
        postal_code: city.postalCode,
        country: city.country,
        building_number: String(1 + (memberIndex % 50)),
        flat_number: addrOrdinal === 0 ? String(1 + (memberIndex % 20)) : null,
        latitude: city.lat,
        longitude: city.lon,
        is_primary: addrOrdinal === 0,
        created_at: plan.createdAt,
        updated_at: plan.createdAt,
      })
    }

    for (let jobOrdinal = 0; jobOrdinal < plan.jobHistoryCount; jobOrdinal += 1) {
      const jobId = seedRecordId(ctx.namespace, 'member-job', memberIndex, jobOrdinal)
      const isCurrent = jobOrdinal === 0
      const startDate = utcMidnight(addDays(ctx.anchor, -(isCurrent ? 365 + (memberIndex % 365) : 900 + (memberIndex % 365))))
      const endDate = isCurrent ? null : utcMidnight(addDays(startDate, 450))
      rows.staff_team_member_job_histories.push({
        id: jobId,
        tenant_id: ctx.scope.tenantId,
        organization_id: ctx.scope.organizationId,
        member_id: plan.id,
        name: isCurrent ? 'Staff Specialist' : 'Associate Engineer',
        company_name: isCurrent ? 'Open Mercato' : PREVIOUS_EMPLOYERS[(memberIndex + jobOrdinal) % PREVIOUS_EMPLOYERS.length],
        description: isCurrent
          ? 'Leads technical execution and sprint reviews.'
          : 'Delivered core platform modules and customer integrations.',
        start_date: startDate,
        end_date: endDate,
        created_at: plan.createdAt,
        updated_at: plan.createdAt,
      })
    }

    for (let commentOrdinal = 0; commentOrdinal < plan.commentCount; commentOrdinal += 1) {
      const commentId = seedRecordId(ctx.namespace, 'member-comment', memberIndex, commentOrdinal)
      const commentAt = addDays(ctx.anchor, -((memberIndex + commentOrdinal * 5) % 45))
      rows.staff_team_member_comments.push({
        id: commentId,
        tenant_id: ctx.scope.tenantId,
        organization_id: ctx.scope.organizationId,
        member_id: plan.id,
        body: `Checkpoint note #${commentOrdinal + 1} for ${plan.displayName}: milestone progress on schedule.`,
        author_user_id: authorUserId,
        appearance_icon: 'lucide:message-circle',
        appearance_color: '#2563eb',
        created_at: commentAt,
        updated_at: commentAt,
        deleted_at: null,
      })
    }

    for (let actOrdinal = 0; actOrdinal < plan.activityCount; actOrdinal += 1) {
      const activityId = seedRecordId(ctx.namespace, 'member-activity', memberIndex, actOrdinal)
      const typeEntry = activityTypes[(memberIndex + actOrdinal) % activityTypes.length]
      const occurredAt = addDays(ctx.anchor, -((memberIndex + actOrdinal * 7) % 60))
      rows.staff_team_member_activities.push({
        id: activityId,
        tenant_id: ctx.scope.tenantId,
        organization_id: ctx.scope.organizationId,
        member_id: plan.id,
        activity_type: typeEntry.value,
        subject: `${typeEntry.label} — ${plan.displayName}`,
        body: `Recorded ${typeEntry.label.toLowerCase()} session for ${plan.displayName}.`,
        occurred_at: occurredAt,
        author_user_id: authorUserId,
        appearance_icon: typeEntry.icon ?? 'lucide:clipboard-check',
        appearance_color: typeEntry.color ?? '#2563eb',
        created_at: occurredAt,
        updated_at: occurredAt,
      })
      const outcome = ACTIVITY_OUTCOMES[(memberIndex + actOrdinal) % ACTIVITY_OUTCOMES.length]
      customFields.push(
        {
          entityId: E.staff.staff_team_member_activity,
          recordId: activityId,
          fieldKey: 'activity_outcome',
          value: outcome,
        },
        {
          entityId: E.staff.staff_team_member_activity,
          recordId: activityId,
          fieldKey: 'follow_up_owner',
          value: plan.displayName,
        },
        {
          entityId: E.staff.staff_team_member_activity,
          recordId: activityId,
          fieldKey: 'requires_follow_up',
          value: outcome !== 'completed',
        },
      )
    }

    for (let leaveOrdinal = 0; leaveOrdinal < plan.leaveCount; leaveOrdinal += 1) {
      const leaveId = seedRecordId(ctx.namespace, 'leave-request', memberIndex, leaveOrdinal)
      const status: StaffLeaveRequestStatus =
        LEAVE_REQUEST_STATUSES[(memberIndex + leaveOrdinal) % LEAVE_REQUEST_STATUSES.length]
      const reason = LEAVE_REASONS[(memberIndex + leaveOrdinal) % LEAVE_REASONS.length]
      const timezone = TIMEZONES[(memberIndex + leaveOrdinal) % TIMEZONES.length]
      const startDayOffset = ((memberIndex * 3 + leaveOrdinal * 11) % 60) - 30
      const startDate = utcMidnight(addDays(ctx.anchor, startDayOffset))
      const endDate = utcMidnight(addDays(startDate, 1 + ((memberIndex + leaveOrdinal) % 4)))
      const submittedAt = addDays(startDate, -10)
      const decidedAt = status === 'pending' ? null : addDays(submittedAt, 2)

      rows.staff_leave_requests.push({
        id: leaveId,
        tenant_id: ctx.scope.tenantId,
        organization_id: ctx.scope.organizationId,
        member_id: plan.id,
        start_date: startDate,
        end_date: endDate,
        timezone,
        status,
        unavailability_reason_entry_id: null,
        unavailability_reason_value: reason,
        note: `Leave request for ${plan.displayName}: ${reason} (${isoDateOnly(startDate)} to ${isoDateOnly(endDate)}).`,
        decision_comment:
          status === 'pending'
            ? null
            : status === 'approved'
              ? `Approved coverage plan for ${plan.displayName}.`
              : `Deferred due to release window overlap for ${plan.displayName}.`,
        submitted_by_user_id: plan.userId ?? authorUserId,
        decided_by_user_id: status === 'pending' ? null : authorUserId,
        decided_at: decidedAt,
        created_at: submittedAt,
        updated_at: decidedAt ?? submittedAt,
        deleted_at: null,
      })
    }

    plan.projectIndices.forEach((projectIndex, slot) => {
      const project = projects[projectIndex]
      const membershipId = seedRecordId(ctx.namespace, 'project-member', memberIndex, projectIndex)
      const assignedStart = isoDateOnly(addDays(ctx.anchor, -(60 + (memberIndex % 30))))
      const isInactive = (memberIndex + slot) % 7 === 6
      const assignedEnd = isInactive ? isoDateOnly(addDays(ctx.anchor, -5)) : null
      rows.staff_time_project_members.push({
        id: membershipId,
        tenant_id: ctx.scope.tenantId,
        organization_id: ctx.scope.organizationId,
        time_project_id: project.id,
        staff_member_id: plan.id,
        role: slot === 0 ? 'Lead contributor' : 'Specialist',
        status: isInactive ? 'inactive' : 'active',
        show_in_grid: slot === 0 && !isInactive,
        is_assigner: plan.userId !== null && slot === 0 && !isInactive,
        assigned_start_date: assignedStart,
        assigned_end_date: assignedEnd,
        created_at: plan.createdAt,
        updated_at: plan.createdAt,
        deleted_at: null,
      })
    })

    rows.staff_timesheet_preferences.push({
      id: seedRecordId(ctx.namespace, 'timesheet-pref', memberIndex),
      tenant_id: ctx.scope.tenantId,
      organization_id: ctx.scope.organizationId,
      staff_member_id: plan.id,
      last_project_id: projects[plan.projectIndices[0]].id,
      created_at: plan.createdAt,
      updated_at: plan.createdAt,
      deleted_at: null,
    })
  }

  return { rows, customFields }
}

export type PlannedTask = {
  index: number
  id: string
  projectIndex: number
  project: StaffProjectRef
  sequenceNumber: number
  reference: string
  title: string
  statusIndex: number
  statusId: string
  statusSlug: string
  isDone: boolean
  source: 'internal' | 'portal'
  parentTaskId: string | null
  assigneeMemberIndex: number | null
  assigneeMemberId: string | null
  customerId: string | null
  supportTicketId: string | null
  supportSequenceNumber: number | null
  supportReference: string | null
  categoryIndex: number
  createdAt: Date
  closedAt: Date | null
}

function isPortalTaskIndex(taskIndex: number): boolean {
  return taskIndex % 5 === 0
}

function memberIndexForProject(ctx: StaffGeneratorContext, projectIndex: number, ordinal: number): number {
  const projectCount = ctx.refs.projects.length
  const cohortSize = Math.floor((ctx.memberCount - 1 - projectIndex) / projectCount) + 1
  return projectIndex + (ordinal % cohortSize) * projectCount
}

export function planTask(ctx: StaffGeneratorContext, taskIndex: number): PlannedTask {
  const projectIndex = taskIndex % ctx.refs.projects.length
  const project = ctx.refs.projects[projectIndex]
  const sequenceNumber = Math.floor(taskIndex / ctx.refs.projects.length) + 1
  const id = seedRecordId(ctx.namespace, 'task', taskIndex)
  const reference = formatTaskReference(project.code, sequenceNumber)
  const source: 'internal' | 'portal' = isPortalTaskIndex(taskIndex) ? 'portal' : 'internal'
  const statusIndex = (taskIndex + sequenceNumber) % project.statuses.length
  const status = project.statuses[statusIndex]
  const createdAt = addDays(ctx.anchor, -(75 - (taskIndex % 65)))
  const closedAt = status.isDone ? addDays(createdAt, 3) : null

  let parentTaskId: string | null = null
  if (source === 'internal' && sequenceNumber >= 3 && sequenceNumber % 4 === 0) {
    const candidateRoot = !isPortalTaskIndex(projectIndex)
      ? projectIndex
      : projectIndex + ctx.refs.projects.length
    if (candidateRoot < taskIndex && !isPortalTaskIndex(candidateRoot)) {
      parentTaskId = seedRecordId(ctx.namespace, 'task', candidateRoot)
    }
  }

  const assigneeMemberIndex = taskIndex % 6 === 5
    ? null
    : memberIndexForProject(ctx, projectIndex, Math.floor(taskIndex / ctx.refs.projects.length))
  const assigneeMemberId =
    assigneeMemberIndex !== null ? seedRecordId(ctx.namespace, 'member', assigneeMemberIndex) : null

  const title =
    source === 'portal'
      ? `${SUPPORT_SUBJECTS[Math.floor(taskIndex / 5) % SUPPORT_SUBJECTS.length]} (${reference})`
      : `${TASK_TITLES[taskIndex % TASK_TITLES.length]} (${reference})`

  const supportSequenceNumber = source === 'portal' ? Math.floor(taskIndex / 5) + 1 : null
  const nsShort = namespaceTag(ctx.namespace)
  const supportReference =
    supportSequenceNumber !== null
      ? `SUP-${nsShort}-${String(supportSequenceNumber).padStart(5, '0')}`
      : null
  const supportTicketId = source === 'portal' ? seedRecordId(ctx.namespace, 'support-ticket', taskIndex) : null
  const categoryIndex =
    (supportSequenceNumber ?? taskIndex) % ctx.refs.dictionaries.supportCategories.length

  return {
    index: taskIndex,
    id,
    projectIndex,
    project,
    sequenceNumber,
    reference,
    title,
    statusIndex,
    statusId: status.id,
    statusSlug: status.slug,
    isDone: status.isDone,
    source,
    parentTaskId,
    assigneeMemberIndex,
    assigneeMemberId,
    customerId: source === 'portal' ? project.customerId : null,
    supportTicketId,
    supportSequenceNumber,
    supportReference,
    categoryIndex,
    createdAt,
    closedAt,
  }
}

export function buildTaskBatch(
  ctx: StaffGeneratorContext,
  start: number,
  end: number,
): GeneratedTaskBatch {
  const safeStart = Math.max(0, start)
  const safeEnd = Math.min(ctx.taskCount, end)
  const rows: GeneratedTaskBatch['rows'] = {
    staff_time_tasks: [],
    staff_support_tickets: [],
    staff_time_task_tags: [],
    staff_time_task_comments: [],
  }

  const { owners, tags, dictionaries } = ctx.refs

  for (let taskIndex = safeStart; taskIndex < safeEnd; taskIndex += 1) {
    const plan = planTask(ctx, taskIndex)
    const authorUserId = owners.length > 0 ? owners[taskIndex % owners.length] : null

    rows.staff_time_tasks.push({
      id: plan.id,
      tenant_id: ctx.scope.tenantId,
      organization_id: ctx.scope.organizationId,
      time_project_id: plan.project.id,
      parent_task_id: plan.parentTaskId,
      task_status_id: plan.statusId,
      sequence_number: plan.sequenceNumber,
      reference: plan.reference,
      title: plan.title,
      description: `Detailed execution notes for ${plan.reference} in ${plan.project.name}.`,
      assignee_staff_member_id: plan.assigneeMemberId,
      position: plan.sequenceNumber * 1000,
      created_by_user_id: authorUserId,
      closed_at: plan.closedAt,
      source: plan.source,
      customer_id: plan.customerId,
      created_at: plan.createdAt,
      updated_at: plan.closedAt ?? plan.createdAt,
      deleted_at: null,
    })

    if (plan.source === 'portal' && plan.supportTicketId && plan.supportSequenceNumber && plan.supportReference) {
      const category = dictionaries.supportCategories[plan.categoryIndex]
      const portalStatus: StaffSupportPortalStatus =
        SUPPORT_PORTAL_STATUS_BY_TASK_SLUG[plan.statusSlug] ?? 'received'
      const reporterCustomerUserId = seedRecordId(ctx.namespace, 'portal-user', taskIndex % 25)
      const subject = SUPPORT_SUBJECTS[Math.floor(taskIndex / 5) % SUPPORT_SUBJECTS.length]
      const requestSnapshot = {
        subject: `${subject} [${plan.supportReference}]`,
        body: `Customer portal inquiry for ${plan.project.customerName} (${plan.supportReference}). Please advise on timeline and next steps.`,
      }
      rows.staff_support_tickets.push({
        id: plan.supportTicketId,
        tenant_id: ctx.scope.tenantId,
        organization_id: ctx.scope.organizationId,
        task_id: plan.id,
        customer_snapshot: JSON.stringify({ displayName: plan.project.customerName, kind: 'company' }),
        reported_by_customer_user_id: reporterCustomerUserId,
        support_reference: plan.supportReference,
        support_sequence_number: plan.supportSequenceNumber,
        category_value: category.value,
        category_snapshot: JSON.stringify({ value: category.value, label: category.label }),
        routed_via: plan.supportSequenceNumber % 3 === 0 ? 'fallback' : 'category',
        customer_request_snapshot: JSON.stringify(requestSnapshot),
        unnotified_at: plan.assigneeMemberId === null ? plan.createdAt : null,
        portal_status_published: portalStatus,
        created_at: plan.createdAt,
        updated_at: plan.closedAt ?? plan.createdAt,
        deleted_at: null,
      })
    }

    if (tags.length > 0) {
      const primaryTag = tags[taskIndex % tags.length]
      rows.staff_time_task_tags.push({
        id: seedRecordId(ctx.namespace, 'task-tag', taskIndex, 0),
        tenant_id: ctx.scope.tenantId,
        organization_id: ctx.scope.organizationId,
        tag_id: primaryTag.id,
        task_id: plan.id,
        created_at: plan.createdAt,
      })
      if (tags.length > 1 && taskIndex % 2 === 0) {
        const secondaryTag = tags[(taskIndex + 3) % tags.length]
        if (secondaryTag.id !== primaryTag.id) {
          rows.staff_time_task_tags.push({
            id: seedRecordId(ctx.namespace, 'task-tag', taskIndex, 1),
            tenant_id: ctx.scope.tenantId,
            organization_id: ctx.scope.organizationId,
            tag_id: secondaryTag.id,
            task_id: plan.id,
            created_at: plan.createdAt,
          })
        }
      }
    }

    const commentCount = plan.source === 'portal' ? 2 : 1
    for (let commentOrdinal = 0; commentOrdinal < commentCount; commentOrdinal += 1) {
      const isCustomerVisible = plan.source === 'portal' && commentOrdinal === 1
      const isCustomerAuthor = isCustomerVisible && taskIndex % 2 === 0
      const commentAt = addDays(plan.createdAt, commentOrdinal + 1)
      rows.staff_time_task_comments.push({
        id: seedRecordId(ctx.namespace, 'task-comment', taskIndex, commentOrdinal),
        tenant_id: ctx.scope.tenantId,
        organization_id: ctx.scope.organizationId,
        task_id: plan.id,
        body: isCustomerAuthor
          ? `Customer follow-up on ${plan.reference}: confirmed reproduction steps.`
          : `Staff update #${commentOrdinal + 1} for ${plan.reference}: verified scope and hours.`,
        author_user_id: isCustomerAuthor ? null : authorUserId,
        visibility: isCustomerVisible ? 'customer' : 'internal',
        author_kind: isCustomerAuthor ? 'customer' : 'staff',
        author_customer_user_id: isCustomerAuthor ? seedRecordId(ctx.namespace, 'portal-user', taskIndex % 25) : null,
        author_display_snapshot: JSON.stringify({
          displayName: isCustomerAuthor ? `${plan.project.customerName} Contact` : 'Staff Delivery Team',
        }),
        created_at: commentAt,
        updated_at: commentAt,
        deleted_at: null,
      })
    }
  }

  return { rows }
}

export type PlannedReport = {
  index: number
  id: string
  projectIndex: number
  project: StaffProjectRef
  reference: string
  title: string
  periodKind: StaffTimeReportPeriodKind
  periodFrom: string
  periodTo: string
  grouping: StaffTimeReportGrouping
  nonbillableMode: StaffTimeReportNonBillableMode
  status: StaffTimeReportStatus
  closedAt: Date | null
  createdAt: Date
  entryIndices: number[]
}

function reportsForProjectCount(reportCount: number, projectCount: number, projectIndex: number): number {
  if (projectIndex >= reportCount) return 0
  return Math.floor((reportCount - 1 - projectIndex) / projectCount) + 1
}

export function entryIndicesForReport(ctx: StaffGeneratorContext, reportIndex: number): number[] {
  const projectCount = ctx.refs.projects.length
  const projectIndex = reportIndex % projectCount
  const slot = Math.floor(reportIndex / projectCount)
  const projectReports = reportsForProjectCount(ctx.reportCount, projectCount, projectIndex)
  if (projectReports <= 0) return []

  const indices: number[] = []
  for (let ordinal = 0; ordinal < ctx.profile.maxEntriesPerReport; ordinal += 1) {
    const evenPairSlot = slot + ordinal * projectReports
    const projectEntrySlot = evenPairSlot * 2
    const entryIndex = projectIndex + projectEntrySlot * projectCount
    if (entryIndex >= ctx.entryCount) break
    indices.push(entryIndex)
  }
  return indices
}

export function findReportForEntry(
  ctx: StaffGeneratorContext,
  entryIndex: number,
): {
  reportIndex: number
  reportId: string
  status: StaffTimeReportStatus
  nonbillableMode: (typeof REPORT_NONBILLABLE_MODES)[number]
  closedAt: Date | null
} | null {
  const projectCount = ctx.refs.projects.length
  const projectIndex = entryIndex % projectCount
  const projectReports = reportsForProjectCount(ctx.reportCount, projectCount, projectIndex)
  if (projectReports <= 0) return null

  const projectEntrySlot = Math.floor(entryIndex / projectCount)
  if (projectEntrySlot % 2 !== 0) return null
  const evenPairSlot = Math.floor(projectEntrySlot / 2)
  const slot = evenPairSlot % projectReports
  const ordinal = Math.floor(evenPairSlot / projectReports)
  if (ordinal >= ctx.profile.maxEntriesPerReport) return null

  const reportIndex = projectIndex + slot * projectCount
  const status = REPORT_STATUSES[reportIndex % REPORT_STATUSES.length]
  const nonbillableMode =
    REPORT_NONBILLABLE_MODES[Math.floor(reportIndex / REPORT_STATUSES.length) % REPORT_NONBILLABLE_MODES.length]
  const createdAt = addDays(ctx.anchor, -(reportIndex % 30))
  const closedAt = status === 'closed' ? addDays(createdAt, 1) : null
  return {
    reportIndex,
    reportId: seedRecordId(ctx.namespace, 'time-report', reportIndex),
    status,
    nonbillableMode,
    closedAt,
  }
}

export type PlannedTimeEntry = {
  index: number
  id: string
  memberIndex: number
  memberId: string
  projectIndex: number
  project: StaffProjectRef
  taskIndex: number | null
  taskId: string | null
  date: string
  durationMinutes: number
  roundedMinutes: number
  startedAt: Date
  endedAt: Date
  notes: string
  isBillable: boolean
  rateOverrideAmount: string | null
  rateCurrencyCode: string | null
  applicableRateAmount: string
  lockedReportId: string | null
  lockedAt: Date | null
  source: (typeof TIME_ENTRY_SOURCES)[number]
  createdAt: Date
}

export function planTimeEntry(ctx: StaffGeneratorContext, entryIndex: number): PlannedTimeEntry {
  const id = seedRecordId(ctx.namespace, 'time-entry', entryIndex)
  const projectIndex = entryIndex % ctx.refs.projects.length
  const project = ctx.refs.projects[projectIndex]
  const memberIndex = memberIndexForProject(ctx, projectIndex, Math.floor(entryIndex / ctx.refs.projects.length))
  const memberId = seedRecordId(ctx.namespace, 'member', memberIndex)

  const tasksInProject = Math.floor((ctx.taskCount - 1 - projectIndex) / ctx.refs.projects.length) + 1
  const hasTask = tasksInProject > 0 && entryIndex % 10 !== 9
  const taskOrdinal = hasTask ? Math.floor(entryIndex / ctx.refs.projects.length) % tasksInProject : -1
  const taskIndex = hasTask ? projectIndex + taskOrdinal * ctx.refs.projects.length : null
  const taskId = taskIndex !== null ? seedRecordId(ctx.namespace, 'task', taskIndex) : null

  const daysAgo = 1 + (entryIndex % 85)
  const entryDateObj = utcMidnight(addDays(ctx.anchor, -daysAgo))
  const date = isoDateOnly(entryDateObj)
  const durationMinutes = TIME_ENTRY_DURATIONS[entryIndex % TIME_ENTRY_DURATIONS.length]
  const roundedMinutes = roundMinutes(durationMinutes, {
    unitMinutes: ctx.profile.roundingUnitMinutes,
    direction: ctx.profile.roundingDirection,
  })
  const startHour = 8 + (entryIndex % 6)
  const startedAt = new Date(entryDateObj.getTime() + startHour * 60 * MINUTE_MS)
  const breakMinutes = durationMinutes >= 180 ? 15 : 0
  const endedAt = new Date(startedAt.getTime() + (durationMinutes + breakMinutes) * MINUTE_MS)

  const isBillable = entryIndex % 5 !== 4
  const hasRateOverride = isBillable && entryIndex % 5 === 0
  const overrideMoney = hasRateOverride
    ? restoreMoney({
        amount: String(110 + (entryIndex % 7) * 15),
        currencyCode: project.currencyCode,
        currencyDecimalPlaces: 2,
      })
    : null
  const rateOverrideAmount = overrideMoney ? serializeMoney(overrideMoney).amount : null
  const rateCurrencyCode = overrideMoney ? project.currencyCode : null
  const applicableRateAmount = rateOverrideAmount ?? project.hourlyRate

  const reportLink = findReportForEntry(ctx, entryIndex)
  const isLockedByReport = Boolean(
    reportLink
    && reportLink.status === 'closed'
    && (isBillable || reportLink.nonbillableMode !== 'exclude'),
  )
  const lockedReportId = isLockedByReport ? reportLink!.reportId : null
  const lockedAt = isLockedByReport ? reportLink!.closedAt : null
  const source = TIME_ENTRY_SOURCES[entryIndex % TIME_ENTRY_SOURCES.length]
  const notes = `${ENTRY_NOTE_TEMPLATES[entryIndex % ENTRY_NOTE_TEMPLATES.length]} [${project.code} #${entryIndex + 1}]`

  return {
    index: entryIndex,
    id,
    memberIndex,
    memberId,
    projectIndex,
    project,
    taskIndex,
    taskId,
    date,
    durationMinutes,
    roundedMinutes,
    startedAt,
    endedAt,
    notes,
    isBillable,
    rateOverrideAmount,
    rateCurrencyCode,
    applicableRateAmount,
    lockedReportId,
    lockedAt,
    source,
    createdAt: endedAt,
  }
}

export function buildEntryBatch(
  ctx: StaffGeneratorContext,
  start: number,
  end: number,
): GeneratedEntryBatch {
  const safeStart = Math.max(0, start)
  const safeEnd = Math.min(ctx.entryCount, end)
  const rows: GeneratedEntryBatch['rows'] = {
    staff_time_entries: [],
    staff_time_entry_segments: [],
    staff_time_entry_tags: [],
  }
  const { tags } = ctx.refs

  for (let entryIndex = safeStart; entryIndex < safeEnd; entryIndex += 1) {
    const plan = planTimeEntry(ctx, entryIndex)

    rows.staff_time_entries.push({
      id: plan.id,
      tenant_id: ctx.scope.tenantId,
      organization_id: ctx.scope.organizationId,
      staff_member_id: plan.memberId,
      date: plan.date,
      duration_minutes: plan.durationMinutes,
      started_at: plan.startedAt,
      ended_at: plan.endedAt,
      notes: plan.notes,
      time_project_id: plan.project.id,
      task_id: plan.taskId,
      customer_id: plan.project.customerId,
      deal_id: null,
      order_id: null,
      is_billable: plan.isBillable,
      rounded_minutes: plan.roundedMinutes,
      rate_override_amount: plan.rateOverrideAmount,
      rate_currency_code: plan.rateCurrencyCode,
      locked_report_id: plan.lockedReportId,
      locked_at: plan.lockedAt,
      source: plan.source,
      created_at: plan.createdAt,
      updated_at: plan.lockedAt ?? plan.createdAt,
      deleted_at: null,
    })

    if (plan.durationMinutes >= 180) {
      const firstHalfEnd = new Date(plan.startedAt.getTime() + 90 * MINUTE_MS)
      const breakEnd = new Date(firstHalfEnd.getTime() + 15 * MINUTE_MS)
      const secondHalfEnd = new Date(breakEnd.getTime() + (plan.durationMinutes - 90) * MINUTE_MS)
      rows.staff_time_entry_segments.push(
        {
          id: seedRecordId(ctx.namespace, 'entry-segment', entryIndex, 0),
          tenant_id: ctx.scope.tenantId,
          organization_id: ctx.scope.organizationId,
          time_entry_id: plan.id,
          started_at: plan.startedAt,
          ended_at: firstHalfEnd,
          segment_type: 'work',
          created_at: plan.createdAt,
          updated_at: plan.createdAt,
          deleted_at: null,
        },
        {
          id: seedRecordId(ctx.namespace, 'entry-segment', entryIndex, 1),
          tenant_id: ctx.scope.tenantId,
          organization_id: ctx.scope.organizationId,
          time_entry_id: plan.id,
          started_at: firstHalfEnd,
          ended_at: breakEnd,
          segment_type: 'break',
          created_at: plan.createdAt,
          updated_at: plan.createdAt,
          deleted_at: null,
        },
        {
          id: seedRecordId(ctx.namespace, 'entry-segment', entryIndex, 2),
          tenant_id: ctx.scope.tenantId,
          organization_id: ctx.scope.organizationId,
          time_entry_id: plan.id,
          started_at: breakEnd,
          ended_at: secondHalfEnd,
          segment_type: 'work',
          created_at: plan.createdAt,
          updated_at: plan.createdAt,
          deleted_at: null,
        },
      )
    } else {
      rows.staff_time_entry_segments.push({
        id: seedRecordId(ctx.namespace, 'entry-segment', entryIndex, 0),
        tenant_id: ctx.scope.tenantId,
        organization_id: ctx.scope.organizationId,
        time_entry_id: plan.id,
        started_at: plan.startedAt,
        ended_at: plan.endedAt,
        segment_type: 'work',
        created_at: plan.createdAt,
        updated_at: plan.createdAt,
        deleted_at: null,
      })
    }

    if (tags.length > 0) {
      const tag = tags[entryIndex % tags.length]
      rows.staff_time_entry_tags.push({
        id: seedRecordId(ctx.namespace, 'entry-tag', entryIndex, 0),
        tenant_id: ctx.scope.tenantId,
        organization_id: ctx.scope.organizationId,
        tag_id: tag.id,
        time_entry_id: plan.id,
        created_at: plan.createdAt,
      })
    }
  }

  return { rows }
}

export function planTimeReport(ctx: StaffGeneratorContext, reportIndex: number): PlannedReport {
  const id = seedRecordId(ctx.namespace, 'time-report', reportIndex)
  const projectIndex = reportIndex % ctx.refs.projects.length
  const project = ctx.refs.projects[projectIndex]
  const year = ctx.anchor.getUTCFullYear()
  const nsShort = namespaceTag(ctx.namespace)
  const reference = `${REPORT_REFERENCE_PREFIX}-${year}-${nsShort}-${String(reportIndex + 1).padStart(4, '0')}`
  const periodKind = REPORT_PERIOD_KINDS[reportIndex % REPORT_PERIOD_KINDS.length]
  const grouping = REPORT_GROUPINGS[reportIndex % REPORT_GROUPINGS.length]
  const status = REPORT_STATUSES[reportIndex % REPORT_STATUSES.length]
  const nonbillableMode =
    REPORT_NONBILLABLE_MODES[Math.floor(reportIndex / REPORT_STATUSES.length) % REPORT_NONBILLABLE_MODES.length]
  const createdAt = addDays(ctx.anchor, -(reportIndex % 30))
  const closedAt = status === 'closed' ? addDays(createdAt, 1) : null
  const periodTo = isoDateOnly(addDays(ctx.anchor, -1))
  const periodFrom = isoDateOnly(addDays(ctx.anchor, -86))
  const entryIndices = entryIndicesForReport(ctx, reportIndex)

  return {
    index: reportIndex,
    id,
    projectIndex,
    project,
    reference,
    title: `${project.name} — Billing Report #${reportIndex + 1}`,
    periodKind,
    periodFrom,
    periodTo,
    grouping,
    nonbillableMode,
    status,
    closedAt,
    createdAt,
    entryIndices,
  }
}

export function buildReportBatch(
  ctx: StaffGeneratorContext,
  start: number,
  end: number,
): GeneratedReportBatch {
  const safeStart = Math.max(0, start)
  const safeEnd = Math.min(ctx.reportCount, end)
  const rows: GeneratedReportBatch['rows'] = {
    staff_time_reports: [],
    staff_time_report_projects: [],
    staff_time_report_entries: [],
    staff_time_report_events: [],
  }
  const { owners } = ctx.refs

  for (let reportIndex = safeStart; reportIndex < safeEnd; reportIndex += 1) {
    const plan = planTimeReport(ctx, reportIndex)
    const actorUserId = owners.length > 0 ? owners[reportIndex % owners.length] : null

    const isClosed = plan.status === 'closed'
    let totalBillableMinutes: number | null = isClosed ? 0 : null
    let totalNonbillableMinutes: number | null = isClosed ? 0 : null
    const billableAmounts: string[] = []

    if (isClosed) {
      for (const entryIndex of plan.entryIndices) {
        const entry = planTimeEntry(ctx, entryIndex)
        if (!entry.isBillable && plan.nonbillableMode === 'exclude') continue

        const frozenAmount = computeTimeEntryMoneyAmount({
          isBillable: entry.isBillable,
          roundedMinutes: entry.roundedMinutes,
          rateAmount: entry.applicableRateAmount,
          currencyCode: plan.project.currencyCode,
        })

        if (entry.isBillable) {
          totalBillableMinutes = (totalBillableMinutes ?? 0) + entry.roundedMinutes
          if (frozenAmount !== null) billableAmounts.push(frozenAmount)
        } else {
          totalNonbillableMinutes = (totalNonbillableMinutes ?? 0) + entry.roundedMinutes
        }

        rows.staff_time_report_entries.push({
          id: seedRecordId(ctx.namespace, 'report-entry', reportIndex, entryIndex),
          tenant_id: ctx.scope.tenantId,
          organization_id: ctx.scope.organizationId,
          report_id: plan.id,
          time_entry_id: entry.id,
          frozen_raw_minutes: entry.durationMinutes,
          frozen_rounded_minutes: entry.roundedMinutes,
          frozen_rate_amount: entry.isBillable ? entry.applicableRateAmount : null,
          frozen_currency_code: plan.project.currencyCode,
          frozen_amount: frozenAmount,
          frozen_is_billable: entry.isBillable,
          created_at: plan.createdAt,
        })
      }
    }

    const totalAmount = isClosed ? sumMoneyAmounts(plan.project.currencyCode, billableAmounts) : null

    rows.staff_time_reports.push({
      id: plan.id,
      tenant_id: ctx.scope.tenantId,
      organization_id: ctx.scope.organizationId,
      customer_id: plan.project.customerId,
      customer_snapshot: JSON.stringify({ displayName: plan.project.customerName, kind: 'company' }),
      reference: plan.reference,
      title: plan.title,
      period_kind: plan.periodKind,
      period_from: plan.periodFrom,
      period_to: plan.periodTo,
      currency_code: plan.project.currencyCode,
      grouping: plan.grouping,
      nonbillable_mode: plan.nonbillableMode,
      include_already_reported: false,
      show_rates: true,
      rounding_unit_minutes: ctx.profile.roundingUnitMinutes,
      rounding_direction: ctx.profile.roundingDirection,
      status: plan.status,
      total_billable_minutes: totalBillableMinutes,
      total_nonbillable_minutes: totalNonbillableMinutes,
      total_amount: totalAmount,
      closed_at: plan.closedAt,
      closed_by_user_id: plan.status === 'closed' ? actorUserId : null,
      created_by_user_id: actorUserId,
      created_at: plan.createdAt,
      updated_at: plan.closedAt ?? plan.createdAt,
      deleted_at: null,
    })

    rows.staff_time_report_projects.push({
      id: seedRecordId(ctx.namespace, 'report-project', reportIndex, plan.projectIndex),
      tenant_id: ctx.scope.tenantId,
      organization_id: ctx.scope.organizationId,
      report_id: plan.id,
      time_project_id: plan.project.id,
      created_at: plan.createdAt,
    })

    if (plan.status === 'closed' && plan.closedAt) {
      rows.staff_time_report_events.push({
        id: seedRecordId(ctx.namespace, 'report-event', reportIndex, 'closed'),
        tenant_id: ctx.scope.tenantId,
        organization_id: ctx.scope.organizationId,
        report_id: plan.id,
        event_type: 'closed',
        reason: 'Monthly billing period finalized.',
        actor_user_id: actorUserId,
        metadata: JSON.stringify({ totalAmount, currencyCode: plan.project.currencyCode }),
        created_at: plan.closedAt,
      })
      if (reportIndex % 4 === 0) {
        rows.staff_time_report_events.push({
          id: seedRecordId(ctx.namespace, 'report-event', reportIndex, 'exported'),
          tenant_id: ctx.scope.tenantId,
          organization_id: ctx.scope.organizationId,
          report_id: plan.id,
          event_type: 'exported',
          reason: 'Exported billing package.',
          actor_user_id: actorUserId,
          metadata: JSON.stringify({ format: 'pdf' }),
          created_at: addDays(plan.closedAt, 1),
        })
      }
    }
  }

  return { rows }
}
