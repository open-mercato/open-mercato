import type { EntityManager } from '@mikro-orm/postgresql'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  parseDecryptedFieldValue,
  type TenantDataEncryptionService,
} from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import {
  canonicalJson,
  countScopedRows,
  selectRowsByIds,
  type PerfSeedDb,
  type SeedScope,
  type SqlRow,
  type TableSchemaInfo,
} from '@open-mercato/shared/lib/perfSeed'
import {
  WarrantyClaim,
  WarrantyClaimEvent,
  WarrantyClaimLine,
  WarrantyClaimRegistration,
  WarrantyTroubleshootingGuide,
  WarrantyVendorPolicy,
} from '@open-mercato/core/modules/warranty_claims/data/entities'
import { CLAIM_TYPES } from '@open-mercato/core/modules/warranty_claims/data/validators'
import {
  buildClaimBatch,
  buildReferenceBatch,
  buildRegistrationBatch,
} from './generator'
import {
  ENCRYPTION_ENTITY_BY_TABLE,
  MANIFEST_COUNT_KEYS,
  TABLE_BY_MANIFEST_KEY,
  type GeneratorContext,
  type ManifestCountKey,
  type ManifestCounts,
  type WarrantyClaimsSeedTable,
} from './types'

export type VerifyResult = {
  ok: boolean
  failures: string[]
  checked: { counts: number; rows: number }
}

export const VERIFY_SAMPLE_SIZE = 50

export function sampleIndices(
  totalCount: number,
  size: number = VERIFY_SAMPLE_SIZE,
  cycle: number = 120,
): number[] {
  if (totalCount <= 0 || size <= 0) return []
  const total = Math.min(size, totalCount)
  if (total === totalCount) {
    return Array.from({ length: totalCount }, (_, index) => index)
  }
  const indices = new Set<number>()
  for (let position = 0; position < total; position += 1) {
    const bucketStart = Math.floor((position * totalCount) / total)
    const bucketEnd = Math.max(bucketStart + 1, Math.floor(((position + 1) * totalCount) / total))
    const bucketWidth = bucketEnd - bucketStart
    const effectiveCycle =
      bucketWidth >= cycle
        ? Math.max(1, Math.trunc(cycle))
        : bucketWidth >= 24
          ? 24
          : bucketWidth
    const desiredResidue = position % effectiveCycle
    const delta = (desiredResidue - (bucketStart % effectiveCycle) + effectiveCycle) % effectiveCycle
    const candidate =
      delta < bucketWidth
        ? bucketStart + delta
        : bucketStart + (position % bucketWidth)
    indices.add(candidate)
  }
  return Array.from(indices).sort((left, right) => left - right)
}

export type CountComparison = {
  key: ManifestCountKey
  expected: number
  actual: number
}

export function compareCounts(
  expected: ManifestCounts,
  baseline: ManifestCounts,
  current: ManifestCounts,
): CountComparison[] {
  return MANIFEST_COUNT_KEYS.map((key) => ({
    key,
    expected: expected[key],
    actual: current[key] - baseline[key],
  }))
}

export async function captureTableCounts(
  db: PerfSeedDb,
  scope: SeedScope,
  schema?: TableSchemaInfo | null,
): Promise<ManifestCounts> {
  const counts = {} as ManifestCounts
  for (const key of MANIFEST_COUNT_KEYS) {
    const table = TABLE_BY_MANIFEST_KEY[key]
    counts[key] = await countScopedRows(db, table, scope, { schema })
  }
  return counts
}

function normalizeComparable(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        return canonicalJson(JSON.parse(trimmed))
      } catch {
        return value
      }
    }
    return value
  }
  if (typeof value === 'object') return canonicalJson(value)
  return String(value)
}

function sameValue(expected: unknown, actual: unknown): boolean {
  if (expected === null || expected === undefined) return actual === null || actual === undefined
  if (expected instanceof Date) return actual instanceof Date && actual.getTime() === expected.getTime()
  const normalizedExpected = normalizeComparable(expected)
  const normalizedActual = normalizeComparable(
    typeof actual === 'string' && (normalizedExpected.startsWith('{') || normalizedExpected.startsWith('['))
      ? parseDecryptedFieldValue(actual)
      : actual,
  )
  return normalizedExpected === normalizedActual
}

