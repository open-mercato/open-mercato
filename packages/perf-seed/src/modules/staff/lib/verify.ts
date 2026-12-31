import type { EntityManager } from '@mikro-orm/postgresql'
import { sql } from 'kysely'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { decryptCustomFieldValue } from '@open-mercato/shared/lib/encryption/customFieldValues'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import {
  countScopedRows,
  selectRowsByIds,
  type CustomFieldDefIndex,
  type CustomFieldDraft,
  type PerfSeedDb,
  type SeedScope,
  type SqlRow,
  type TableSchemaInfo,
} from '@open-mercato/shared/lib/perfSeed'
import { E } from '@open-mercato/core/generated/entities.ids.generated'
import {
  StaffLeaveRequest,
  StaffSupportTicket,
  StaffTeamMember,
  StaffTimeEntry,
  StaffTimeProject,
  StaffTimeReport,
  StaffTimeTask,
} from '@open-mercato/core/modules/staff/data/entities'
import {
  buildEntryBatch,
  buildMemberBatch,
  buildReportBatch,
  buildTaskBatch,
} from './generator'
import {
  ENCRYPTION_ENTITY_BY_TABLE,
  STAFF_MANIFEST_COUNT_KEYS,
  type StaffGeneratorContext,
  type StaffManifestCounts,
  type StaffSeedTable,
} from './types'

export type StaffVerifyResult = {
  ok: boolean
  failures: string[]
  checked: { counts: number; rows: number }
}

export const VERIFY_SAMPLE_SIZE = 24

export function sampleIndices(
  totalCount: number,
  sampleSize: number = VERIFY_SAMPLE_SIZE,
  cycle: number = 20,
): number[] {
  if (totalCount <= 0 || sampleSize <= 0) return []
  const count = Math.min(totalCount, sampleSize)
  if (count === totalCount) {
    return Array.from({ length: totalCount }, (_, index) => index)
  }
  const mod = Math.max(1, Math.trunc(cycle))
  const indices = new Set<number>()
  for (let position = 0; position < count; position += 1) {
    const bucketStart = Math.floor((position * totalCount) / count)
    const bucketEnd = Math.max(bucketStart + 1, Math.floor(((position + 1) * totalCount) / count))
    const bucketWidth = bucketEnd - bucketStart
    const desiredResidue = position % mod
    const delta = (desiredResidue - (bucketStart % mod) + mod) % mod
    const candidate =
      delta < bucketWidth
        ? bucketStart + delta
        : bucketStart + (position % bucketWidth)
    indices.add(candidate)
  }
  return Array.from(indices).sort((left, right) => left - right)
}

export async function captureStaffTableCounts(
  db: PerfSeedDb,
  scope: SeedScope,
  schema: TableSchemaInfo | null = null,
): Promise<StaffManifestCounts> {
  const counts = {} as StaffManifestCounts
  for (const key of STAFF_MANIFEST_COUNT_KEYS) {
    if (key === 'custom_field_values') {
      counts[key] = await countScopedRows(db, 'custom_field_values', scope, {
        schema,
        where: sql`entity_id in (${E.staff.staff_team_member}, ${E.staff.staff_team_member_activity})`,
      })
    } else {
      counts[key] = await countScopedRows(db, key, scope, { schema })
    }
  }
  return counts
}

function normalizeJsonComparable(value: unknown): unknown {
  if (typeof value === 'string') {
    try {
      return JSON.parse(value)
    } catch {
      return value
    }
  }
  return value
}

function sameJsonValue(expected: unknown, actual: unknown): boolean {
  return JSON.stringify(normalizeJsonComparable(expected)) === JSON.stringify(normalizeJsonComparable(actual))
}

function sameScalarValue(expected: unknown, actual: unknown): boolean {
  if (expected === null || expected === undefined) return actual === null || actual === undefined
  if (expected instanceof Date) return actual instanceof Date && actual.getTime() === expected.getTime()
  return String(expected) === String(actual)
}

function compareScalarFields(
  label: string,
  expectedRow: SqlRow,
  actual: Record<string, unknown> | undefined,
  mapping: Record<string, string>,
  failures: string[],
): void {
  if (!actual) {
    failures.push(`${label}: row missing`)
    return
  }
  for (const [column, property] of Object.entries(mapping)) {
    if (!sameScalarValue(expectedRow[column], actual[property])) {
      failures.push(`${label}: ${column} decrypted value does not match generated plaintext`)
    }
  }
}

