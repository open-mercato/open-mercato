import { createSeedNamespace, parseAnchorDate } from '@open-mercato/shared/lib/perfSeed'
import { entryAmountExact, sumAmountsExact } from '@open-mercato/core/modules/staff/lib/time-tracking/cost'
import {
  buildEntryBatch,
  buildMemberBatch,
  buildReportBatch,
  buildTaskBatch,
  computeTimeEntryMoneyAmount,
} from '../generator'
import {
  resolveScaledCounts,
  STAFF_PERF_PROFILE_V1,
  STAFF_PERF_SUITE,
} from '../profile'
import { buildStaffSetupBundle, defaultStaffSeedDictionaries } from '../setup'
import type { StaffGeneratorContext } from '../types'

const SCOPE_A = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}
const SCOPE_B = {
  tenantId: '33333333-3333-4333-8333-333333333333',
  organizationId: '44444444-4444-4444-8444-444444444444',
}
const OWNERS = ['55555555-5555-4555-8555-555555555555', '66666666-6666-4666-8666-666666666666']

function createContext(overrides: Partial<{
  scope: typeof SCOPE_A
  seed: number
  scale: number
  owners: string[]
}> = {}): { ctx: StaffGeneratorContext; setup: ReturnType<typeof buildStaffSetupBundle> } {
  const scope = overrides.scope ?? SCOPE_A
  const seed = overrides.seed ?? 42
  const scale = overrides.scale ?? 0.1
  const anchor = parseAnchorDate('2026-11-26')
  const namespace = createSeedNamespace({
    suite: STAFF_PERF_SUITE,
    profile: STAFF_PERF_PROFILE_V1.id,
    seed,
    scope,
  })
  const scaled = resolveScaledCounts(STAFF_PERF_PROFILE_V1, 'XS', scale)
  const setup = buildStaffSetupBundle({
    profile: STAFF_PERF_PROFILE_V1,
    tier: 'XS',
    scope,
    namespace,
    anchor,
    teamCount: scaled.teamCount,
    projectCount: scaled.projectCount,
    owners: overrides.owners ?? OWNERS,
    dictionaries: defaultStaffSeedDictionaries(),
  })
  return {
    setup,
    ctx: {
      profile: STAFF_PERF_PROFILE_V1,
      tier: 'XS',
      seed,
      anchor,
      scale,
      scope,
      namespace,
      ...scaled,
      refs: setup.refs,
    },
  }
}

