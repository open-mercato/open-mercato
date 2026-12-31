import type { EntityManager } from '@mikro-orm/postgresql'
import { sql } from 'kysely'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  parseDecryptedFieldValue,
  type TenantDataEncryptionService,
} from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import { createMoney, moneyEquals } from '@open-mercato/shared/lib/money'
import {
  canonicalJson,
  countByColumnValues,
  countScopedRows,
  selectRowsByIds,
  type PerfSeedDb,
  type SeedScope,
  type SqlRow,
  type TableSchemaInfo,
} from '@open-mercato/shared/lib/perfSeed'
import {
  FiscalPeriod,
  JournalEntry,
  JournalEntryLine,
  LedgerAccount,
  LedgerIdempotencyReceipt,
} from '@open-mercato/ledger/modules/ledger/data/entities'
import {
  buildIdempotencyReceiptBatch,
  buildJournalEntryForIndex,
  toMoneyCurrency,
} from './generator'
import type { SetupCounts } from './setup'
import {
  ENCRYPTION_ENTITY_BY_TABLE,
  MANIFEST_COUNT_KEYS,
  TABLE_BY_MANIFEST_KEY,
  type LedgerGeneratorContext,
  type LedgerManifestCounts,
  type ManifestCountKey,
} from './types'

export type VerifyResult = {
  ok: boolean
  failures: string[]
  checked: { counts: number; rows: number; balanceChecked: boolean }
}

export const VERIFY_SAMPLE_SIZE = 50

export function sampleIndices(
  totalCount: number,
  size: number = VERIFY_SAMPLE_SIZE,
  cycle: number = 10,
): number[] {
  if (totalCount <= 0 || size <= 0) return []
  const total = Math.min(size, totalCount)
  if (total === totalCount) {
    return Array.from({ length: totalCount }, (_, index) => index)
  }
  const mod = Math.max(1, Math.trunc(cycle))
  const indices = new Set<number>()
  for (let position = 0; position < total; position += 1) {
    const bucketStart = Math.floor((position * totalCount) / total)
    const bucketEnd = Math.max(bucketStart + 1, Math.floor(((position + 1) * totalCount) / total))
    const desiredResidue = position % mod
    const delta = (desiredResidue - (bucketStart % mod) + mod) % mod
    const candidate = bucketStart + delta < bucketEnd ? bucketStart + delta : bucketStart
    indices.add(candidate)
  }
  return Array.from(indices).sort((left, right) => left - right)
}

const SETUP_KEYS = new Set<ManifestCountKey>([
  'fiscalPeriods',
  'accountGroups',
  'accountTypes',
  'accounts',
  'journalEntrySequences',
  'scopeStates',
])

export type CountComparison = {
  key: ManifestCountKey
  expected: number
  actual: number
}

export function compareLedgerCounts(
  expected: LedgerManifestCounts,
  baseline: LedgerManifestCounts,
  current: LedgerManifestCounts,
  setupCounts: SetupCounts,
): CountComparison[] {
  return MANIFEST_COUNT_KEYS.map((key) => ({
    key,
    expected: expected[key],
    actual: SETUP_KEYS.has(key) ? setupCounts[key as keyof SetupCounts] : current[key] - baseline[key],
  }))
}

export async function captureLedgerTableCounts(
  db: PerfSeedDb,
  scope: SeedScope,
  schema: TableSchemaInfo,
): Promise<LedgerManifestCounts> {
  const counts = {} as LedgerManifestCounts
  for (const key of MANIFEST_COUNT_KEYS) {
    const table = TABLE_BY_MANIFEST_KEY[key]
    if (!schema.columns.has(table)) {
      counts[key] = 0
      continue
    }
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
    typeof actual === 'string' && normalizedExpected.startsWith('{') ? parseDecryptedFieldValue(actual) : actual,
  )
  return normalizedExpected === normalizedActual
}

