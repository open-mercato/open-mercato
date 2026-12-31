/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import { encryptWithAesGcm, generateDek } from '@open-mercato/shared/lib/encryption/aes'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import {
  createRowEncryptor,
  parseAnchorDate,
  type PerfSeedDb,
  type TableSchemaInfo,
} from '@open-mercato/shared/lib/perfSeed'
import {
  FiscalPeriod,
  JournalEntry,
  JournalEntryLine,
  LedgerAccount,
  LedgerIdempotencyReceipt,
} from '@open-mercato/ledger/modules/ledger/data/entities'
import { buildLedgerCatalog, buildLedgerManifest } from '../catalog'
import {
  buildIdempotencyReceiptBatch,
  buildJournalEntryBatch,
  deriveScopeTag,
  ledgerNamespace,
} from '../generator'
import {
  LEDGER_PERF_PROFILES,
  resolveCostCenterCount,
  resolveExtraAccountCount,
  resolveIdempotencyReceiptCount,
  resolveJournalEntryCount,
} from '../profile'
import { buildPlaceholderRefs } from '../setup'
import {
  ALL_LEDGER_SEED_TABLES,
  emptyManifestCounts,
  LEDGER_JSON_COLUMNS,
  type LedgerGeneratorContext,
  type LedgerManifestCounts,
} from '../types'
import { compareLedgerCounts, sampleIndices, verifyLedgerSeed } from '../verify'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const ANCHOR_ISO = '2026-11-26'

function makeContext(scale = 0.05): LedgerGeneratorContext {
  const profile = LEDGER_PERF_PROFILES['perf-v1']
  const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }
  const anchor = parseAnchorDate(ANCHOR_ISO)
  const namespace = ledgerNamespace({ profile, seed: 42, scope })
  const refs = buildPlaceholderRefs({
    namespace,
    profile,
    anchor,
    owners: [],
    extraAccountCount: resolveExtraAccountCount(profile, 'XS', scale),
    costCenterCount: resolveCostCenterCount(profile, 'XS', scale),
  })
  return {
    profile,
    tier: 'XS',
    seed: 42,
    anchor,
    anchorIso: ANCHOR_ISO,
    scale,
    scope,
    namespace,
    scopeTag: deriveScopeTag(namespace),
    journalEntryCount: resolveJournalEntryCount(profile, 'XS', scale),
    idempotencyReceiptCount: resolveIdempotencyReceiptCount(profile, 'XS', scale),
    refs,
  }
}

function makeFullSchema(): TableSchemaInfo {
  const columns = new Map<string, Set<string>>()
  for (const table of ALL_LEDGER_SEED_TABLES) {
    columns.set(table, new Set(['id', 'tenant_id', 'organization_id']))
  }
  columns.set(
    'journal_entry_lines',
    new Set([
      'id',
      'organization_id',
      'tenant_id',
      'journal_entry_id',
      'account_id',
      'debit',
      'credit',
      'currency_id',
      'exchange_rate',
      'amount_currency',
      'contractor_snapshot',
    ]),
  )
  const jsonbColumns = new Map<string, Set<string>>([
    ['journal_entry_lines', new Set(['contractor_snapshot'])],
    ['ledger_idempotency_receipts', new Set(['response_body'])],
  ])
  const softDeleteTables = new Set(['fiscal_periods', 'ledger_account_types', 'ledger_accounts'])
  return { columns, jsonbColumns, softDeleteTables }
}

