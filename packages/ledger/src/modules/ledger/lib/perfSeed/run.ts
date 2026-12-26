import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  advanceSeedState,
  checkFreshCollisionGuard,
  checkInputsChecksumGuard,
  checkNonEmptyGuard,
  computeInputsChecksum,
  countByColumnValues,
  createInitialSeedState,
  createRowEncryptor,
  createSeedStateSchema,
  decideResume,
  insertRows,
  inspectTableSchemas,
  linkedPoolsFingerprint,
  markInsertFinished,
  parseAnchorDate,
  pendingBatchRanges,
  readOwnersFile,
  readSeedState,
  resolvePerfEncryptionService,
  resolveResumeAnchor,
  SEED_PERF_EXIT,
  seedIdentityBaseSchema,
  withPerfSeedLock,
  writeCatalog,
  writeManifest,
  writeSeedState,
  type PerfSeedDatabase,
  type PerfSeedDb,
  type RowEncryptor,
  type SeedScope,
  type TableSchemaInfo,
} from '@open-mercato/shared/lib/perfSeed'
import { buildLedgerCatalog, buildLedgerManifest } from './catalog'
import {
  buildIdempotencyReceiptBatch,
  buildJournalEntryBatch,
  deriveScopeTag,
  idempotencyReceiptIdForIndex,
  journalEntryIdForIndex,
  ledgerNamespace,
} from './generator'
import { loadLedgerLinkedRefs, LinkedSalesUsageError } from './links'
import {
  LEDGER_SEED_PERF_USAGE,
  parseLedgerSeedPerfOptions,
  type LedgerSeedPerfOptions,
} from './options'
import {
  LEDGER_PERF_PROFILES,
  resolveCostCenterCount,
  resolveExtraAccountCount,
  resolveIdempotencyReceiptCount,
  resolveJournalEntryCount,
} from './profile'
import {
  buildPlaceholderRefs,
  buildPlannedAccountIds,
  buildPlannedAccountTypeIds,
  buildPlannedFiscalPeriods,
  ensureLedgerPerfSetup,
  readNextSequenceStart,
  validateLedgerPerfSeedScope,
} from './setup'
import {
  ALL_LEDGER_SEED_TABLES,
  emptyManifestCounts,
  ENCRYPTION_ENTITY_BY_TABLE,
  JOURNAL_ENTRY_BATCH_TABLES,
  LEDGER_JSON_COLUMNS,
  LEDGER_SUITE,
  type GeneratedJournalBatch,
  type GeneratedReceiptBatch,
  type LedgerGeneratorContext,
  type LedgerManifestCounts,
  type LedgerPerfProfile,
  type LedgerSeedIdentity,
  type LedgerSeedState,
} from './types'
import { captureLedgerTableCounts, verifyLedgerSeed } from './verify'

const COLLISION_CHUNK_SIZE = 500

class InputsChecksumMismatchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InputsChecksumMismatchError'
  }
}

async function countByColumnValuesChunked(
  db: PerfSeedDb,
  table: string,
  column: string,
  scope: SeedScope,
  values: readonly string[],
  schema: TableSchemaInfo,
): Promise<number> {
  if (!values.length || !schema.columns.has(table)) return 0
  let total = 0
  for (let offset = 0; offset < values.length; offset += COLLISION_CHUNK_SIZE) {
    const chunk = values.slice(offset, offset + COLLISION_CHUNK_SIZE)
    const count = await countByColumnValues(db, table, column, scope, chunk, {
      schema,
      includeDeleted: true,
    })
    total += count
    if (total > 0) return total
  }
  return total
}

export { SEED_PERF_EXIT }

export type LedgerPerfSeedDeps = {
  createContainer: () => Promise<AppContainer>
  writeLine: (line: string) => void
  writeError: (line: string) => void
  now?: () => Date
  cwd?: string
}