function sameDecimal4(expected: unknown, actual: unknown): boolean {
  if (expected === null || expected === undefined) return actual === null || actual === undefined
  const currency = toMoneyCurrency({ code: 'CHK', decimalPlaces: 4 })
  return moneyEquals(createMoney(String(expected), currency), createMoney(String(actual), currency))
}

async function assertCiphertextAtRest(
  db: PerfSeedDb,
  em: EntityManager,
  service: TenantDataEncryptionService | null,
  ctx: LedgerGeneratorContext,
  schema: TableSchemaInfo,
  expectedLines: SqlRow[],
  failures: string[],
): Promise<void> {
  const linesWithSnapshot = expectedLines.filter(
    (line) => typeof line.contractor_snapshot === 'string' && line.contractor_snapshot.length > 0,
  )
  if (!isTenantDataEncryptionEnabled() || !linesWithSnapshot.length) return
  if (!service) {
    failures.push('journal_entry_lines: tenant data encryption is enabled but TenantDataEncryptionService is unavailable')
    return
  }
  const entityId = ENCRYPTION_ENTITY_BY_TABLE.journal_entry_lines
  if (!entityId) return
  const fields = await service.getEncryptedFieldNames(entityId, ctx.scope.tenantId, ctx.scope.organizationId, {
    ignoreRuntimeHealth: true,
    em,
  })
  if (!fields.length) return

  const rawRows = await selectRowsByIds(
    db,
    'journal_entry_lines',
    ctx.scope,
    linesWithSnapshot.map((row) => String(row.id)),
    { schema },
  )
  const rawById = new Map(rawRows.map((row) => [String(row.id), row]))
  for (const expected of linesWithSnapshot) {
    const raw = rawById.get(String(expected.id))
    if (!raw) continue
    for (const field of fields) {
      const column = field.replace(/([A-Z])/g, '_$1').toLowerCase()
      const plaintext = expected[column]
      if (plaintext === null || plaintext === undefined || plaintext === '') continue
      const stored = raw[column]
      if (stored === null || stored === undefined) {
        failures.push(`journal_entry_lines.${column}: missing stored value for ${String(expected.id)} while encryption is enabled`)
        continue
      }
      let storedText = typeof stored === 'string' ? stored : JSON.stringify(stored)
      if (storedText.startsWith('"') && storedText.endsWith('"')) {
        try {
          const parsed = JSON.parse(storedText)
          if (typeof parsed === 'string') storedText = parsed
        } catch {
          // keep original storedText
        }
      }
      const normalizedPlaintext = normalizeComparable(plaintext)
      if (storedText === plaintext || normalizeComparable(stored) === normalizedPlaintext) {
        failures.push(`journal_entry_lines.${column}: stored plaintext for ${String(expected.id)} while encryption is enabled`)
        continue
      }
      if (!isEncryptedPayloadShape(storedText)) {
        failures.push(`journal_entry_lines.${column}: stored value for ${String(expected.id)} does not look encrypted`)
      }
    }
  }
}

async function verifyDatabaseDoubleEntryParity(
  db: PerfSeedDb,
  ctx: LedgerGeneratorContext,
  failures: string[],
): Promise<void> {
  const baseCurrency = toMoneyCurrency(ctx.refs.baseCurrency)
  const totalsResult = await sql<{ total_debit: string; total_credit: string }>`
    select coalesce(sum(debit), 0)::text as total_debit,
           coalesce(sum(credit), 0)::text as total_credit
    from journal_entry_lines
    where tenant_id = ${ctx.scope.tenantId}
      and organization_id = ${ctx.scope.organizationId}
  `.execute(db)
  const row = totalsResult.rows[0]
  if (!row) {
    failures.push('journal_entry_lines: unable to aggregate scope debit/credit totals')
    return
  }
  const totalDebit = createMoney(row.total_debit, baseCurrency)
  const totalCredit = createMoney(row.total_credit, baseCurrency)
  if (!moneyEquals(totalDebit, totalCredit)) {
    failures.push(
      `journal_entry_lines: scope trial balance unbalanced (debit=${row.total_debit} credit=${row.total_credit})`,
    )
  }

  const unbalancedResult = await sql<{ unbalanced_count: string | number }>`
    select count(*) as unbalanced_count
    from (
      select journal_entry_id
      from journal_entry_lines
      where tenant_id = ${ctx.scope.tenantId}
        and organization_id = ${ctx.scope.organizationId}
      group by journal_entry_id
      having coalesce(sum(debit), 0) <> coalesce(sum(credit), 0)
    ) as unbalanced
  `.execute(db)
  const unbalancedCount = Number(unbalancedResult.rows[0]?.unbalanced_count ?? 0)
  if (unbalancedCount > 0) {
    failures.push(`journal_entry_lines: found ${unbalancedCount} unbalanced journal entries in scope`)
  }
}