function sameNumeric(expected: unknown, actual: unknown): boolean {
  if (expected === null || expected === undefined) return actual === null || actual === undefined
  if (actual === null || actual === undefined || actual === '') return false
  const left = Number(expected)
  const right = Number(actual)
  if (!Number.isFinite(left) || !Number.isFinite(right)) return String(expected) === String(actual)
  return left.toFixed(4) === right.toFixed(4)
}

function compareFields(
  label: string,
  expectedRow: SqlRow,
  actual: Record<string, unknown> | undefined,
  mapping: Record<string, string>,
  numericColumns: ReadonlySet<string>,
  failures: string[],
): void {
  if (!actual) {
    failures.push(`${label}: row missing`)
    return
  }
  for (const [column, property] of Object.entries(mapping)) {
    const matches = numericColumns.has(column)
      ? sameNumeric(expectedRow[column], actual[property])
      : sameValue(expectedRow[column], actual[property])
    if (!matches) {
      failures.push(`${label}: ${column} decrypted value does not match generated plaintext`)
    }
  }
}

type EncryptedWarrantyTable = Extract<
  WarrantyClaimsSeedTable,
  | 'warranty_claims'
  | 'warranty_claim_lines'
  | 'warranty_claim_events'
  | 'warranty_claim_registrations'
  | 'warranty_claim_vendor_policies'
>

async function assertCiphertextAtRest(
  db: PerfSeedDb,
  em: EntityManager,
  service: TenantDataEncryptionService | null,
  ctx: GeneratorContext,
  schema: TableSchemaInfo | null | undefined,
  table: EncryptedWarrantyTable,
  expectedRows: SqlRow[],
  failures: string[],
): Promise<void> {
  if (!isTenantDataEncryptionEnabled() || !expectedRows.length) return
  if (!service) {
    failures.push(`${table}: tenant data encryption is enabled but TenantDataEncryptionService is unavailable`)
    return
  }
  const fields = await service.getEncryptedFieldNames(
    ENCRYPTION_ENTITY_BY_TABLE[table],
    ctx.scope.tenantId,
    ctx.scope.organizationId,
    { ignoreRuntimeHealth: true, em },
  )
  if (!fields.length) return

  const rawRows = await selectRowsByIds(
    db,
    table,
    ctx.scope,
    expectedRows.map((row) => String(row.id)),
    { schema },
  )
  const rawById = new Map(rawRows.map((row) => [String(row.id), row]))

  for (const expected of expectedRows) {
    const raw = rawById.get(String(expected.id))
    if (!raw) continue
    for (const field of fields) {
      const column = field.replace(/([A-Z])/g, '_$1').toLowerCase()
      const plaintext = expected[column]
      if (plaintext === null || plaintext === undefined || plaintext === '') continue
      const stored = raw[column]
      if (stored === null || stored === undefined) {
        failures.push(`${table}.${column}: missing stored value for ${String(expected.id)} while encryption is enabled`)
        continue
      }
      if (typeof stored !== 'string') {
        failures.push(`${table}.${column}: stored as non-string for ${String(expected.id)} while encryption is enabled`)
        continue
      }
      if (stored === String(plaintext) || !isEncryptedPayloadShape(stored)) {
        failures.push(`${table}.${column}: stored without valid ciphertext shape for ${String(expected.id)} while encryption is enabled`)
      }
    }
  }
}