describe('ledger perfSeed encryption, catalog, manifest, and verification', () => {
  const originalToggle = process.env.TENANT_DATA_ENCRYPTION

  afterEach(() => {
    if (originalToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = originalToggle
  })

  it('seals journal_entry_lines.contractor_snapshot as JSON-encoded ciphertext and fails closed when KMS fails', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const ctx = makeContext(0.05)
    const batch = buildJournalEntryBatch(ctx, 0, ctx.journalEntryCount)
    const snapshotLines = batch.rows.journal_entry_lines.filter(
      (row) => typeof row.contractor_snapshot === 'string',
    )
    expect(snapshotLines.length).toBeGreaterThan(0)
    const schema = makeFullSchema()

    const mockService: Partial<TenantDataEncryptionService> = {
      getEncryptedFieldNames: jest.fn(async () => ['contractor_snapshot']),
      encryptEntityPayload: jest.fn(async (_entityId, payload) => ({
        ...payload,
        contractor_snapshot: 'enc:v1:ivbase64:tagbase64:ciphertextbase64',
      })),
    }

    const encryptor = createRowEncryptor({
      service: mockService as TenantDataEncryptionService,
      scope: ctx.scope,
      schema,
      fallbackJsonbColumns: LEDGER_JSON_COLUMNS,
    })

    const sealed = await encryptor.encryptRows(
      'ledger:journal_entry_line',
      'journal_entry_lines',
      snapshotLines,
    )
    for (const row of sealed) {
      const value = String(row.contractor_snapshot)
      // JSON-encoded ciphertext string so Postgres json/jsonb accepts it cleanly
      expect(value).toBe(JSON.stringify('enc:v1:ivbase64:tagbase64:ciphertextbase64'))
      expect(JSON.parse(value)).toBe('enc:v1:ivbase64:tagbase64:ciphertextbase64')
    }

    // Fail-closed when service is missing
    const missingServiceEncryptor = createRowEncryptor({
      service: null,
      scope: ctx.scope,
      schema,
      fallbackJsonbColumns: LEDGER_JSON_COLUMNS,
    })
    await expect(
      missingServiceEncryptor.encryptRows('ledger:journal_entry_line', 'journal_entry_lines', snapshotLines),
    ).rejects.toThrow(/TenantDataEncryptionService is unavailable/i)

    // Fail-closed when KMS returns unsealed plaintext
    const unsealedService: Partial<TenantDataEncryptionService> = {
      getEncryptedFieldNames: jest.fn(async () => ['contractor_snapshot']),
      encryptEntityPayload: jest.fn(async (_entityId, payload) => ({ ...payload })),
    }
    const unsealedEncryptor = createRowEncryptor({
      service: unsealedService as TenantDataEncryptionService,
      scope: ctx.scope,
      schema,
      fallbackJsonbColumns: LEDGER_JSON_COLUMNS,
    })
    await expect(
      unsealedEncryptor.encryptRows('ledger:journal_entry_line', 'journal_entry_lines', snapshotLines),
    ).rejects.toThrow(/did not seal journal_entry_lines\.contractor_snapshot/i)

    // Fail-closed when KMS throws (never swallows KMS errors)
    const failingKmsService: Partial<TenantDataEncryptionService> = {
      getEncryptedFieldNames: jest.fn(async () => ['contractor_snapshot']),
      encryptEntityPayload: jest.fn(async () => {
        throw new Error('KMS_UNAVAILABLE')
      }),
    }
    const failingEncryptor = createRowEncryptor({
      service: failingKmsService as TenantDataEncryptionService,
      scope: ctx.scope,
      schema,
      fallbackJsonbColumns: LEDGER_JSON_COLUMNS,
    })
    await expect(
      failingEncryptor.encryptRows('ledger:journal_entry_line', 'journal_entry_lines', snapshotLines),
    ).rejects.toThrow('KMS_UNAVAILABLE')
  })

  it('builds deterministic manifest.json and catalog.json with all searchTerm buckets', () => {
    const ctx = makeContext(0.1)
    const counts: LedgerManifestCounts = {
      ...emptyManifestCounts(),
      fiscalPeriods: ctx.refs.periods.length,
      accountGroups: ctx.refs.groups.length,
      accountTypes: ctx.refs.accountTypes.length,
      accounts: ctx.refs.accounts.length,
      journalEntries: ctx.journalEntryCount,
      journalEntryLines: 64,
      journalEntrySequences: 1,
      scopeStates: 1,
      idempotencyReceipts: ctx.idempotencyReceiptCount,
      lineDimensions: 8,
      invoiceGlPostings: 6,
      invoiceLineRevenueAccounts: 8,
    }
    const startedAt = '2026-11-26T10:00:00.000Z'
    const finishedAt = new Date('2026-11-26T10:00:05.000Z')

    const manifest1 = buildLedgerManifest(ctx, counts, { startedAt, finishedAt })
    const manifest2 = buildLedgerManifest(ctx, counts, { startedAt, finishedAt })
    expect(manifest1).toEqual(manifest2)
    expect(manifest1).toMatchObject({
      version: 1,
      suite: 'ledger',
      profile: 'perf-v1',
      tier: 'XS',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      durationMs: 5000,
      counts,
    })
    expect(manifest1.checksum).toMatch(/^[0-9a-f]{64}$/)

    const catalog1 = buildLedgerCatalog(ctx)
    const catalog2 = buildLedgerCatalog(ctx)
    expect(catalog1).toEqual(catalog2)
    expect(catalog1.fiscalPeriods.locked.length).toBe(12)
    expect(catalog1.fiscalPeriods.open.length).toBe(12)
    expect(catalog1.fiscalPeriods.reportable.length).toBeGreaterThan(0)
    expect(catalog1.journalEntries.hot.length).toBeGreaterThan(0)
    expect(catalog1.journalEntries.recent.length).toBeGreaterThan(0)
    expect(catalog1.journalEntries.byType.OPENING.length).toBeGreaterThan(0)
    expect(catalog1.journalEntries.byType.NORMAL.length).toBeGreaterThan(0)
    expect(catalog1.journalEntries.byType.CLOSING.length).toBeGreaterThan(0)
    expect(catalog1.journalEntries.byType.REVERSAL.length).toBeGreaterThan(0)
    expect(catalog1.searchTerms.unique.length).toBe(ctx.journalEntryCount)
    expect(catalog1.searchTerms.prefix.length).toBeGreaterThan(0)
    expect(catalog1.searchTerms.common.length).toBeGreaterThan(0)
    expect(catalog1.searchTerms.noMatch.length).toBeGreaterThan(0)
  })

  it('verifyLedgerSeed passes for balanced decrypted rows and fails on unbalanced DB or plaintext ciphertext leak', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const ctx = makeContext(0.05)
    const schema = makeFullSchema()
    const entryBatch = buildJournalEntryBatch(ctx, 0, ctx.journalEntryCount)
    const receiptBatch = buildIdempotencyReceiptBatch(ctx, 0, ctx.idempotencyReceiptCount)

    const expected: LedgerManifestCounts = {
      fiscalPeriods: ctx.refs.periods.length,
      accountGroups: ctx.refs.groups.length,
      accountTypes: ctx.refs.accountTypes.length,
      accounts: ctx.refs.accounts.length,
      journalEntries: entryBatch.rows.journal_entries.length,
      journalEntryLines: entryBatch.rows.journal_entry_lines.length,
      journalEntrySequences: 1,
      scopeStates: 1,
      idempotencyReceipts: receiptBatch.rows.length,
      lineDimensions: entryBatch.rows.journal_entry_line_dimensions.length,
      invoiceGlPostings: entryBatch.rows.sales_invoice_gl_postings.length,
      invoiceLineRevenueAccounts: entryBatch.rows.sales_invoice_line_revenue_accounts.length,
    }
    const baseline = emptyManifestCounts()
    const comparisons = compareLedgerCounts(expected, baseline, expected, {
      fiscalPeriods: expected.fiscalPeriods,
      accountGroups: expected.accountGroups,
      accountTypes: expected.accountTypes,
      accounts: expected.accounts,
      journalEntrySequences: 1,
      scopeStates: 1,
    })
    expect(comparisons.every((c) => c.actual === c.expected)).toBe(true)

    const countByTable: Record<string, number> = {
      fiscal_periods: expected.fiscalPeriods,
      ledger_account_groups: expected.accountGroups,
      ledger_account_types: expected.accountTypes,
      ledger_accounts: expected.accounts,
      journal_entries: expected.journalEntries,
      journal_entry_lines: expected.journalEntryLines,
      journal_entry_sequences: 1,
      ledger_scope_states: 1,
      ledger_idempotency_receipts: expected.idempotencyReceipts,
      journal_entry_line_dimensions: expected.lineDimensions,
      sales_invoice_gl_postings: expected.invoiceGlPostings,
      sales_invoice_line_revenue_accounts: expected.invoiceLineRevenueAccounts,
    }

    const buildMockDb = (opts: { unbalanced?: boolean; leakPlaintext?: boolean }) =>
      ({
        getExecutor: () => ({
          transformQuery: (node: unknown) => node,
          compileQuery: (node: unknown) => ({ sql: '', parameters: [], query: node }),
          executeQuery: async (compiled: { query?: unknown }) => {
            const text = JSON.stringify(compiled.query ?? '')
            if (text.includes('total_debit')) {
              return {
                rows: [
                  {
                    total_debit: '1000.0000',
                    total_credit: opts.unbalanced ? '999.0000' : '1000.0000',
                  },
                ],
              }
            }
            if (text.includes('unbalanced_count')) {
              return { rows: [{ unbalanced_count: opts.unbalanced ? 1 : 0 }] }
            }
            if (text.includes('select *')) {
              const testDek = generateDek()
              return {
                rows: entryBatch.rows.journal_entry_lines.map((row) => ({
                  ...row,
                  contractor_snapshot:
                    row.contractor_snapshot == null
                      ? null
                      : opts.leakPlaintext
                        ? row.contractor_snapshot
                        : encryptWithAesGcm(String(row.contractor_snapshot), testDek).value,
                })),
              }
            }
            for (const [table, total] of Object.entries(countByTable)) {
              if (text.includes(`"${table}"`)) {
                return { rows: [{ total }] }
              }
            }
            return { rows: [{ total: 0 }] }
          },
          provideConnection: async <T,>(fn: (conn: unknown) => Promise<T>) => fn({}),
        }),
      }) as unknown as PerfSeedDb

    const mockEm = {
      find: jest.fn(async (entity: unknown) => {
        if (entity === JournalEntry) {
          return entryBatch.rows.journal_entries.map((row) => ({
            id: row.id,
            sequenceNumber: row.sequence_number,
            type: row.type,
            documentNumber: row.document_number,
            description: row.description,
          }))
        }
        if (entity === JournalEntryLine) {
          return entryBatch.rows.journal_entry_lines.map((row) => ({
            id: row.id,
            debit: row.debit,
            credit: row.credit,
            contractorSnapshot: row.contractor_snapshot ? JSON.parse(String(row.contractor_snapshot)) : null,
          }))
        }
        if (entity === FiscalPeriod) {
          return ctx.refs.periods.slice(0, 6).map((p) => ({ id: p.id }))
        }
        if (entity === LedgerAccount) {
          return ctx.refs.accounts.slice(0, 10).map((a) => ({ id: a.id }))
        }
        if (entity === LedgerIdempotencyReceipt) {
          return sampleIndices(ctx.idempotencyReceiptCount, 20).map((i) => ({
            id: receiptBatch.rows[i].id,
          }))
        }
        return []
      }),
    } as unknown as EntityManager

    const mockEncryptionService: Partial<TenantDataEncryptionService> = {
      getEncryptedFieldNames: jest.fn(async () => ['contractor_snapshot']),
      decryptEntityPayload: jest.fn(async (_entityId, payload) => payload),
    }

    const okResult = await verifyLedgerSeed({
      ctx,
      db: buildMockDb({}),
      em: mockEm,
      service: mockEncryptionService as TenantDataEncryptionService,
      schema,
      expected,
      baseline,
    })
    expect(okResult.ok).toBe(true)
    expect(okResult.failures).toEqual([])
    expect(okResult.checked.balanceChecked).toBe(true)

    const badResult = await verifyLedgerSeed({
      ctx,
      db: buildMockDb({ unbalanced: true, leakPlaintext: true }),
      em: mockEm,
      service: mockEncryptionService as TenantDataEncryptionService,
      schema,
      expected,
      baseline,
    })
    expect(badResult.ok).toBe(false)
    expect(badResult.failures.some((f) => f.includes('scope trial balance unbalanced'))).toBe(true)
    expect(badResult.failures.some((f) => f.includes('unbalanced journal entries'))).toBe(true)
    expect(badResult.failures.some((f) => f.includes('stored plaintext'))).toBe(true)
  })

  it('sampleIndices stratifies across scenario and receipt cycles on Tiers S/M/L without modulo aliasing', () => {
    for (const totalEntries of [2_500, 25_000, 150_000]) {
      const sampled = sampleIndices(totalEntries, 50, 10)
      expect(sampled).toHaveLength(50)
      const residues = new Set(sampled.map((idx) => idx % 10))
      expect(residues).toEqual(new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]))
    }

    for (const totalReceipts of [200, 1_000, 4_000]) {
      const sampled = sampleIndices(totalReceipts, 20, 4)
      expect(sampled).toHaveLength(20)
      const residues = new Set(sampled.map((idx) => idx % 4))
      expect(residues).toEqual(new Set([0, 1, 2, 3]))
    }
  })
})
