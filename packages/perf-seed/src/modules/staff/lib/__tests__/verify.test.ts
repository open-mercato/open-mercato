import { randomBytes } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { encryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
} from 'kysely'
import {
  createSeedNamespace,
  parseAnchorDate,
  type CustomFieldDefIndex,
  type PerfSeedDatabase,
  type PerfSeedDb,
} from '@open-mercato/shared/lib/perfSeed'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  StaffLeaveRequest,
  StaffSupportTicket,
  StaffTeamMember,
  StaffTimeEntry,
  StaffTimeProject,
  StaffTimeReport,
  StaffTimeTask,
} from '@open-mercato/core/modules/staff/data/entities'
import { buildEntryBatch, buildMemberBatch, buildReportBatch, buildTaskBatch } from '../generator'
import { resolveScaledCounts, STAFF_PERF_PROFILE_V1, STAFF_PERF_SUITE } from '../profile'
import { buildStaffSetupBundle, defaultStaffSeedDictionaries } from '../setup'
import { emptyStaffManifestCounts, type StaffGeneratorContext, type StaffManifestCounts } from '../types'
import { sampleIndices, verifyStaffSeed } from '../verify'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
}))

const mockFindWithDecryption = findWithDecryption as jest.MockedFunction<typeof findWithDecryption>

const SCOPE = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}

function makeFixture() {
  const anchor = parseAnchorDate('2026-11-26')
  const namespace = createSeedNamespace({
    suite: STAFF_PERF_SUITE,
    profile: STAFF_PERF_PROFILE_V1.id,
    seed: 42,
    scope: SCOPE,
  })
  const scaled = resolveScaledCounts(STAFF_PERF_PROFILE_V1, 'XS', 0.1)
  const setup = buildStaffSetupBundle({
    profile: STAFF_PERF_PROFILE_V1,
    tier: 'XS',
    scope: SCOPE,
    namespace,
    anchor,
    teamCount: scaled.teamCount,
    projectCount: scaled.projectCount,
    owners: [],
    dictionaries: defaultStaffSeedDictionaries(),
  })
  const ctx: StaffGeneratorContext = {
    profile: STAFF_PERF_PROFILE_V1,
    tier: 'XS',
    seed: 42,
    anchor,
    scale: 0.1,
    scope: SCOPE,
    namespace,
    ...scaled,
    refs: setup.refs,
  }
  const members = buildMemberBatch(ctx, 0, ctx.memberCount)
  const tasks = buildTaskBatch(ctx, 0, ctx.taskCount)
  const entries = buildEntryBatch(ctx, 0, ctx.entryCount)
  const reports = buildReportBatch(ctx, 0, ctx.reportCount)
  const expected: StaffManifestCounts = {
    ...emptyStaffManifestCounts(),
    staff_teams: setup.rows.staff_teams.length,
    staff_team_roles: setup.rows.staff_team_roles.length,
    staff_time_tags: setup.rows.staff_time_tags.length,
    staff_time_projects: setup.rows.staff_time_projects.length,
    staff_time_task_statuses: setup.rows.staff_time_task_statuses.length,
    staff_support_routing_rules: setup.rows.staff_support_routing_rules.length,
    staff_team_members: members.rows.staff_team_members.length,
    staff_team_member_addresses: members.rows.staff_team_member_addresses.length,
    staff_team_member_job_histories: members.rows.staff_team_member_job_histories.length,
    staff_team_member_comments: members.rows.staff_team_member_comments.length,
    staff_team_member_activities: members.rows.staff_team_member_activities.length,
    staff_leave_requests: members.rows.staff_leave_requests.length,
    staff_time_project_members: members.rows.staff_time_project_members.length,
    staff_timesheet_preferences: members.rows.staff_timesheet_preferences.length,
    staff_time_tasks: tasks.rows.staff_time_tasks.length,
    staff_support_tickets: tasks.rows.staff_support_tickets.length,
    staff_time_task_tags: tasks.rows.staff_time_task_tags.length,
    staff_time_task_comments: tasks.rows.staff_time_task_comments.length,
    staff_time_entries: entries.rows.staff_time_entries.length,
    staff_time_entry_segments: entries.rows.staff_time_entry_segments.length,
    staff_time_entry_tags: entries.rows.staff_time_entry_tags.length,
    staff_time_reports: reports.rows.staff_time_reports.length,
    staff_time_report_projects: reports.rows.staff_time_report_projects.length,
    staff_time_report_entries: reports.rows.staff_time_report_entries.length,
    staff_time_report_events: reports.rows.staff_time_report_events.length,
    custom_field_values: members.customFields.length,
  }
  return { ctx, setup, members, tasks, entries, reports, expected }
}