const ledgerCountsSchema = z.object({
  fiscalPeriods: z.number().int().nonnegative(),
  accountGroups: z.number().int().nonnegative(),
  accountTypes: z.number().int().nonnegative(),
  accounts: z.number().int().nonnegative(),
  journalEntries: z.number().int().nonnegative(),
  journalEntryLines: z.number().int().nonnegative(),
  journalEntrySequences: z.number().int().nonnegative(),
  scopeStates: z.number().int().nonnegative(),
  idempotencyReceipts: z.number().int().nonnegative(),
  lineDimensions: z.number().int().nonnegative(),
  invoiceGlPostings: z.number().int().nonnegative(),
  invoiceLineRevenueAccounts: z.number().int().nonnegative(),
})

const ledgerIdentitySchema = seedIdentityBaseSchema.extend({
  journalEntryCount: z.number().int().positive(),
  idempotencyReceiptCount: z.number().int().positive(),
  startingSequenceNumber: z.number().int().positive(),
  linkExisting: z.boolean(),
  salesCatalogPath: z.string().nullable(),
})

const ledgerProgressSchema = z.object({
  nextEntryIndex: z.number().int().nonnegative(),
  nextReceiptIndex: z.number().int().nonnegative(),
})

export const ledgerSeedStateSchema = createSeedStateSchema({
  identity: ledgerIdentitySchema,
  progress: ledgerProgressSchema,
  counts: ledgerCountsSchema,
})