describe('staff perfSeed generator', () => {
  it('keeps task and time-entry members in their project cohort after index wrapping', () => {
    const { ctx } = createContext({ scale: 0.37 })
    const memberships = buildMemberBatch(ctx, 0, ctx.memberCount).rows.staff_time_project_members
    const membershipKeys = new Set(memberships.map((row) => `${row.time_project_id}|${row.staff_member_id}`))
    const tasks = buildTaskBatch(ctx, 0, ctx.taskCount)
    const entries = buildEntryBatch(ctx, 0, ctx.entryCount)
    for (const task of tasks.rows.staff_time_tasks) {
      if (task.assignee_staff_member_id) {
        expect(membershipKeys.has(`${task.time_project_id}|${task.assignee_staff_member_id}`)).toBe(true)
      }
    }
    for (const entry of entries.rows.staff_time_entries) {
      expect(membershipKeys.has(`${entry.time_project_id}|${entry.staff_member_id}`)).toBe(true)
    }
    const ticketSubjects = new Set(tasks.rows.staff_support_tickets.map((row) => String(JSON.parse(String(row.customer_request_snapshot)).subject).split(' [')[0]))
    expect(ticketSubjects.size).toBe(5)
  })

  it('is strictly deterministic for identical inputs and isolates IDs/codes across tenants and seeds', () => {
    const first = createContext({ scale: 0.1, seed: 42 })
    const second = createContext({ scale: 0.1, seed: 42 })
    const otherTenant = createContext({ scale: 0.1, seed: 42, scope: SCOPE_B })
    const otherSeed = createContext({ scale: 0.1, seed: 99 })

    expect(first.setup.rows).toEqual(second.setup.rows)
    expect(buildMemberBatch(first.ctx, 0, first.ctx.memberCount)).toEqual(
      buildMemberBatch(second.ctx, 0, second.ctx.memberCount),
    )
    expect(buildTaskBatch(first.ctx, 0, first.ctx.taskCount)).toEqual(
      buildTaskBatch(second.ctx, 0, second.ctx.taskCount),
    )
    expect(buildEntryBatch(first.ctx, 0, first.ctx.entryCount)).toEqual(
      buildEntryBatch(second.ctx, 0, second.ctx.entryCount),
    )
    expect(buildReportBatch(first.ctx, 0, first.ctx.reportCount)).toEqual(
      buildReportBatch(second.ctx, 0, second.ctx.reportCount),
    )

    const codesA = new Set(first.setup.refs.projects.map((p) => p.code))
    const codesB = new Set(otherTenant.setup.refs.projects.map((p) => p.code))
    const codesSeed = new Set(otherSeed.setup.refs.projects.map((p) => p.code))
    for (const code of codesA) {
      expect(codesB.has(code)).toBe(false)
      expect(codesSeed.has(code)).toBe(false)
    }
  })

  it('interleaves every domain state and enum bucket at --tier XS --scale 0.1 without unique collisions', () => {
    const { ctx, setup } = createContext({ scale: 0.1 })
    const members = buildMemberBatch(ctx, 0, ctx.memberCount)
    const tasks = buildTaskBatch(ctx, 0, ctx.taskCount)
    const entries = buildEntryBatch(ctx, 0, ctx.entryCount)
    const reports = buildReportBatch(ctx, 0, ctx.reportCount)

    expect(new Set(setup.rows.staff_time_projects.map((r) => r.status))).toEqual(
      new Set(['active', 'on_hold', 'completed']),
    )
    expect(new Set(setup.rows.staff_time_projects.map((r) => r.budget_kind))).toEqual(
      new Set(['none', 'hours', 'amount']),
    )
    expect(new Set(setup.rows.staff_time_projects.map((r) => r.currency_code))).toEqual(
      new Set(['USD', 'EUR', 'GBP', 'PLN']),
    )

    expect(new Set(members.rows.staff_team_members.map((r) => r.is_active))).toEqual(new Set([true, false]))
    expect(new Set(members.rows.staff_leave_requests.map((r) => r.status))).toEqual(
      new Set(['pending', 'approved', 'rejected']),
    )
    expect(new Set(members.rows.staff_time_project_members.map((r) => r.status))).toEqual(
      new Set(['active', 'inactive']),
    )
    // is_assigner only true when member has a linked user
    const memberUserById = new Map(members.rows.staff_team_members.map((r) => [String(r.id), r.user_id]))
    for (const pm of members.rows.staff_time_project_members) {
      if (pm.is_assigner === true) {
        expect(memberUserById.get(String(pm.staff_member_id))).not.toBeNull()
      }
    }

    expect(new Set(tasks.rows.staff_time_tasks.map((r) => r.source))).toEqual(new Set(['internal', 'portal']))
    expect(tasks.rows.staff_support_tickets.length).toBe(
      tasks.rows.staff_time_tasks.filter((t) => t.source === 'portal').length,
    )
    const taskSourceById = new Map(tasks.rows.staff_time_tasks.map((t) => [String(t.id), t.source]))
    for (const comment of tasks.rows.staff_time_task_comments) {
      if (comment.visibility === 'customer') {
        expect(taskSourceById.get(String(comment.task_id))).toBe('portal')
      }
    }

    expect(new Set(entries.rows.staff_time_entries.map((r) => r.source))).toEqual(
      new Set(['manual', 'timer', 'kiosk', 'mobile']),
    )
    expect(new Set(entries.rows.staff_time_entries.map((r) => r.is_billable))).toEqual(new Set([true, false]))
    expect(entries.rows.staff_time_entries.some((r) => r.locked_report_id !== null)).toBe(true)
    expect(entries.rows.staff_time_entries.some((r) => r.locked_report_id === null)).toBe(true)
    expect(new Set(entries.rows.staff_time_entry_segments.map((r) => r.segment_type))).toEqual(
      new Set(['work', 'break']),
    )

    expect(new Set(reports.rows.staff_time_reports.map((r) => r.status))).toEqual(new Set(['closed', 'draft']))
    expect(new Set(reports.rows.staff_time_reports.map((r) => r.grouping))).toEqual(
      new Set(['project_task', 'project_person', 'project_day']),
    )
    expect(new Set(reports.rows.staff_time_reports.map((r) => r.period_kind))).toEqual(
      new Set(['week', 'month', 'year', 'custom']),
    )
    expect(new Set(reports.rows.staff_time_reports.map((r) => r.nonbillable_mode))).toEqual(
      new Set(['separate', 'exclude']),
    )

    // Verify uniqueness on secondary unique constraints
    const assertUnique = (values: string[]) => expect(new Set(values).size).toBe(values.length)
    assertUnique(setup.rows.staff_time_projects.map((r) => String(r.code)))
    assertUnique(setup.rows.staff_time_tags.map((r) => String(r.slug)))
    assertUnique(tasks.rows.staff_time_tasks.map((r) => String(r.reference)))
    assertUnique(tasks.rows.staff_time_tasks.map((r) => `${String(r.time_project_id)}:${String(r.sequence_number)}`))
    assertUnique(tasks.rows.staff_support_tickets.map((r) => String(r.support_reference)))
    assertUnique(tasks.rows.staff_time_task_tags.map((r) => `${String(r.tag_id)}:${String(r.task_id)}`))
    assertUnique(entries.rows.staff_time_entry_tags.map((r) => `${String(r.tag_id)}:${String(r.time_entry_id)}`))
    assertUnique(reports.rows.staff_time_reports.map((r) => String(r.reference)))
    assertUnique(reports.rows.staff_time_report_entries.map((r) => `${String(r.report_id)}:${String(r.time_entry_id)}`))
    assertUnique(
      members.rows.staff_time_project_members.map((r) => `${String(r.time_project_id)}:${String(r.staff_member_id)}`),
    )
  })

  it('maintains exact Money calculation parity with entryAmountExact and sumAmountsExact', () => {
    const { ctx } = createContext({ scale: 0.25 })
    const entries = buildEntryBatch(ctx, 0, ctx.entryCount)
    const reports = buildReportBatch(ctx, 0, ctx.reportCount)
    const entryById = new Map(entries.rows.staff_time_entries.map((row) => [String(row.id), row]))
    const projectById = new Map(ctx.refs.projects.map((project) => [project.id, project]))

    const reportCombos = new Set<string>()
    for (const reportRow of reports.rows.staff_time_reports) {
      reportCombos.add(`${String(reportRow.status)}:${String(reportRow.nonbillable_mode)}`)
      const reportEntries = reports.rows.staff_time_report_entries.filter(
        (re) => re.report_id === reportRow.id,
      )

      if (reportRow.status === 'draft') {
        expect(reportEntries).toHaveLength(0)
        expect(reportRow.total_billable_minutes).toBeNull()
        expect(reportRow.total_nonbillable_minutes).toBeNull()
        expect(reportRow.total_amount).toBeNull()
        continue
      }

      const expectedAmounts: Array<string | null> = []

      for (const re of reportEntries) {
        const entry = entryById.get(String(re.time_entry_id))
        expect(entry).toBeDefined()
        const project = projectById.get(String(entry!.time_project_id))
        expect(project).toBeDefined()

        if (reportRow.nonbillable_mode === 'exclude') {
          expect(entry!.is_billable).toBe(true)
        }

        const expectedFrozen = entryAmountExact(
          {
            isBillable: Boolean(entry!.is_billable),
            roundedMinutes: Number(entry!.rounded_minutes),
            rateOverrideAmount: entry!.rate_override_amount as string | null,
          },
          { hourlyRate: project!.hourlyRate },
        )
        expect(re.frozen_amount).toBe(expectedFrozen)
        expectedAmounts.push(expectedFrozen)

        expect(entry!.locked_report_id).toBe(reportRow.id)
        expect(entry!.locked_at).toEqual(reportRow.closed_at)
      }

      const expectedTotal = sumAmountsExact(expectedAmounts)
      expect(reportRow.total_amount).toBe(expectedTotal)
    }

    // All 4 combinations of (status, nonbillable_mode) are covered
    expect(reportCombos).toEqual(new Set(['closed:separate', 'draft:separate', 'closed:exclude', 'draft:exclude']))

    // Entries with duration >= 180 include the 15-minute break in ended_at matching their final segment
    const longEntries = entries.rows.staff_time_entries.filter((row) => Number(row.duration_minutes) >= 180)
    expect(longEntries.length).toBeGreaterThan(0)
    for (const longEntry of longEntries) {
      const segs = entries.rows.staff_time_entry_segments.filter((seg) => seg.time_entry_id === longEntry.id)
      const lastSeg = segs[segs.length - 1]
      expect(lastSeg).toBeDefined()
      expect((longEntry.ended_at as Date).getTime()).toBe((lastSeg!.ended_at as Date).getTime())
    }

    // Edge cases: zero minutes, non-billable, fractional rate
    expect(
      computeTimeEntryMoneyAmount({
        isBillable: true,
        roundedMinutes: 0,
        rateAmount: '185.75',
        currencyCode: 'USD',
      }),
    ).toBe('0')
    expect(
      computeTimeEntryMoneyAmount({
        isBillable: false,
        roundedMinutes: 90,
        rateAmount: '185.75',
        currencyCode: 'USD',
      }),
    ).toBeNull()
    expect(
      computeTimeEntryMoneyAmount({
        isBillable: true,
        roundedMinutes: 45,
        rateAmount: '135.5',
        currencyCode: 'EUR',
      }),
    ).toBe(entryAmountExact({ isBillable: true, roundedMinutes: 45, rateOverrideAmount: '135.5' }, null))
  })
})