function makeFakeDb(
  counts: StaffManifestCounts,
  rawTables: Record<string, Array<Record<string, unknown>>>,
): PerfSeedDb {
  const connection: DatabaseConnection = {
    executeQuery: async <R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> => {
      const query = compiledQuery.sql
      const fromMatch = /from\s+"?([a-z0-9_]+)"?/i.exec(query)
      const table = fromMatch?.[1] ?? ''
      if (/select\s+count\(\*\)/i.test(query)) {
        return { rows: [{ total: counts[table as keyof StaffManifestCounts] ?? 0 }] as unknown as R[] }
      }
      return { rows: (rawTables[table] ?? []) as unknown as R[] }
    },
    streamQuery: async function* () {
      return
    },
  }
  const driver: Driver = {
    init: async () => undefined,
    acquireConnection: async () => connection,
    beginTransaction: async () => undefined,
    commitTransaction: async () => undefined,
    rollbackTransaction: async () => undefined,
    releaseConnection: async () => undefined,
    destroy: async () => undefined,
  }
  return new Kysely<PerfSeedDatabase>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
}

describe('staff perfSeed verify', () => {
  const previousFlag = process.env.TENANT_DATA_ENCRYPTION

  beforeEach(() => {
    jest.clearAllMocks()
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
  })

  afterEach(() => {
    if (previousFlag === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = previousFlag
  })

  it('passes when counts, decrypted values, ciphertext at rest, and custom fields all match', async () => {
    const { ctx, members, tasks, entries, reports, expected } = makeFixture()
    const testDek = randomBytes(32).toString('base64')
    const validCipher = encryptWithAesGcm('fixture-secret', testDek).value

    mockFindWithDecryption.mockImplementation((async (_em, entity) => {
      if (entity === StaffTeamMember) {
        return members.rows.staff_team_members.map((r) => ({
          id: r.id,
          displayName: r.display_name,
          isActive: r.is_active,
        }))
      }
      if (entity === StaffLeaveRequest) {
        return members.rows.staff_leave_requests.map((r) => ({
          id: r.id,
          status: r.status,
          note: r.note,
          decisionComment: r.decision_comment,
          unavailabilityReasonValue: r.unavailability_reason_value,
        }))
      }
      if (entity === StaffTimeProject) {
        return ctx.refs.projects.map((p) => ({ id: p.id, code: p.code, currencyCode: p.currencyCode }))
      }
      if (entity === StaffTimeTask) {
        return tasks.rows.staff_time_tasks.map((r) => ({
          id: r.id,
          reference: r.reference,
          title: r.title,
          source: r.source,
        }))
      }
      if (entity === StaffSupportTicket) {
        return tasks.rows.staff_support_tickets.map((r) => ({
          id: r.id,
          supportReference: r.support_reference,
          categoryValue: r.category_value,
          customerRequestSnapshot: JSON.parse(String(r.customer_request_snapshot)),
        }))
      }
      if (entity === StaffTimeEntry) {
        return entries.rows.staff_time_entries.map((r) => ({
          id: r.id,
          durationMinutes: r.duration_minutes,
          roundedMinutes: r.rounded_minutes,
          isBillable: r.is_billable,
          source: r.source,
        }))
      }
      if (entity === StaffTimeReport) {
        return reports.rows.staff_time_reports.map((r) => ({
          id: r.id,
          reference: r.reference,
          status: r.status,
          totalBillableMinutes: r.total_billable_minutes,
          totalNonbillableMinutes: r.total_nonbillable_minutes,
          totalAmount: r.total_amount,
        }))
      }
      return []
    }) as typeof findWithDecryption)

    const rawTables: Record<string, Array<Record<string, unknown>>> = {
      staff_leave_requests: members.rows.staff_leave_requests.map((r) => ({
        id: r.id,
        note: validCipher,
        decision_comment: r.decision_comment ? validCipher : null,
        unavailability_reason_value: validCipher,
      })),
      staff_support_tickets: tasks.rows.staff_support_tickets.map((r) => ({
        id: r.id,
        customer_request_snapshot: validCipher,
      })),
      custom_field_values: members.customFields.map((draft) => ({
        entity_id: draft.entityId,
        record_id: draft.recordId,
        field_key: draft.fieldKey,
        value_text: typeof draft.value === 'string' ? draft.value : null,
        value_int: typeof draft.value === 'number' && Number.isInteger(draft.value) ? draft.value : null,
        value_float: typeof draft.value === 'number' && !Number.isInteger(draft.value) ? draft.value : null,
        value_bool: typeof draft.value === 'boolean' ? draft.value : null,
        value_multiline: null,
      })),
    }

    const fakeService = {
      getEncryptedFieldNames: jest.fn(async (entityId: string) => {
        if (entityId === 'staff:staff_leave_request') return ['note', 'decision_comment', 'unavailability_reason_value']
        if (entityId === 'staff:staff_support_ticket') return ['customer_request_snapshot']
        return []
      }),
    } as unknown as TenantDataEncryptionService

    const result = await verifyStaffSeed({
      ctx,
      db: makeFakeDb(expected, rawTables),
      em: {} as EntityManager,
      service: fakeService,
      schema: null,
      customFieldDefs: new Map() as CustomFieldDefIndex,
      expected,
      baseline: emptyStaffManifestCounts(),
    })

    expect(result.failures).toEqual([])
    expect(result.ok).toBe(true)
    expect(result.checked.counts).toBe(Object.keys(expected).length)
    expect(result.checked.rows).toBeGreaterThan(0)
  })

  it('reports plaintext-at-rest leaks and count drift as failures', async () => {
    const { ctx, members, tasks, entries, reports, expected } = makeFixture()
    const driftedCounts = { ...expected, staff_team_members: expected.staff_team_members - 1 }

    mockFindWithDecryption.mockImplementation((async (_em, entity) => {
      if (entity === StaffTeamMember) return members.rows.staff_team_members.map((r) => ({ id: r.id, displayName: r.display_name, isActive: r.is_active }))
      if (entity === StaffLeaveRequest) return members.rows.staff_leave_requests.map((r) => ({ id: r.id, status: r.status, note: r.note, decisionComment: r.decision_comment, unavailabilityReasonValue: r.unavailability_reason_value }))
      if (entity === StaffTimeProject) return ctx.refs.projects.map((p) => ({ id: p.id, code: p.code, currencyCode: p.currencyCode }))
      if (entity === StaffTimeTask) return tasks.rows.staff_time_tasks.map((r) => ({ id: r.id, reference: r.reference, title: r.title, source: r.source }))
      if (entity === StaffSupportTicket) return tasks.rows.staff_support_tickets.map((r) => ({ id: r.id, supportReference: r.support_reference, categoryValue: r.category_value, customerRequestSnapshot: JSON.parse(String(r.customer_request_snapshot)) }))
      if (entity === StaffTimeEntry) return entries.rows.staff_time_entries.map((r) => ({ id: r.id, durationMinutes: r.duration_minutes, roundedMinutes: r.rounded_minutes, isBillable: r.is_billable, source: r.source }))
      if (entity === StaffTimeReport) return reports.rows.staff_time_reports.map((r) => ({ id: r.id, reference: r.reference, status: r.status, totalBillableMinutes: r.total_billable_minutes, totalNonbillableMinutes: r.total_nonbillable_minutes, totalAmount: r.total_amount }))
      return []
    }) as typeof findWithDecryption)

    const rawTables: Record<string, Array<Record<string, unknown>>> = {
      staff_leave_requests: members.rows.staff_leave_requests.map((r) => ({
        id: r.id,
        note: r.note, // plaintext leak!
        decision_comment: r.decision_comment,
        unavailability_reason_value: r.unavailability_reason_value,
      })),
      staff_support_tickets: tasks.rows.staff_support_tickets.map((r) => ({
        id: r.id,
        customer_request_snapshot: JSON.parse(String(r.customer_request_snapshot)), // plaintext jsonb leak!
      })),
      custom_field_values: members.customFields.map((draft) => ({
        entity_id: draft.entityId,
        record_id: draft.recordId,
        field_key: draft.fieldKey,
        value_text: typeof draft.value === 'string' ? draft.value : null,
        value_int: typeof draft.value === 'number' && Number.isInteger(draft.value) ? draft.value : null,
        value_float: typeof draft.value === 'number' && !Number.isInteger(draft.value) ? draft.value : null,
        value_bool: typeof draft.value === 'boolean' ? draft.value : null,
        value_multiline: null,
      })),
    }

    const fakeService = {
      getEncryptedFieldNames: jest.fn(async (entityId: string) => {
        if (entityId === 'staff:staff_leave_request') return ['note']
        if (entityId === 'staff:staff_support_ticket') return ['customer_request_snapshot']
        return []
      }),
    } as unknown as TenantDataEncryptionService

    const result = await verifyStaffSeed({
      ctx,
      db: makeFakeDb(driftedCounts, rawTables),
      em: {} as EntityManager,
      service: fakeService,
      schema: null,
      customFieldDefs: new Map() as CustomFieldDefIndex,
      expected,
      baseline: emptyStaffManifestCounts(),
    })

    expect(result.ok).toBe(false)
    expect(result.failures.some((f) => f.includes('count staff_team_members'))).toBe(true)
    expect(result.failures.some((f) => f.includes('staff_leave_requests.note'))).toBe(true)
    expect(result.failures.some((f) => f.includes('staff_support_tickets.customer_request_snapshot'))).toBe(true)
  })

  it('sampleIndices stratifies across task/entry/project cycles on Tiers XS/S/M/L without modulo aliasing', () => {
    for (const totalTasks of [120, 1_200, 6_000, 24_000]) {
      const sampled = sampleIndices(totalTasks, 24, 20)
      expect(sampled).toHaveLength(24)
      expect(sampled.some((i) => i % 5 === 0)).toBe(true)
      expect(sampled.some((i) => i % 5 !== 0)).toBe(true)
      const portalSeqMods = new Set(
        sampled.filter((i) => i % 5 === 0).map((i) => (Math.floor(i / 5) + 1) % 4),
      )
      expect(portalSeqMods.size).toBe(4)
    }

    for (const totalEntries of [300, 3_000, 15_000, 60_000]) {
      const sampled = sampleIndices(totalEntries, 24, 20)
      expect(sampled).toHaveLength(24)
      expect(sampled.some((i) => i % 5 === 4)).toBe(true)
      expect(sampled.some((i) => i % 5 !== 4)).toBe(true)
      expect(new Set(sampled.map((i) => i % 4)).size).toBe(4)
    }

    for (const totalProjects of [40, 120, 300]) {
      const sampled = sampleIndices(totalProjects, 10, 12)
      expect(sampled).toHaveLength(10)
      expect(new Set(sampled.map((i) => i % 4)).size).toBe(4)
      expect(new Set(sampled.map((i) => i % 3)).size).toBe(3)
    }
  })
})