function toSnakeCase(value: string): string {
  return value.replace(/([A-Z])/g, '_$1').replace(/__/g, '_').toLowerCase()
}

async function assertCiphertextAtRest(input: {
  db: PerfSeedDb
  em: EntityManager
  service: TenantDataEncryptionService | null
  scope: SeedScope
  schema: TableSchemaInfo | null
  table: StaffSeedTable
  expectedRows: readonly SqlRow[]
  failures: string[]
}): Promise<void> {
  if (!isTenantDataEncryptionEnabled() || !input.expectedRows.length) return
  if (!input.service) {
    input.failures.push(`${input.table}: tenant data encryption is enabled but TenantDataEncryptionService is unavailable`)
    return
  }
  const fields = await input.service.getEncryptedFieldNames(
    ENCRYPTION_ENTITY_BY_TABLE[input.table],
    input.scope.tenantId,
    input.scope.organizationId,
    { ignoreRuntimeHealth: true, em: input.em },
  )
  if (!fields.length) return

  const rawRows = await selectRowsByIds(
    input.db,
    input.table,
    input.scope,
    input.expectedRows.map((row) => String(row.id)),
    { schema: input.schema },
  )
  const rawById = new Map(rawRows.map((row) => [String(row.id), row]))
  for (const expected of input.expectedRows) {
    const raw = rawById.get(String(expected.id))
    if (!raw) continue
    for (const field of fields) {
      const column = toSnakeCase(field)
      const plaintext = expected[column]
      if (typeof plaintext !== 'string' || !plaintext.length) continue
      const rawValue = raw[column]
      const rawUnwrapped =
        typeof rawValue === 'string'
          ? rawValue
          : typeof rawValue === 'object' && rawValue !== null
            ? JSON.stringify(rawValue)
            : String(rawValue ?? '')
      if (rawUnwrapped === plaintext || !isEncryptedPayloadShape(rawUnwrapped)) {
        input.failures.push(
          `${input.table}.${column}: stored value for ${String(expected.id)} is not encrypted ciphertext at rest`,
        )
      }
    }
  }
}

async function verifyCustomFields(input: {
  db: PerfSeedDb
  service: TenantDataEncryptionService | null
  scope: SeedScope
  schema: TableSchemaInfo | null
  defs: CustomFieldDefIndex
  drafts: readonly CustomFieldDraft[]
  failures: string[]
}): Promise<number> {
  if (!input.drafts.length) return 0
  const recordIds = Array.from(new Set(input.drafts.map((draft) => draft.recordId)))
  const rows = await selectRowsByIds(input.db, 'custom_field_values', input.scope, recordIds, {
    idColumn: 'record_id',
    schema: input.schema,
    where: sql`entity_id in (${E.staff.staff_team_member}, ${E.staff.staff_team_member_activity})`,
  })
  const byKey = new Map(rows.map((row) => [`${String(row.entity_id)}|${String(row.record_id)}|${String(row.field_key)}`, row]))
  const dekCache = new Map<string | null, string | null>()
  const encryptionEnabled = isTenantDataEncryptionEnabled()

  for (const draft of input.drafts) {
    const row = byKey.get(`${draft.entityId}|${draft.recordId}|${draft.fieldKey}`)
    if (!row) {
      input.failures.push(`custom_field_values: missing ${draft.entityId}.${draft.fieldKey} for ${draft.recordId}`)
      continue
    }
    const definition = input.defs.get(draft.entityId)?.get(draft.fieldKey) ?? null
    const stored = row.value_text ?? row.value_multiline ?? row.value_int ?? row.value_float ?? row.value_bool ?? null
    if (definition?.encrypted && encryptionEnabled && stored !== null && String(stored) === String(draft.value)) {
      input.failures.push(
        `custom_field_values: ${draft.entityId}.${draft.fieldKey} for ${draft.recordId} stored as plaintext while encryption is enabled`,
      )
    }
    const decoded = definition?.encrypted
      ? await decryptCustomFieldValue(stored, input.scope.tenantId, input.service, dekCache, { kind: definition.kind })
      : stored
    if (String(decoded) !== String(draft.value)) {
      input.failures.push(`custom_field_values: ${draft.entityId}.${draft.fieldKey} for ${draft.recordId} failed round-trip`)
    }
  }
  return input.drafts.length
}