export async function verifySeed(input: {
  ctx: GeneratorContext
  db: PerfSeedDb
  em: EntityManager
  service: TenantDataEncryptionService | null
  schema?: TableSchemaInfo | null
  expected: ManifestCounts
  baseline: ManifestCounts
}): Promise<VerifyResult> {
  const { ctx, db, em, service, schema } = input
  const failures: string[] = []
  const current = await captureTableCounts(db, ctx.scope, schema)

  const comparisons = compareCounts(input.expected, input.baseline, current)
  for (const comparison of comparisons) {
    if (comparison.actual !== comparison.expected) {
      failures.push(`count ${comparison.key}: expected ${comparison.expected}, found ${comparison.actual}`)
    }
  }
  if (current.settings < 1) {
    failures.push(`settings: expected at least 1 warranty_claim_settings row, found ${current.settings}`)
  }
  if (current.sequences < CLAIM_TYPES.length) {
    failures.push(`sequences: expected at least ${CLAIM_TYPES.length} warranty_claim_sequences rows, found ${current.sequences}`)
  }

  const claimIndices = sampleIndices(ctx.primaryClaimCount)
  const claimBatches = claimIndices.map((index) => buildClaimBatch(ctx, index, index + 1))
  const regIndices = sampleIndices(ctx.registrationCount, Math.min(VERIFY_SAMPLE_SIZE, ctx.registrationCount))
  const regBatches = regIndices.map((index) => buildRegistrationBatch(ctx, index, index + 1))
  const refBatch = buildReferenceBatch(ctx)

  const claimRows = claimBatches.flatMap((batch) => batch.rows.warranty_claims)
  const lineRows = claimBatches.flatMap((batch) => batch.rows.warranty_claim_lines.slice(0, 1))
  const eventRows = claimBatches.flatMap((batch) => batch.rows.warranty_claim_events.slice(0, 1))
  const registrationRows = regBatches.flatMap((batch) => batch.rows.warranty_claim_registrations)
  const vendorPolicyRows = refBatch.rows.warranty_claim_vendor_policies
  const guideRows = refBatch.rows.warranty_claim_troubleshooting_guides

  const scopeFilter = { tenantId: ctx.scope.tenantId, organizationId: ctx.scope.organizationId }
  const decryptScope = service ? { ...ctx.scope, encryptionService: service } : ctx.scope

  let checkedRows = 0

  if (claimRows.length > 0) {
    const loaded = await findWithDecryption(
      em,
      WarrantyClaim,
      { ...scopeFilter, id: { $in: claimRows.map((row) => String(row.id)) }, deletedAt: null },
      {},
      decryptScope,
    )
    const byId = new Map(loaded.map((row) => [row.id, row as unknown as Record<string, unknown>]))
    const numericCols = new Set(['total_claimed_amount', 'total_approved_amount', 'total_recovered_amount'])
    for (const expectedRow of claimRows) {
      checkedRows += 1
      compareFields(
        `warranty_claims(${String(expectedRow.id)})`,
        expectedRow,
        byId.get(String(expectedRow.id)),
        {
          claim_number: 'claimNumber',
          claim_type: 'claimType',
          status: 'status',
          customer_name: 'customerName',
          contact_email: 'contactEmail',
          notes: 'notes',
          resolution_summary: 'resolutionSummary',
          total_claimed_amount: 'totalClaimedAmount',
          total_approved_amount: 'totalApprovedAmount',
          total_recovered_amount: 'totalRecoveredAmount',
        },
        numericCols,
        failures,
      )
    }
    await assertCiphertextAtRest(db, em, service, ctx, schema, 'warranty_claims', claimRows, failures)
  }

  if (lineRows.length > 0) {
    const loaded = await findWithDecryption(
      em,
      WarrantyClaimLine,
      { ...scopeFilter, id: { $in: lineRows.map((row) => String(row.id)) }, deletedAt: null },
      {},
      decryptScope,
    )
    const byId = new Map(loaded.map((row) => [row.id, row as unknown as Record<string, unknown>]))
    const numericCols = new Set(['credit_amount', 'restocking_fee', 'core_charge_amount', 'core_credit_amount'])
    for (const expectedRow of lineRows) {
      checkedRows += 1
      compareFields(
        `warranty_claim_lines(${String(expectedRow.id)})`,
        expectedRow,
        byId.get(String(expectedRow.id)),
        {
          sku: 'sku',
          line_status: 'lineStatus',
          disposition: 'disposition',
          condition_grade: 'conditionGrade',
          quarantine_status: 'quarantineStatus',
          fault_description: 'faultDescription',
          inspection_notes: 'inspectionNotes',
          credit_amount: 'creditAmount',
          restocking_fee: 'restockingFee',
          core_charge_amount: 'coreChargeAmount',
          core_credit_amount: 'coreCreditAmount',
          assessment_payload: 'assessmentPayload',
        },
        numericCols,
        failures,
      )
    }
    await assertCiphertextAtRest(db, em, service, ctx, schema, 'warranty_claim_lines', lineRows, failures)
  }

  if (eventRows.length > 0) {
    const loaded = await findWithDecryption(
      em,
      WarrantyClaimEvent,
      { ...scopeFilter, id: { $in: eventRows.map((row) => String(row.id)) } },
      {},
      decryptScope,
    )
    const byId = new Map(loaded.map((row) => [row.id, row as unknown as Record<string, unknown>]))
    for (const expectedRow of eventRows) {
      checkedRows += 1
      compareFields(
        `warranty_claim_events(${String(expectedRow.id)})`,
        expectedRow,
        byId.get(String(expectedRow.id)),
        {
          kind: 'kind',
          visibility: 'visibility',
          body: 'body',
        },
        new Set(),
        failures,
      )
    }
    await assertCiphertextAtRest(db, em, service, ctx, schema, 'warranty_claim_events', eventRows, failures)
  }

  if (registrationRows.length > 0) {
    const loaded = await findWithDecryption(
      em,
      WarrantyClaimRegistration,
      { ...scopeFilter, id: { $in: registrationRows.map((row) => String(row.id)) }, deletedAt: null },
      {},
      decryptScope,
    )
    const byId = new Map(loaded.map((row) => [row.id, row as unknown as Record<string, unknown>]))
    for (const expectedRow of registrationRows) {
      checkedRows += 1
      compareFields(
        `warranty_claim_registrations(${String(expectedRow.id)})`,
        expectedRow,
        byId.get(String(expectedRow.id)),
        {
          serial_number: 'serialNumber',
          coverage_type: 'coverageType',
          source: 'source',
          notes: 'notes',
        },
        new Set(),
        failures,
      )
    }
    await assertCiphertextAtRest(db, em, service, ctx, schema, 'warranty_claim_registrations', registrationRows, failures)
  }

  if (vendorPolicyRows.length > 0) {
    const loaded = await findWithDecryption(
      em,
      WarrantyVendorPolicy,
      { ...scopeFilter, id: { $in: vendorPolicyRows.map((row) => String(row.id)) }, deletedAt: null },
      {},
      decryptScope,
    )
    const byId = new Map(loaded.map((row) => [row.id, row as unknown as Record<string, unknown>]))
    const numericCols = new Set(['recovery_rate_pct'])
    for (const expectedRow of vendorPolicyRows) {
      checkedRows += 1
      compareFields(
        `warranty_claim_vendor_policies(${String(expectedRow.id)})`,
        expectedRow,
        byId.get(String(expectedRow.id)),
        {
          vendor_name: 'vendorName',
          recovery_rate_pct: 'recoveryRatePct',
          contact_email: 'contactEmail',
          claimable_reason_codes: 'claimableReasonCodes',
        },
        numericCols,
        failures,
      )
    }
    await assertCiphertextAtRest(db, em, service, ctx, schema, 'warranty_claim_vendor_policies', vendorPolicyRows, failures)
  }

  if (guideRows.length > 0) {
    const loaded = await findWithDecryption(
      em,
      WarrantyTroubleshootingGuide,
      { ...scopeFilter, id: { $in: guideRows.map((row) => String(row.id)) }, deletedAt: null },
      {},
      decryptScope,
    )
    const byId = new Map(loaded.map((row) => [row.id, row as unknown as Record<string, unknown>]))
    for (const expectedRow of guideRows) {
      checkedRows += 1
      compareFields(
        `warranty_claim_troubleshooting_guides(${String(expectedRow.id)})`,
        expectedRow,
        byId.get(String(expectedRow.id)),
        {
          title: 'title',
          steps: 'steps',
        },
        new Set(),
        failures,
      )
    }
  }

  return {
    ok: failures.length === 0,
    failures,
    checked: {
      counts: comparisons.length,
      rows: checkedRows,
    },
  }
}
