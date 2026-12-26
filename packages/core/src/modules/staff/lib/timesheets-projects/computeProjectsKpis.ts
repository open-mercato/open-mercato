import { activeAssignmentBounds } from '../time-tracking/projectAssignment'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  addUtcDays,
  getFirstDayOfMonthUtc,
  getFirstDayOfNextMonthUtc,
  getMondayUtc,
  toDateOnlyString,
} from './dateBuckets'
import { deltaPct, minutesToHours } from './kpiMath'

type WeekRow = { bucket: 'current' | 'previous'; total_minutes: string | number }

export type KpiScope = {
  em: EntityManager
  organizationId: string
  tenantId: string
  assignmentGraceDays?: number | null
  now?: Date
}

export type KpiDelta = {
  current: number
  previous: number
  deltaPct: number | null
}

export type ProjectKpisPmResult = {
  role: 'pm'
  totals: { total: number; active: number; onHold: number; completed: number }
  hoursWeek: KpiDelta
  hoursMonth: KpiDelta
  teamActive: { count: number }
  assignedToMe: { total: number; active: number }
}

export type ProjectKpisCollabResult = {
  role: 'collab'
  myProjects: { total: number; active: number }
  myHoursWeek: KpiDelta
  myHoursMonth: KpiDelta
}

async function countProjects(scope: KpiScope, now: Date, memberId?: string) {
  const { latestStart, earliestEnd } = activeAssignmentBounds(now, scope.assignmentGraceDays)
  const rows = await scope.em.getConnection().execute(`
    SELECT COUNT(*) AS total,
      COUNT(*) FILTER (WHERE p.status = 'active') AS active,
      COUNT(*) FILTER (WHERE p.status = 'on_hold') AS on_hold,
      COUNT(*) FILTER (WHERE p.status = 'completed') AS completed
    FROM staff_time_projects p
    WHERE p.tenant_id = ? AND p.organization_id = ? AND p.deleted_at IS NULL
      ${memberId ? `AND EXISTS (
        SELECT 1 FROM staff_time_project_members m
        WHERE m.time_project_id = p.id AND m.tenant_id = p.tenant_id AND m.organization_id = p.organization_id
          AND m.staff_member_id = ? AND m.status = 'active' AND m.deleted_at IS NULL
          AND m.assigned_start_date <= ?::date AND (m.assigned_end_date IS NULL OR m.assigned_end_date >= ?::date)
      )` : ''}
  `, [scope.tenantId, scope.organizationId,
    ...(memberId ? [memberId, toDateOnlyString(latestStart), toDateOnlyString(earliestEnd)] : []),
  ]) as Array<Record<string, number | string>>
  const row = rows[0]
  return {
    total: Number(row?.total ?? 0),
    active: Number(row?.active ?? 0),
    onHold: Number(row?.on_hold ?? 0),
    completed: Number(row?.completed ?? 0),
  }
}

export async function computePmProjectsKpis(
  scope: KpiScope & { callerStaffMemberId?: string | null },
): Promise<ProjectKpisPmResult> {
  const em = scope.em.fork()
  const now = scope.now ?? new Date()

  const totals = await countProjects({ ...scope, em }, now)
  const monthStart = getFirstDayOfMonthUtc(now)
  const nextMonthStart = getFirstDayOfNextMonthUtc(now)
  const prevMonthStart = getFirstDayOfMonthUtc(addUtcDays(monthStart, -1))
  const weekMonday = getMondayUtc(now)
  const nextMonday = addUtcDays(weekMonday, 7)
  const prevMonday = addUtcDays(weekMonday, -7)

  const hoursRows = (await em.getConnection().execute(
    `
      SELECT bucket, COALESCE(SUM(duration_minutes), 0)::bigint AS total_minutes
      FROM (
        SELECT
          CASE
            WHEN date >= ?::date AND date < ?::date THEN 'current'
            WHEN date >= ?::date AND date < ?::date THEN 'previous'
          END AS bucket,
          duration_minutes
        FROM staff_time_entries
        WHERE organization_id = ?
          AND tenant_id = ?
          AND deleted_at IS NULL
          AND date >= ?::date
          AND date < ?::date
      ) t
      WHERE bucket IS NOT NULL
      GROUP BY bucket
    `,
    [
      toDateOnlyString(monthStart),
      toDateOnlyString(nextMonthStart),
      toDateOnlyString(prevMonthStart),
      toDateOnlyString(monthStart),
      scope.organizationId,
      scope.tenantId,
      toDateOnlyString(prevMonthStart),
      toDateOnlyString(nextMonthStart),
    ],
  )) as WeekRow[]

  const weekRows = (await em.getConnection().execute(
    `
      SELECT bucket, COALESCE(SUM(duration_minutes), 0)::bigint AS total_minutes
      FROM (
        SELECT
          CASE
            WHEN date >= ?::date AND date < ?::date THEN 'current'
            WHEN date >= ?::date AND date < ?::date THEN 'previous'
          END AS bucket,
          duration_minutes
        FROM staff_time_entries
        WHERE organization_id = ?
          AND tenant_id = ?
          AND deleted_at IS NULL
          AND date >= ?::date
          AND date < ?::date
      ) t
      WHERE bucket IS NOT NULL
      GROUP BY bucket
    `,
    [
      toDateOnlyString(weekMonday),
      toDateOnlyString(nextMonday),
      toDateOnlyString(prevMonday),
      toDateOnlyString(weekMonday),
      scope.organizationId,
      scope.tenantId,
      toDateOnlyString(prevMonday),
      toDateOnlyString(nextMonday),
    ],
  )) as WeekRow[]

  let currentHours = 0
  let previousHours = 0
  for (const row of hoursRows) {
    const minutes = typeof row.total_minutes === 'string' ? Number(row.total_minutes) : row.total_minutes
    if (row.bucket === 'current') currentHours = minutesToHours(minutes)
    else previousHours = minutesToHours(minutes)
  }

  let weekCurrentHours = 0
  let weekPreviousHours = 0
  for (const row of weekRows) {
    const minutes = typeof row.total_minutes === 'string' ? Number(row.total_minutes) : row.total_minutes
    if (row.bucket === 'current') weekCurrentHours = minutesToHours(minutes)
    else weekPreviousHours = minutesToHours(minutes)
  }

  const teamRows = (await em.getConnection().execute(
    `
      SELECT COUNT(DISTINCT staff_member_id)::bigint AS count
      FROM staff_time_entries
      WHERE organization_id = ?
        AND tenant_id = ?
        AND deleted_at IS NULL
        AND date >= ?::date
        AND date < ?::date
    `,
    [
      scope.organizationId,
      scope.tenantId,
      toDateOnlyString(monthStart),
      toDateOnlyString(nextMonthStart),
    ],
  )) as Array<{ count: string | number }>
  const teamCount = teamRows.length ? Number(teamRows[0].count) : 0

  const personal = scope.callerStaffMemberId
    ? await countProjects({ ...scope, em }, now, scope.callerStaffMemberId)
    : { total: 0, active: 0 }
  const assignedToMe = { total: personal.total, active: personal.active }

  return {
    role: 'pm',
    totals,
    hoursWeek: {
      current: weekCurrentHours,
      previous: weekPreviousHours,
      deltaPct: deltaPct(weekCurrentHours, weekPreviousHours),
    },
    hoursMonth: {
      current: currentHours,
      previous: previousHours,
      deltaPct: deltaPct(currentHours, previousHours),
    },
    teamActive: { count: teamCount },
    assignedToMe,
  }
}