export function journalBatchCounts(batch: GeneratedJournalBatch): Partial<LedgerManifestCounts> {
  return {
    journalEntries: batch.rows.journal_entries.length,
    journalEntryLines: batch.rows.journal_entry_lines.length,
    lineDimensions: batch.rows.journal_entry_line_dimensions.length,
    invoiceGlPostings: batch.rows.sales_invoice_gl_postings.length,
    invoiceLineRevenueAccounts: batch.rows.sales_invoice_line_revenue_accounts.length,
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const rest = seconds % 60
  return hours > 0
    ? `${hours}h${String(minutes).padStart(2, '0')}m`
    : minutes > 0
      ? `${minutes}m${String(rest).padStart(2, '0')}s`
      : `${rest}s`
}

function formatProgressLine(input: {
  phase: 'entries' | 'receipts'
  done: number
  total: number
  counts: LedgerManifestCounts
  elapsedMs: number
  processedThisRun: number
}): string {
  const percent = input.total ? ((input.done / input.total) * 100).toFixed(1) : '100.0'
  const rate = input.elapsedMs > 0 ? (input.processedThisRun / input.elapsedMs) * 1000 : 0
  const remaining = rate > 0 ? ((input.total - input.done) / rate) * 1000 : 0
  return [
    `[ledger:seed-perf] ${input.phase} ${input.done}/${input.total} (${percent}%)`,
    `lines ${input.counts.journalEntryLines}`,
    `dimensions ${input.counts.lineDimensions}`,
    `invoicePostings ${input.counts.invoiceGlPostings}`,
    `receipts ${input.counts.idempotencyReceipts}`,
    `${rate.toFixed(0)} ${input.phase}/s`,
    `eta ${formatDuration(remaining)}`,
  ].join(' | ')
}

function mergeCounts(base: LedgerManifestCounts, delta: Partial<LedgerManifestCounts>): LedgerManifestCounts {
  const next = { ...base }
  for (const [key, value] of Object.entries(delta) as Array<[keyof LedgerManifestCounts, number | undefined]>) {
    if (value !== undefined) next[key] += value
  }
  return next
}

function identityFor(
  options: LedgerSeedPerfOptions,
  journalEntryCount: number,
  idempotencyReceiptCount: number,
  startingSequenceNumber: number,
): LedgerSeedIdentity {
  return {
    suite: LEDGER_SUITE,
    profile: options.profile,
    tier: options.tier,
    seed: options.seed,
    anchor: options.anchor,
    scale: options.scale,
    tenantId: options.tenantId,
    organizationId: options.organizationId,
    journalEntryCount,
    idempotencyReceiptCount,
    startingSequenceNumber,
    linkExisting: options.linkExisting,
    salesCatalogPath: options.salesCatalog,
  }
}

async function runDryRun(
  options: LedgerSeedPerfOptions,
  profile: LedgerPerfProfile,
  owners: readonly string[],
  deps: LedgerPerfSeedDeps,
): Promise<number> {
  const scope: SeedScope = { tenantId: options.tenantId, organizationId: options.organizationId }
  const namespace = ledgerNamespace({ profile, seed: options.seed, scope })
  const anchor = parseAnchorDate(options.anchor)
  const journalEntryCount = resolveJournalEntryCount(profile, options.tier, options.scale)
  const idempotencyReceiptCount = resolveIdempotencyReceiptCount(profile, options.tier, options.scale)
  const extraAccountCount = resolveExtraAccountCount(profile, options.tier, options.scale)
  const costCenterCount = resolveCostCenterCount(profile, options.tier, options.scale)
  const refs = buildPlaceholderRefs({
    namespace,
    profile,
    anchor,
    owners,
    extraAccountCount,
    costCenterCount,
  })
  const ctx: LedgerGeneratorContext = {
    profile,
    tier: options.tier,
    seed: options.seed,
    anchor,
    anchorIso: options.anchor,
    scale: options.scale,
    scope,
    namespace,
    scopeTag: deriveScopeTag(namespace),
    journalEntryCount,
    idempotencyReceiptCount,
    refs,
  }

  let counts = emptyManifestCounts()
  counts.fiscalPeriods = refs.periods.length
  counts.accountGroups = refs.groups.length
  counts.accountTypes = refs.accountTypes.length
  counts.accounts = refs.accounts.length
  counts.journalEntrySequences = 1
  counts.scopeStates = 1

  for (let start = 0; start < journalEntryCount; start += options.batch) {
    const batch = buildJournalEntryBatch(ctx, start, start + options.batch)
    counts = mergeCounts(counts, journalBatchCounts(batch))
  }
  for (let start = 0; start < idempotencyReceiptCount; start += options.batch) {
    const batch = buildIdempotencyReceiptBatch(ctx, start, start + options.batch)
    counts.idempotencyReceipts += batch.rows.length
  }

  deps.writeLine(
    `[ledger:seed-perf] dry run: profile=${options.profile} tier=${options.tier} scale=${options.scale} seed=${options.seed} anchor=${options.anchor} linkExisting=${options.linkExisting}`,
  )
  for (const [key, value] of Object.entries(counts)) {
    deps.writeLine(`[ledger:seed-perf]   ${key}: ${value}`)
  }
  return SEED_PERF_EXIT.ok
}

async function insertJournalBatch(
  db: PerfSeedDb,
  encryptor: RowEncryptor,
  schema: TableSchemaInfo,
  batch: GeneratedJournalBatch,
): Promise<void> {
  const prepared = new Map<string, Awaited<ReturnType<RowEncryptor['encryptRows']>>>()
  for (const table of JOURNAL_ENTRY_BATCH_TABLES) {
    const rows = batch.rows[table]
    if (!rows.length || !schema.columns.has(table)) continue
    const entityId = ENCRYPTION_ENTITY_BY_TABLE[table]
    prepared.set(table, entityId ? await encryptor.encryptRows(entityId, table, rows) : rows)
  }

  await db.transaction().execute(async (trx) => {
    for (const table of JOURNAL_ENTRY_BATCH_TABLES) {
      const rows = prepared.get(table)
      if (!rows?.length) continue
      await insertRows(trx, table, rows, { onConflict: { columns: ['id'] } })
    }
  })
}

async function insertReceiptBatch(db: PerfSeedDb, rows: GeneratedReceiptBatch['rows']): Promise<void> {
  if (!rows.length) return
  await db.transaction().execute(async (trx) => {
    await insertRows(trx, 'ledger_idempotency_receipts', rows, { onConflict: { columns: ['id'] } })
  })
}

export async function runPerfSeed(argv: readonly string[], deps: LedgerPerfSeedDeps): Promise<number> {
  const now = deps.now ?? (() => new Date())
  const cwd = deps.cwd ?? process.cwd()
  const parsed = parseLedgerSeedPerfOptions(argv, { now: now(), cwd })
  if (!parsed.ok) {
    deps.writeError(`[ledger:seed-perf] ${parsed.message}`)
    deps.writeError(LEDGER_SEED_PERF_USAGE)
    return SEED_PERF_EXIT.usage
  }
  const options = parsed.options
  const profile = LEDGER_PERF_PROFILES[options.profile]

  let owners: string[] = []
  if (options.ownersFile) {
    try {
      owners = await readOwnersFile(options.ownersFile)
    } catch (error) {
      deps.writeError(`[ledger:seed-perf] cannot read --owners-file: ${errorMessage(error)}`)
      return SEED_PERF_EXIT.usage
    }
  }

  if (options.dryRun) {
    try {
      return await runDryRun(options, profile, owners, deps)
    } catch (error) {
      reportTelemetryError(error, {
        module: LEDGER_SUITE,
        code: 'ledger.perf_seed_dry_run_failed',
      })
      deps.writeError(`[ledger:seed-perf] dry run failed: ${errorMessage(error)}`)
      return SEED_PERF_EXIT.resumable
    }
  }

  try {
    await readSeedState<LedgerSeedState>(options.outDir, ledgerSeedStateSchema)
  } catch (error) {
    deps.writeError(`[ledger:seed-perf] cannot read seed state: ${errorMessage(error)}`)
    return SEED_PERF_EXIT.usage
  }

  const scope: SeedScope = { tenantId: options.tenantId, organizationId: options.organizationId }
  const container = await deps.createContainer()
  try {
    const em = (container.resolve('em') as EntityManager).fork()
    const db = em.getKysely<PerfSeedDatabase>()
    const scopeError = await validateLedgerPerfSeedScope(em, scope, owners)
    if (scopeError) {
      deps.writeError(`[ledger:seed-perf] ${scopeError}`)
      return SEED_PERF_EXIT.usage
    }

    const exit = await withPerfSeedLock(
      db,
      { moduleName: LEDGER_SUITE, scope, outDir: options.outDir },
      () =>
        runDatabaseSeed({
          options,
          profile,
          owners,
          em,
          db,
          encryptionService: resolvePerfEncryptionService(container, em),
          deps,
          now,
          cwd,
        }),
    )
    if (exit !== null) return exit
    deps.writeError(
      '[ledger:seed-perf] Another seed run is using this scope or output directory. Retry after it completes.',
    )
    return SEED_PERF_EXIT.resumable
  } finally {
    await (container as { dispose?: () => Promise<void> }).dispose?.()
  }
}

async function runDatabaseSeed(input: {
  options: LedgerSeedPerfOptions
  profile: LedgerPerfProfile
  owners: string[]
  em: EntityManager
  db: PerfSeedDb
  encryptionService: TenantDataEncryptionService | null
  deps: LedgerPerfSeedDeps
  now: () => Date
  cwd: string
}): Promise<number> {
  const { profile, owners, em, db, encryptionService, deps, now, cwd } = input
  let { options } = input
  const scope: SeedScope = { tenantId: options.tenantId, organizationId: options.organizationId }
  const journalEntryCount = resolveJournalEntryCount(profile, options.tier, options.scale)
  const idempotencyReceiptCount = resolveIdempotencyReceiptCount(profile, options.tier, options.scale)
  const extraAccountCount = resolveExtraAccountCount(profile, options.tier, options.scale)
  const costCenterCount = resolveCostCenterCount(profile, options.tier, options.scale)

  let existing: LedgerSeedState | null
  try {
    existing = await readSeedState<LedgerSeedState>(options.outDir, ledgerSeedStateSchema)
  } catch (error) {
    deps.writeError(`[ledger:seed-perf] cannot read seed state: ${errorMessage(error)}`)
    return SEED_PERF_EXIT.usage
  }

  const resolvedAnchor = resolveResumeAnchor(existing, options)
  if (resolvedAnchor !== options.anchor) {
    options = { ...options, anchor: resolvedAnchor }
  }

  const startingSequenceNumber =
    existing && options.resume
      ? existing.identity.startingSequenceNumber
      : await readNextSequenceStart(db, scope)

  const identity = identityFor(
    options,
    journalEntryCount,
    idempotencyReceiptCount,
    startingSequenceNumber,
  )
  const decision = decideResume(existing, identity, options.resume, {
    progressLimits: {
      nextEntryIndex: journalEntryCount,
      nextReceiptIndex: idempotencyReceiptCount,
    },
  })
  if (decision.kind === 'error') {
    deps.writeError(`[ledger:seed-perf] ${decision.message}`)
    return SEED_PERF_EXIT.usage
  }
  if (decision.kind === 'fresh' && decision.notice) {
    deps.writeLine(`[ledger:seed-perf] ${decision.notice}`)
  }

  const encryptionEnabled = isTenantDataEncryptionEnabled()
  const namespace = ledgerNamespace({ profile, seed: options.seed, scope })
  const anchor = parseAnchorDate(options.anchor)
  deps.writeLine(
    `[ledger:seed-perf] profile=${options.profile} tier=${options.tier} scale=${options.scale} entries=${journalEntryCount} receipts=${idempotencyReceiptCount} seed=${options.seed} anchor=${options.anchor} linkExisting=${options.linkExisting} encryption=${encryptionEnabled ? 'on' : 'off'} out=${options.outDir}`,
  )

  let schema: TableSchemaInfo
  let state: LedgerSeedState
  let ctx: LedgerGeneratorContext
  let encryptor: RowEncryptor

  try {
    if (encryptionEnabled && !encryptionService) {
      throw new Error('tenant data encryption is enabled but TenantDataEncryptionService is unavailable')
    }

    schema = await inspectTableSchemas(db, ALL_LEDGER_SEED_TABLES)
    const baseline =
      decision.kind === 'resume'
        ? decision.state.baseline
        : await captureLedgerTableCounts(db, scope, schema)

    const nonEmptyGuard = checkNonEmptyGuard({
      decisionKind: decision.kind,
      existingCount: baseline.journalEntries,
      allowNonEmpty: options.allowNonEmpty,
      tableLabel: 'journal_entries',
    })
    if (!nonEmptyGuard.ok) {
      deps.writeError(`[ledger:seed-perf] ${nonEmptyGuard.message}`)
      return SEED_PERF_EXIT.usage
    }

    let linked
    try {
      linked = await loadLedgerLinkedRefs(db, scope, {
        linkExisting: options.linkExisting,
        salesCatalog: options.salesCatalog,
        cwd,
      })
    } catch (error) {
      if (error instanceof LinkedSalesUsageError) {
        deps.writeError(`[ledger:seed-perf] ${errorMessage(error)}`)
        return SEED_PERF_EXIT.usage
      }
      throw error
    }

    if (decision.kind === 'fresh') {
      const firstEntryId = journalEntryIdForIndex(namespace, 0)
      const firstReceiptId = idempotencyReceiptIdForIndex(namespace, 0)
      const plannedPeriods = buildPlannedFiscalPeriods(namespace, profile, anchor)
      const plannedAccountTypeIds = buildPlannedAccountTypeIds(namespace)
      const plannedAccountIds = buildPlannedAccountIds(namespace, extraAccountCount)
      const existingEntryCollisions = await countByColumnValues(
        db,
        'journal_entries',
        'id',
        scope,
        [firstEntryId],
        { schema, includeDeleted: true },
      )
      const existingReceiptCollisions = await countByColumnValues(
        db,
        'ledger_idempotency_receipts',
        'id',
        scope,
        [firstReceiptId],
        { schema, includeDeleted: true },
      )
      const existingPeriodCollisions = plannedPeriods.length > 0
        ? await countByColumnValues(
            db,
            'fiscal_periods',
            'id',
            scope,
            plannedPeriods.map((period) => period.id),
            { schema, includeDeleted: true },
          )
        : 0
      const existingAccountTypeCollisions = await countByColumnValuesChunked(
        db,
        'ledger_account_types',
        'id',
        scope,
        plannedAccountTypeIds,
        schema,
      )
      const existingAccountCollisions = await countByColumnValuesChunked(
        db,
        'ledger_accounts',
        'id',
        scope,
        plannedAccountIds,
        schema,
      )
      let invoicePostingCollisions = 0
      let invoiceLineRevenueCollisions = 0
      if (linked.mode === 'linked' && linked.invoices.length > 0) {
        const linkedInvoiceIds = linked.invoices.map((invoice) => invoice.id)
        invoicePostingCollisions = await countByColumnValuesChunked(
          db,
          'sales_invoice_gl_postings',
          'sales_invoice_id',
          scope,
          linkedInvoiceIds,
          schema,
        )
        const linkedLineIds = Array.from(
          new Set(linked.invoices.flatMap((invoice) => invoice.lineIds)),
        )
        invoiceLineRevenueCollisions = await countByColumnValuesChunked(
          db,
          'sales_invoice_line_revenue_accounts',
          'sales_invoice_line_id',
          scope,
          linkedLineIds,
          schema,
        )
      }
      const collisionGuard = checkFreshCollisionGuard({
        decisionKind: decision.kind,
        existingRowCount:
          existingEntryCollisions
          + existingReceiptCollisions
          + existingPeriodCollisions
          + existingAccountTypeCollisions
          + existingAccountCollisions
          + invoicePostingCollisions
          + invoiceLineRevenueCollisions,
        conflictingKeys: [
          ...(existingEntryCollisions > 0 ? [`journal_entries:${firstEntryId}`] : []),
          ...(existingReceiptCollisions > 0 ? [`ledger_idempotency_receipts:${firstReceiptId}`] : []),
          ...(existingPeriodCollisions > 0 ? ['fiscal_periods:id'] : []),
          ...(existingAccountTypeCollisions > 0 ? ['ledger_account_types:id'] : []),
          ...(existingAccountCollisions > 0 ? ['ledger_accounts:id'] : []),
          ...(invoicePostingCollisions > 0 ? ['sales_invoice_gl_postings:sales_invoice_id'] : []),
          ...(invoiceLineRevenueCollisions > 0
            ? ['sales_invoice_line_revenue_accounts:sales_invoice_line_id']
            : []),
        ],
      })
      if (!collisionGuard.ok) {
        deps.writeError(`[ledger:seed-perf] ${collisionGuard.message}`)
        return SEED_PERF_EXIT.usage
      }
    }

    let setup: Awaited<ReturnType<typeof ensureLedgerPerfSetup>>
    let inputsChecksum: string
    try {
      const setupTx = await em.transactional(async (setupEm) => {
        const setupDb = setupEm.getKysely<PerfSeedDatabase>()
        const resolvedSetup = await ensureLedgerPerfSetup({
          em: setupEm,
          db: setupDb,
          scope,
          namespace,
          profile,
          anchor,
          owners,
          extraAccountCount,
          costCenterCount,
          journalEntryCount,
          startingSequenceNumber,
          linked,
          schema,
          now: now(),
        })
        const resolvedChecksum = computeInputsChecksum({
          refs: {
            baseCurrency: resolvedSetup.refs.baseCurrency,
            foreignCurrency: resolvedSetup.refs.foreignCurrency,
            periods: resolvedSetup.refs.periods,
            groups: resolvedSetup.refs.groups,
            accountTypes: resolvedSetup.refs.accountTypes,
            accounts: resolvedSetup.refs.accounts,
            owners: resolvedSetup.refs.owners,
            costCenterIds: resolvedSetup.refs.costCenterIds,
            startingSequenceNumber: resolvedSetup.refs.startingSequenceNumber,
            idempotencyEpoch: resolvedSetup.refs.idempotencyEpoch,
            optionalTables: resolvedSetup.refs.optionalTables,
          },
          encryptionEnabled,
          extra: {
            linkExisting: options.linkExisting,
            salesCatalogPath: options.salesCatalog,
            linkedPoolsFingerprint: linkedPoolsFingerprint(linked.pools),
          },
        })
        const checksumGuard = checkInputsChecksumGuard({
          decisionKind: decision.kind,
          savedChecksum: decision.kind === 'resume' ? decision.state.inputsChecksum : undefined,
          currentChecksum: resolvedChecksum,
          detail: 'currencies, chart of accounts, fiscal periods, owners, linked sales pools, or encryption settings',
        })
        if (!checksumGuard.ok) {
          throw new InputsChecksumMismatchError(checksumGuard.message)
        }
        return { setup: resolvedSetup, inputsChecksum: resolvedChecksum }
      })
      setup = setupTx.setup
      inputsChecksum = setupTx.inputsChecksum
    } catch (error) {
      if (error instanceof InputsChecksumMismatchError) {
        deps.writeError(`[ledger:seed-perf] ${error.message}`)
        return SEED_PERF_EXIT.usage
      }
      throw error
    }

    ctx = {
      profile,
      tier: options.tier,
      seed: options.seed,
      anchor,
      anchorIso: options.anchor,
      scale: options.scale,
      scope,
      namespace,
      scopeTag: deriveScopeTag(namespace),
      journalEntryCount,
      idempotencyReceiptCount,
      refs: setup.refs,
    }

    encryptor = createRowEncryptor({
      service: encryptionService,
      em,
      scope,
      schema,
      fallbackJsonbColumns: LEDGER_JSON_COLUMNS,
    })

    if (decision.kind === 'resume') {
      state = decision.state
      deps.writeLine(
        `[ledger:seed-perf] resuming at entries=${state.progress.nextEntryIndex}/${journalEntryCount} receipts=${state.progress.nextReceiptIndex}/${idempotencyReceiptCount}`,
      )
    } else {
      const initialCounts = emptyManifestCounts()
      initialCounts.fiscalPeriods = setup.setupCounts.fiscalPeriods
      initialCounts.accountGroups = setup.setupCounts.accountGroups
      initialCounts.accountTypes = setup.setupCounts.accountTypes
      initialCounts.accounts = setup.setupCounts.accounts
      initialCounts.journalEntrySequences = setup.setupCounts.journalEntrySequences
      initialCounts.scopeStates = setup.setupCounts.scopeStates

      state = createInitialSeedState({
        identity,
        initialProgress: { nextEntryIndex: 0, nextReceiptIndex: 0 },
        initialCounts,
        baseline,
        inputsChecksum,
        now: now(),
      })
      await writeSeedState(options.outDir, state)
    }
  } catch (error) {
    reportTelemetryError(error, { module: LEDGER_SUITE, code: 'ledger.perf_seed_setup_failed' })
    deps.writeError(`[ledger:seed-perf] setup failed: ${errorMessage(error)}`)
    return SEED_PERF_EXIT.resumable
  }

  const entriesStartedMs = now().getTime()
  let processedEntries = 0
  try {
    for (const { start, end } of pendingBatchRanges(
      state.progress.nextEntryIndex,
      journalEntryCount,
      options.batch,
    )) {
      const batch = buildJournalEntryBatch(ctx, start, end)
      await insertJournalBatch(db, encryptor, schema, batch)
      state = advanceSeedState(state, {
        progress: { nextEntryIndex: end },
        countDelta: journalBatchCounts(batch),
        now: now(),
      })
      await writeSeedState(options.outDir, state)
      processedEntries += end - start
      deps.writeLine(
        formatProgressLine({
          phase: 'entries',
          done: end,
          total: journalEntryCount,
          counts: state.counts,
          elapsedMs: now().getTime() - entriesStartedMs,
          processedThisRun: processedEntries,
        }),
      )
    }
  } catch (error) {
    reportTelemetryError(error, { module: LEDGER_SUITE, code: 'ledger.perf_seed_entry_insert_failed' })
    deps.writeError(
      `[ledger:seed-perf] journal entry insert failed at index ${state.progress.nextEntryIndex}: ${errorMessage(error)}`,
    )
    deps.writeError('[ledger:seed-perf] re-run the same command with --resume to continue from the checkpoint')
    return SEED_PERF_EXIT.resumable
  }

  const receiptsStartedMs = now().getTime()
  let processedReceipts = 0
  try {
    for (const { start, end } of pendingBatchRanges(
      state.progress.nextReceiptIndex,
      idempotencyReceiptCount,
      options.batch,
    )) {
      const batch = buildIdempotencyReceiptBatch(ctx, start, end)
      await insertReceiptBatch(db, batch.rows)
      state = advanceSeedState(state, {
        progress: { nextReceiptIndex: end },
        countDelta: { idempotencyReceipts: batch.rows.length },
        now: now(),
      })
      await writeSeedState(options.outDir, state)
      processedReceipts += end - start
      deps.writeLine(
        formatProgressLine({
          phase: 'receipts',
          done: end,
          total: idempotencyReceiptCount,
          counts: state.counts,
          elapsedMs: now().getTime() - receiptsStartedMs,
          processedThisRun: processedReceipts,
        }),
      )
    }
    if (!state.insertFinishedAt) {
      state = markInsertFinished(state, now())
      await writeSeedState(options.outDir, state)
    }
  } catch (error) {
    reportTelemetryError(error, { module: LEDGER_SUITE, code: 'ledger.perf_seed_receipt_insert_failed' })
    deps.writeError(
      `[ledger:seed-perf] idempotency receipt insert failed at index ${state.progress.nextReceiptIndex}: ${errorMessage(error)}`,
    )
    deps.writeError('[ledger:seed-perf] re-run the same command with --resume to continue from the checkpoint')
    return SEED_PERF_EXIT.resumable
  }

  for (const column of encryptor.droppedColumns()) {
    deps.writeLine(
      `[ledger:seed-perf] warning: encryption produced column ${column} that does not exist in the table; it was not written`,
    )
  }

  try {
    const manifest = buildLedgerManifest(ctx, state.counts, {
      startedAt: state.startedAt,
      finishedAt: now(),
    })
    await writeManifest(options.outDir, manifest)
    await writeCatalog(options.outDir, buildLedgerCatalog(ctx))
    deps.writeLine(`[ledger:seed-perf] wrote manifest.json and catalog.json to ${options.outDir}`)
  } catch (error) {
    reportTelemetryError(error, { module: LEDGER_SUITE, code: 'ledger.perf_seed_output_failed' })
    deps.writeError(`[ledger:seed-perf] writing manifest/catalog failed: ${errorMessage(error)}`)
    return SEED_PERF_EXIT.resumable
  }

  let verifyResult: Awaited<ReturnType<typeof verifyLedgerSeed>>
  try {
    verifyResult = await verifyLedgerSeed({
      ctx,
      db,
      em: em.fork(),
      service: encryptionService,
      schema,
      expected: state.counts,
      baseline: state.baseline,
    })
  } catch (error) {
    reportTelemetryError(error, { module: LEDGER_SUITE, code: 'ledger.perf_seed_verification_failed' })
    deps.writeError(`[ledger:seed-perf] verification could not run: ${errorMessage(error)}`)
    return SEED_PERF_EXIT.verifyFailed
  }

  if (!verifyResult.ok) {
    deps.writeError(`[ledger:seed-perf] verification failed (${verifyResult.failures.length} problems):`)
    for (const failure of verifyResult.failures.slice(0, 50)) {
      deps.writeError(`[ledger:seed-perf]   ${failure}`)
    }
    return SEED_PERF_EXIT.verifyFailed
  }

  deps.writeLine(
    `[ledger:seed-perf] verification passed (${verifyResult.checked.counts} table counts, ${verifyResult.checked.rows} sampled rows, trial balance balanced)`,
  )
  deps.writeLine(
    `[ledger:seed-perf] next: yarn mercato search reindex --tenant ${scope.tenantId} --org ${scope.organizationId} --force`,
  )
  deps.writeLine(
    `[ledger:seed-perf] then: yarn mercato query_index reindex --tenant ${scope.tenantId} --force`,
  )
  return SEED_PERF_EXIT.ok
}