export async function verifyStaffSeed(input: {
  ctx: StaffGeneratorContext
  db: PerfSeedDb
  em: EntityManager
  service: TenantDataEncryptionService | null
  schema: TableSchemaInfo | null
  customFieldDefs: CustomFieldDefIndex
  expected: StaffManifestCounts
  baseline: StaffManifestCounts
}): Promise<StaffVerifyResult> {
  const { ctx, db, em, service, schema } = input
  const failures: string[] = []

  const current = await captureStaffTableCounts(db, ctx.scope, schema)
  for (const key of STAFF_MANIFEST_COUNT_KEYS) {
    const actualDelta = current[key] - input.baseline[key]
    if (actualDelta !== input.expected[key]) {
      failures.push(`count ${key}: expected ${input.expected[key]}, found ${actualDelta}`)
    }
  }

  const decryptionScope = {
    tenantId: ctx.scope.tenantId,
    organizationId: ctx.scope.organizationId,
    encryptionService: service,
  }
  const baseWhere = { tenantId: ctx.scope.tenantId, organizationId: ctx.scope.organizationId }

  const memberBatches = sampleIndices(ctx.memberCount).map((idx) => buildMemberBatch(ctx, idx, idx + 1))
  const memberRows = memberBatches.flatMap((batch) => batch.rows.staff_team_members)
  const leaveRows = memberBatches.flatMap((batch) => batch.rows.staff_leave_requests)
  const customFieldDrafts = memberBatches.flatMap((batch) => batch.customFields).slice(0, 60)

  const members = memberRows.length
    ? await findWithDecryption(
        em,
        StaffTeamMember,
        { ...baseWhere, id: { $in: memberRows.map((row) => String(row.id)) } },
        {},
        decryptionScope,
      )
    : []
  const memberById = new Map(members.map((row) => [row.id, row as unknown as Record<string, unknown>]))
  for (const row of memberRows) {
    compareScalarFields(`staff_team_members ${String(row.id)}`, row, memberById.get(String(row.id)), {
      display_name: 'displayName',
      is_active: 'isActive',
    }, failures)
  }

  const leaves = leaveRows.length
    ? await findWithDecryption(
        em,
        StaffLeaveRequest,
        { ...baseWhere, id: { $in: leaveRows.map((row) => String(row.id)) } },
        {},
        decryptionScope,
      )
    : []
  const leaveById = new Map(leaves.map((row) => [row.id, row as unknown as Record<string, unknown>]))
  for (const row of leaveRows) {
    compareScalarFields(`staff_leave_requests ${String(row.id)}`, row, leaveById.get(String(row.id)), {
      status: 'status',
      note: 'note',
      decision_comment: 'decisionComment',
      unavailability_reason_value: 'unavailabilityReasonValue',
    }, failures)
  }

  const sampledProjectIds = sampleIndices(ctx.refs.projects.length, 10, 12).map((idx) => ctx.refs.projects[idx].id)
  const projects = sampledProjectIds.length
    ? await findWithDecryption(em, StaffTimeProject, { ...baseWhere, id: { $in: sampledProjectIds } }, {}, decryptionScope)
    : []
  const projectById = new Map(projects.map((row) => [row.id, row]))
  for (const projectId of sampledProjectIds) {
    const expected = ctx.refs.projects.find((item) => item.id === projectId)
    const actual = projectById.get(projectId)
    if (!actual || !expected) {
      failures.push(`staff_time_projects ${projectId}: row missing`)
      continue
    }
    if (actual.code !== expected.code || actual.currencyCode !== expected.currencyCode) {
      failures.push(`staff_time_projects ${projectId}: code/currency mismatch`)
    }
  }

  const taskBatches = sampleIndices(ctx.taskCount, VERIFY_SAMPLE_SIZE, 20).map((idx) => buildTaskBatch(ctx, idx, idx + 1))
  const taskRows = taskBatches.flatMap((batch) => batch.rows.staff_time_tasks)
  const ticketRows = taskBatches.flatMap((batch) => batch.rows.staff_support_tickets)

  const tasks = taskRows.length
    ? await findWithDecryption(
        em,
        StaffTimeTask,
        { ...baseWhere, id: { $in: taskRows.map((row) => String(row.id)) } },
        {},
        decryptionScope,
      )
    : []
  const taskById = new Map(tasks.map((row) => [row.id, row as unknown as Record<string, unknown>]))
  for (const row of taskRows) {
    compareScalarFields(`staff_time_tasks ${String(row.id)}`, row, taskById.get(String(row.id)), {
      reference: 'reference',
      title: 'title',
      source: 'source',
    }, failures)
  }

  const tickets = ticketRows.length
    ? await findWithDecryption(
        em,
        StaffSupportTicket,
        { ...baseWhere, id: { $in: ticketRows.map((row) => String(row.id)) } },
        {},
        decryptionScope,
      )
    : []
  const ticketById = new Map(tickets.map((row) => [row.id, row]))
  for (const row of ticketRows) {
    const actual = ticketById.get(String(row.id))
    if (!actual) {
      failures.push(`staff_support_tickets ${String(row.id)}: row missing`)
      continue
    }
    if (actual.supportReference !== row.support_reference || actual.categoryValue !== row.category_value) {
      failures.push(`staff_support_tickets ${String(row.id)}: reference/category mismatch`)
    }
    if (!sameJsonValue(row.customer_request_snapshot, actual.customerRequestSnapshot)) {
      failures.push(`staff_support_tickets ${String(row.id)}: customer_request_snapshot decrypted value does not match generated plaintext`)
    }
  }

  const entryBatches = sampleIndices(ctx.entryCount, VERIFY_SAMPLE_SIZE, 20).map((idx) => buildEntryBatch(ctx, idx, idx + 1))
  const entryRows = entryBatches.flatMap((batch) => batch.rows.staff_time_entries)
  const entries = entryRows.length
    ? await findWithDecryption(
        em,
        StaffTimeEntry,
        { ...baseWhere, id: { $in: entryRows.map((row) => String(row.id)) } },
        {},
        decryptionScope,
      )
    : []
  const entryById = new Map(entries.map((row) => [row.id, row as unknown as Record<string, unknown>]))
  for (const row of entryRows) {
    compareScalarFields(`staff_time_entries ${String(row.id)}`, row, entryById.get(String(row.id)), {
      duration_minutes: 'durationMinutes',
      rounded_minutes: 'roundedMinutes',
      is_billable: 'isBillable',
      source: 'source',
    }, failures)
  }

  const reportBatches = sampleIndices(ctx.reportCount, 8, 4).map((idx) => buildReportBatch(ctx, idx, idx + 1))
  const reportRows = reportBatches.flatMap((batch) => batch.rows.staff_time_reports)
  const reports = reportRows.length
    ? await findWithDecryption(
        em,
        StaffTimeReport,
        { ...baseWhere, id: { $in: reportRows.map((row) => String(row.id)) } },
        {},
        decryptionScope,
      )
    : []
  const reportById = new Map(reports.map((row) => [row.id, row as unknown as Record<string, unknown>]))
  for (const row of reportRows) {
    compareScalarFields(`staff_time_reports ${String(row.id)}`, row, reportById.get(String(row.id)), {
      reference: 'reference',
      status: 'status',
      total_billable_minutes: 'totalBillableMinutes',
      total_nonbillable_minutes: 'totalNonbillableMinutes',
      total_amount: 'totalAmount',
    }, failures)
  }

  await assertCiphertextAtRest({
    db,
    em,
    service,
    scope: ctx.scope,
    schema,
    table: 'staff_leave_requests',
    expectedRows: leaveRows,
    failures,
  })
  await assertCiphertextAtRest({
    db,
    em,
    service,
    scope: ctx.scope,
    schema,
    table: 'staff_support_tickets',
    expectedRows: ticketRows,
    failures,
  })

  const customFieldChecks = await verifyCustomFields({
    db,
    service,
    scope: ctx.scope,
    schema,
    defs: input.customFieldDefs,
    drafts: customFieldDrafts,
    failures,
  })

  return {
    ok: failures.length === 0,
    failures,
    checked: {
      counts: STAFF_MANIFEST_COUNT_KEYS.length,
      rows:
        memberRows.length
        + leaveRows.length
        + sampledProjectIds.length
        + taskRows.length
        + ticketRows.length
        + entryRows.length
        + reportRows.length
        + customFieldChecks,
    },
  }
}