export async function computeCollabProjectsKpis(
  scope: KpiScope & { staffMemberId: string },
): Promise<ProjectKpisCollabResult> {
  const em = scope.em.fork()
  const now = scope.now ?? new Date()

  const { total, active } = await countProjects({ ...scope, em }, now, scope.staffMemberId)
  const myProjects = { total, active }

  const weekMonday = getMondayUtc(now)
  const nextMonday = addUtcDays(weekMonday, 7)
  const prevMonday = addUtcDays(weekMonday, -7)

  const monthStart = getFirstDayOfMonthUtc(now)
  const nextMonthStart = getFirstDayOfNextMonthUtc(now)
  const prevMonthStart = getFirstDayOfMonthUtc(addUtcDays(monthStart, -1))

  const rows = (await em.getConnection().execute(
    `
      SELECT bucket, COALESCE(SUM(duration_minutes), 0)::bigint AS total_minutes
      FROM (
        SELECT
          unnest(ARRAY[
            CASE WHEN date >= ?::date AND date < ?::date THEN 'week_current' END,
            CASE WHEN date >= ?::date AND date < ?::date THEN 'week_previous' END,
            CASE WHEN date >= ?::date AND date < ?::date THEN 'month_current' END,
            CASE WHEN date >= ?::date AND date < ?::date THEN 'month_previous' END
          ]) AS bucket,
          duration_minutes
        FROM staff_time_entries
        WHERE organization_id = ?
          AND tenant_id = ?
          AND staff_member_id = ?
          AND deleted_at IS NULL
          AND date >= LEAST(?::date, ?::date)
          AND date < GREATEST(?::date, ?::date)
      ) t
      WHERE bucket IS NOT NULL
      GROUP BY bucket
    `,
    [
      toDateOnlyString(weekMonday),
      toDateOnlyString(nextMonday),
      toDateOnlyString(prevMonday),
      toDateOnlyString(weekMonday),
      toDateOnlyString(monthStart),
      toDateOnlyString(nextMonthStart),
      toDateOnlyString(prevMonthStart),
      toDateOnlyString(monthStart),
      scope.organizationId,
      scope.tenantId,
      scope.staffMemberId,
      toDateOnlyString(prevMonday),
      toDateOnlyString(prevMonthStart),
      toDateOnlyString(nextMonday),
      toDateOnlyString(nextMonthStart),
    ],
  )) as Array<{ bucket: string; total_minutes: string | number }>

  let weekCurrent = 0
  let weekPrevious = 0
  let monthCurrent = 0
  let monthPrevious = 0
  for (const row of rows) {
    const minutes = typeof row.total_minutes === 'string' ? Number(row.total_minutes) : row.total_minutes
    const hours = minutesToHours(minutes)
    if (row.bucket === 'week_current') weekCurrent = hours
    else if (row.bucket === 'week_previous') weekPrevious = hours
    else if (row.bucket === 'month_current') monthCurrent = hours
    else if (row.bucket === 'month_previous') monthPrevious = hours
  }

  return {
    role: 'collab',
    myProjects,
    myHoursWeek: {
      current: weekCurrent,
      previous: weekPrevious,
      deltaPct: deltaPct(weekCurrent, weekPrevious),
    },
    myHoursMonth: {
      current: monthCurrent,
      previous: monthPrevious,
      deltaPct: deltaPct(monthCurrent, monthPrevious),
    },
  }
}