export async function verifyLedgerSeed(input: {
  ctx: LedgerGeneratorContext
  db: PerfSeedDb
  em: EntityManager
  service: TenantDataEncryptionService | null
  schema: TableSchemaInfo
  expected: LedgerManifestCounts
  baseline: LedgerManifestCounts
}): Promise<VerifyResult> {
  const { ctx, db, em, service, schema, expected, baseline } = input
  const failures: string[] = []

  const current = await captureLedgerTableCounts(db, ctx.scope, schema)
  const setupCounts: SetupCounts = {
    fiscalPeriods: await countByColumnValues(
      db,
      'fiscal_periods',
      'id',
      ctx.scope,
      ctx.refs.periods.map((period) => period.id),
      { schema },
    ),
    accountGroups: await countByColumnValues(
      db,
      'ledger_account_groups',
      'id',
      ctx.scope,
      ctx.refs.groups.map((group) => group.id),
      { schema },
    ),
    accountTypes: await countByColumnValues(
      db,
      'ledger_account_types',
      'id',
      ctx.scope,
      ctx.refs.accountTypes.map((type) => type.id),
      { schema },
    ),
    accounts: await countByColumnValues(
      db,
      'ledger_accounts',
      'id',
      ctx.scope,
      ctx.refs.accounts.map((account) => account.id),
      { schema },
    ),
    journalEntrySequences: await countScopedRows(db, 'journal_entry_sequences', ctx.scope, { schema }),
    scopeStates: await countScopedRows(db, 'ledger_scope_states', ctx.scope, { schema }),
  }

  const comparisons = compareLedgerCounts(expected, baseline, current, setupCounts)
  for (const item of comparisons) {
    if (item.actual !== item.expected) {
      failures.push(`count mismatch for ${item.key}: expected ${item.expected}, actual ${item.actual}`)
    }
  }

  const entryIndices = sampleIndices(ctx.journalEntryCount, VERIFY_SAMPLE_SIZE, 10)
  const expectedEntries: SqlRow[] = []
  const expectedLines: SqlRow[] = []
  for (const index of entryIndices) {
    const built = buildJournalEntryForIndex(ctx, index)
    expectedEntries.push(built.entry)
    expectedLines.push(...built.lines)
  }

  const receiptIndices = sampleIndices(ctx.idempotencyReceiptCount, 20, 4)
  const expectedReceipts: SqlRow[] = receiptIndices.flatMap(
    (index) => buildIdempotencyReceiptBatch(ctx, index, index + 1).rows,
  )

  const actualEntries = expectedEntries.length
    ? await findWithDecryption(
        em,
        JournalEntry,
        {
          id: { $in: expectedEntries.map((row) => String(row.id)) },
          tenantId: ctx.scope.tenantId,
          organizationId: ctx.scope.organizationId,
        },
        undefined,
        ctx.scope,
      )
    : []
  const entryById = new Map(actualEntries.map((row) => [row.id, row]))
  for (const row of expectedEntries) {
    const actual = entryById.get(String(row.id))
    if (!actual) {
      failures.push(`journal_entries ${String(row.id)}: row missing`)
      continue
    }
    if (Number(actual.sequenceNumber) !== Number(row.sequence_number)) {
      failures.push(`journal_entries ${String(row.id)}: sequence_number mismatch`)
    }
    if (actual.type !== row.type) {
      failures.push(`journal_entries ${String(row.id)}: type mismatch`)
    }
    if (actual.documentNumber !== row.document_number) {
      failures.push(`journal_entries ${String(row.id)}: document_number mismatch`)
    }
    if (actual.description !== row.description) {
      failures.push(`journal_entries ${String(row.id)}: description mismatch`)
    }
  }

  const actualLines = expectedLines.length
    ? await findWithDecryption(
        em,
        JournalEntryLine,
        {
          id: { $in: expectedLines.map((row) => String(row.id)) },
          tenantId: ctx.scope.tenantId,
          organizationId: ctx.scope.organizationId,
        },
        undefined,
        ctx.scope,
      )
    : []
  const lineById = new Map(actualLines.map((row) => [row.id, row]))
  for (const row of expectedLines) {
    const actual = lineById.get(String(row.id))
    if (!actual) {
      failures.push(`journal_entry_lines ${String(row.id)}: row missing`)
      continue
    }
    if (!sameDecimal4(row.debit, actual.debit) || !sameDecimal4(row.credit, actual.credit)) {
      failures.push(`journal_entry_lines ${String(row.id)}: debit/credit mismatch`)
    }
    if (!sameValue(row.contractor_snapshot, actual.contractorSnapshot)) {
      failures.push(`journal_entry_lines ${String(row.id)}: contractor_snapshot decrypted value does not match generated plaintext`)
    }
  }

  const sampledPeriods = ctx.refs.periods.slice(0, 6)
  const actualPeriods = sampledPeriods.length
    ? await findWithDecryption(
        em,
        FiscalPeriod,
        {
          id: { $in: sampledPeriods.map((period) => period.id) },
          tenantId: ctx.scope.tenantId,
          organizationId: ctx.scope.organizationId,
          deletedAt: null,
        },
        undefined,
        ctx.scope,
      )
    : []
  if (actualPeriods.length !== sampledPeriods.length) {
    failures.push(`fiscal_periods: expected ${sampledPeriods.length} sampled periods, found ${actualPeriods.length}`)
  }

  const sampledAccounts = ctx.refs.accounts.slice(0, 10)
  const actualAccounts = sampledAccounts.length
    ? await findWithDecryption(
        em,
        LedgerAccount,
        {
          id: { $in: sampledAccounts.map((account) => account.id) },
          tenantId: ctx.scope.tenantId,
          organizationId: ctx.scope.organizationId,
          deletedAt: null,
        },
        undefined,
        ctx.scope,
      )
    : []
  if (actualAccounts.length !== sampledAccounts.length) {
    failures.push(`ledger_accounts: expected ${sampledAccounts.length} sampled accounts, found ${actualAccounts.length}`)
  }

  const actualReceipts = expectedReceipts.length
    ? await findWithDecryption(
        em,
        LedgerIdempotencyReceipt,
        {
          id: { $in: expectedReceipts.map((receipt) => String(receipt.id)) },
          tenantId: ctx.scope.tenantId,
          organizationId: ctx.scope.organizationId,
        },
        undefined,
        ctx.scope,
      )
    : []
  if (actualReceipts.length !== expectedReceipts.length) {
    failures.push(`ledger_idempotency_receipts: expected ${expectedReceipts.length} sampled receipts, found ${actualReceipts.length}`)
  }

  await assertCiphertextAtRest(db, em, service, ctx, schema, expectedLines, failures)
  await verifyDatabaseDoubleEntryParity(db, ctx, failures)

  return {
    ok: failures.length === 0,
    failures,
    checked: {
      counts: comparisons.length,
      rows:
        expectedEntries.length
        + expectedLines.length
        + sampledPeriods.length
        + sampledAccounts.length
        + expectedReceipts.length,
      balanceChecked: true,
    },
  }
}
