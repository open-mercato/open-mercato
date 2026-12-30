import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import { SEED_PERF_EXIT, type RowEncryptor } from '@open-mercato/shared/lib/perfSeed'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { buildCatalog, buildManifest } from './catalog'
import { createRowEncryptor, resolveSalesEncryptionService } from './encryption'
import {
  buildOrderBatch,
  buildQuoteBatch,
  ENCRYPTION_ENTITY_BY_TABLE,
  idNamespace,
  orderIdForIndex,
  orderNumberForIndex,
  parseAnchorDate,
  quoteIdForIndex,
  quoteNumberForIndex,
  resolveOrderCount,
  resolveQuoteCount,
  type GeneratedOrderBatch,
  type GeneratedQuoteBatch,
} from './generator'
import {
  countByColumnValues,
  insertRows,
  loadTableSchema,
  selectRowsByIds,
  withPerfSeedLock,
  type PerfSeedDatabase,
  type PerfSeedDb,
} from './insert'
import { loadSalesLinkedPools, SalesPerfLinkUsageError, sanitizeLinkedReferences } from './links'
import { parseSeedPerfOptions, readOwnersFile, SEED_PERF_USAGE, type SeedPerfOptions } from './options'
import { PERF_PROFILES, type PerfProfile } from './profile'
import {
  buildPlaceholderRefs,
  ensureBackingDocumentSequences,
  ensurePerfSetup,
  validatePerfSeedScope,
} from './setup'
import {
  advanceOrderState,
  advanceQuoteState,
  checkInputsChecksumGuard,
  checkNonEmptyGuard,
  computeLegacySalesInputsChecksum,
  computeSalesInputsChecksum,
  createInitialState,
  decideResume,
  isLegacySeedState,
  markInsertFinished,
  pendingBatchRanges,
  readSeedState,
  resolveResumeAnchor,
  writeCatalog,
  writeManifest,
  writeSeedState,
  type SeedIdentity,
  type SeedState,
} from './state'
import {
  ALL_SALES_SEED_TABLES,
  emptyManifestCounts,
  ORDER_BATCH_TABLES,
  QUOTE_BATCH_TABLES,
  type GeneratorContext,
  type LinkedReferenceSummary,
  type ManifestCounts,
  type SalesCatalogInputFlags,
  type SalesLinkedPools,
  type SalesReferenceMode,
  type SeedScope,
} from './types'
import { captureTableCounts, verifySeed } from './verify'

export { SEED_PERF_EXIT }

export type PerfSeedDeps = {
  createContainer: () => Promise<AppContainer>
  writeLine: (line: string) => void
  writeError: (line: string) => void
  now?: () => Date
  cwd?: string
}

export function orderBatchCounts(batch: GeneratedOrderBatch): Partial<ManifestCounts> {
  const { rows } = batch
  return {
    orders: rows.sales_orders.length,
    orderLines: rows.sales_order_lines.length,
    orderAdjustments: rows.sales_order_adjustments.length,
    shipments: rows.sales_shipments.length,
    shipmentItems: rows.sales_shipment_items.length,
    invoices: rows.sales_invoices.length,
    invoiceLines: rows.sales_invoice_lines.length,
    returns: rows.sales_returns.length,
    returnLines: rows.sales_return_lines.length,
    creditMemos: rows.sales_credit_memos.length,
    creditMemoLines: rows.sales_credit_memo_lines.length,
    payments: rows.sales_payments.length,
    paymentAllocations: rows.sales_payment_allocations.length,
    notes: rows.sales_notes.length,
    documentAddresses: rows.sales_document_addresses.length,
    tagAssignments: rows.sales_document_tag_assignments.length,
  }
}

export function quoteBatchCounts(batch: GeneratedQuoteBatch): Partial<ManifestCounts> {
  const { rows } = batch
  return {
    quotes: rows.sales_quotes.length,
    quoteLines: rows.sales_quote_lines.length,
    quoteAdjustments: rows.sales_quote_adjustments.length,
    notes: rows.sales_notes.length,
    documentAddresses: rows.sales_document_addresses.length,
    tagAssignments: rows.sales_document_tag_assignments.length,
  }
}

function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const rest = seconds % 60
  return hours > 0 ? `${hours}h${String(minutes).padStart(2, '0')}m` : minutes > 0 ? `${minutes}m${String(rest).padStart(2, '0')}s` : `${rest}s`
}

export function formatProgressLine(input: {
  phase: 'orders' | 'quotes'
  done: number
  total: number
  counts: ManifestCounts
  elapsedMs: number
  processedThisRun: number
}): string {
  const percent = input.total ? ((input.done / input.total) * 100).toFixed(1) : '100.0'
  const rate = input.elapsedMs > 0 ? (input.processedThisRun / input.elapsedMs) * 1000 : 0
  const remaining = rate > 0 ? ((input.total - input.done) / rate) * 1000 : 0
  return [
    `[sales:seed-perf] ${input.phase} ${input.done}/${input.total} (${percent}%)`,
    `orderLines ${input.counts.orderLines}`,
    `quoteLines ${input.counts.quoteLines}`,
    `shipments ${input.counts.shipments}`,
    `invoices ${input.counts.invoices}`,
    `payments ${input.counts.payments}`,
    `${rate.toFixed(0)} ${input.phase}/s`,
    `eta ${formatDuration(remaining)}`,
  ].join(' | ')
}

function identityFor(
  options: SeedPerfOptions,
  orderCount: number,
  quoteCount: number,
  referenceMode: SalesReferenceMode,
): SeedIdentity {
  return {
    suite: 'sales',
    profile: options.profile,
    tier: options.tier,
    seed: options.seed,
    anchor: options.anchor,
    scale: options.scale,
    tenantId: options.tenantId,
    organizationId: options.organizationId,
    orderCount,
    quoteCount,
    referenceMode,
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function mergeCounts(base: ManifestCounts, delta: Partial<ManifestCounts>): ManifestCounts {
  const next = { ...base }
  for (const [key, value] of Object.entries(delta) as Array<[keyof ManifestCounts, number]>) {
    next[key] += value
  }
  return next
}

async function runDryRun(options: SeedPerfOptions, profile: PerfProfile, deps: PerfSeedDeps): Promise<number> {
  const scope: SeedScope = { tenantId: options.tenantId, organizationId: options.organizationId }
  const owners = options.ownersFile ? await readOwnersFile(options.ownersFile) : []
  const namespace = idNamespace({ profile, seed: options.seed, scope })
  const orderCount = resolveOrderCount(profile, options.tier, options.scale)
  const quoteCount = resolveQuoteCount(profile, orderCount)
  const refs = buildPlaceholderRefs(namespace, profile, owners)
  const ctx: GeneratorContext = {
    profile,
    tier: options.tier,
    seed: options.seed,
    anchor: parseAnchorDate(options.anchor),
    scale: options.scale,
    scope,
    orderCount,
    quoteCount,
    refs,
  }
  let counts = emptyManifestCounts()
  counts.channels = refs.channels.length
  counts.shippingMethods = refs.shippingMethods.length
  counts.deliveryWindows = refs.deliveryWindows.length
  counts.paymentMethods = refs.paymentMethods.length
  counts.taxRates = refs.taxRates.length
  counts.tags = refs.tags.length
  for (let start = 0; start < orderCount; start += options.batch) {
    counts = mergeCounts(counts, orderBatchCounts(buildOrderBatch(ctx, start, start + options.batch)))
  }
  for (let start = 0; start < quoteCount; start += options.batch) {
    counts = mergeCounts(counts, quoteBatchCounts(buildQuoteBatch(ctx, start, start + options.batch)))
  }
  deps.writeLine(
    `[sales:seed-perf] dry run: profile=${options.profile} tier=${options.tier} scale=${options.scale} seed=${options.seed} anchor=${options.anchor} mode=${options.linkExisting ? 'linked' : 'standalone'}`,
  )
  if (options.linkExisting) {
    deps.writeLine('[sales:seed-perf] note: --dry-run does not query existing database rows for --link-existing')
  }
  for (const [key, value] of Object.entries(counts)) deps.writeLine(`[sales:seed-perf]   ${key}: ${value}`)
  return SEED_PERF_EXIT.ok
}

async function insertOrderBatch(db: PerfSeedDb, encryptor: RowEncryptor, batch: GeneratedOrderBatch): Promise<void> {
  const encrypted = new Map<string, Awaited<ReturnType<RowEncryptor['encryptRows']>>>()
  for (const table of ORDER_BATCH_TABLES) {
    encrypted.set(table, await encryptor.encryptRows(ENCRYPTION_ENTITY_BY_TABLE[table], table, batch.rows[table]))
  }
  await db.transaction().execute(async (trx) => {
    for (const table of ORDER_BATCH_TABLES) {
      await insertRows(trx, table, encrypted.get(table) ?? [])
    }
  })
}

async function insertQuoteBatch(db: PerfSeedDb, encryptor: RowEncryptor, batch: GeneratedQuoteBatch): Promise<void> {
  const encrypted = new Map<string, Awaited<ReturnType<RowEncryptor['encryptRows']>>>()
  for (const table of QUOTE_BATCH_TABLES) {
    encrypted.set(table, await encryptor.encryptRows(ENCRYPTION_ENTITY_BY_TABLE[table], table, batch.rows[table]))
  }
  await db.transaction().execute(async (trx) => {
    for (const table of QUOTE_BATCH_TABLES) {
      await insertRows(trx, table, encrypted.get(table) ?? [])
    }
  })
}

export async function runPerfSeed(argv: readonly string[], deps: PerfSeedDeps): Promise<number> {
  const now = deps.now ?? (() => new Date())
  const parsed = parseSeedPerfOptions(argv, now(), deps.cwd ?? process.cwd())
  if (!parsed.ok) {
    deps.writeError(`[sales:seed-perf] ${parsed.message}`)
    deps.writeError(SEED_PERF_USAGE)
    return SEED_PERF_EXIT.usage
  }
  const options = parsed.options
  const profile = PERF_PROFILES[options.profile]
  try {
    parseAnchorDate(options.anchor)
  } catch {
    deps.writeError(`[sales:seed-perf] --anchor: invalid date ${options.anchor}`)
    return SEED_PERF_EXIT.usage
  }

  if (options.dryRun) {
    try {
      return await runDryRun(options, profile, deps)
    } catch (error) {
      deps.writeError(`[sales:seed-perf] dry run failed: ${errorMessage(error)}`)
      return SEED_PERF_EXIT.usage
    }
  }

  let owners: string[] = []
  if (options.ownersFile) {
    try {
      owners = await readOwnersFile(options.ownersFile)
    } catch (error) {
      deps.writeError(`[sales:seed-perf] cannot read --owners-file: ${errorMessage(error)}`)
      return SEED_PERF_EXIT.usage
    }
  }

  try {
    await readSeedState(options.outDir)
  } catch (error) {
    deps.writeError(`[sales:seed-perf] cannot read seed state: ${errorMessage(error)}`)
    return SEED_PERF_EXIT.usage
  }

  const scope: SeedScope = { tenantId: options.tenantId, organizationId: options.organizationId }
  const container = await deps.createContainer()
  try {
    const em = (container.resolve('em') as EntityManager).fork()
    const db = em.getKysely<PerfSeedDatabase>()
    const scopeError = await validatePerfSeedScope(em, scope, owners)
    if (scopeError) {
      deps.writeError(`[sales:seed-perf] ${scopeError}`)
      return SEED_PERF_EXIT.usage
    }

    const exit = await withPerfSeedLock(db, scope, options.outDir, () =>
      runDatabaseSeed({
        options,
        profile,
        owners,
        container,
        em,
        db,
        encryptionService: resolveSalesEncryptionService(container, em),
        deps,
        now,
      }),
    )
    if (exit !== null) return exit
    deps.writeError('[sales:seed-perf] Another seed run is using this scope or output directory. Retry after it completes.')
    return SEED_PERF_EXIT.resumable
  } finally {
    await container.dispose?.()
  }
}

async function runDatabaseSeed(input: {
  options: SeedPerfOptions
  profile: PerfProfile
  owners: string[]
  container: AppContainer
  em: EntityManager
  db: PerfSeedDb
  encryptionService: TenantDataEncryptionService | null
  deps: PerfSeedDeps
  now: () => Date
}): Promise<number> {
  const { profile, owners, container, em, db, encryptionService, deps, now } = input
  let { options } = input
  const orderCount = resolveOrderCount(profile, options.tier, options.scale)
  const quoteCount = resolveQuoteCount(profile, orderCount)

  const referenceMode: SalesReferenceMode = options.linkExisting ? 'linked' : 'standalone'
  const catalogInputs: SalesCatalogInputFlags = {
    customers: Boolean(options.customersCatalog),
    catalog: Boolean(options.catalogCatalog),
  }

  let existing: SeedState | null
  try {
    existing = await readSeedState(options.outDir)
  } catch (error) {
    deps.writeError(`[sales:seed-perf] cannot read seed state: ${errorMessage(error)}`)
    return SEED_PERF_EXIT.usage
  }
  options = { ...options, anchor: resolveResumeAnchor(existing, options) }
  const identity = identityFor(options, orderCount, quoteCount, referenceMode)
  const decision = decideResume(existing, identity, options.resume)
  if (decision.kind === 'error') {
    deps.writeError(`[sales:seed-perf] ${decision.message}`)
    return SEED_PERF_EXIT.usage
  }
  if (decision.kind === 'fresh' && decision.notice) deps.writeLine(`[sales:seed-perf] ${decision.notice}`)

  const scope: SeedScope = { tenantId: options.tenantId, organizationId: options.organizationId }
  const encryptionEnabled = isTenantDataEncryptionEnabled()
  deps.writeLine(
    `[sales:seed-perf] profile=${options.profile} tier=${options.tier} scale=${options.scale} orders=${orderCount} quotes=${quoteCount} seed=${options.seed} anchor=${options.anchor} mode=${referenceMode} encryption=${encryptionEnabled ? 'on' : 'off'} out=${options.outDir}`,
  )

  let state: SeedState
  let ctx: GeneratorContext
  let encryptor: RowEncryptor
  let linkedPools: SalesLinkedPools | null = null
  let linkedReferences: Record<string, LinkedReferenceSummary> | undefined
  const changedInputs = new Error(
    'Checkpoint channels, methods, tax rates, tags, statuses, owners, linked references or encryption settings changed. Restore the original inputs to resume.',
  )
  try {
    if (encryptionEnabled && !encryptionService) {
      throw new Error('tenant data encryption is enabled but TenantDataEncryptionService is unavailable')
    }
    const baseline = decision.kind === 'resume' ? decision.state.baseline : await captureTableCounts(db, { scope })
    const nonEmptyGuard = checkNonEmptyGuard({
      decisionKind: decision.kind,
      existingCount: baseline.orders + baseline.quotes,
      allowNonEmpty: options.allowNonEmpty,
      tableLabel: `sales records (${baseline.orders} sales_orders, ${baseline.quotes} sales_quotes)`,
    })
    if (!nonEmptyGuard.ok) {
      deps.writeError(`[sales:seed-perf] ${nonEmptyGuard.message}`)
      return SEED_PERF_EXIT.usage
    }
    if (decision.kind === 'fresh' && (baseline.orders > 0 || baseline.quotes > 0)) {
      const firstOrderId = orderIdForIndex({ profile, seed: options.seed, scope }, 0)
      const existingOrders = baseline.orders > 0 ? await selectRowsByIds(db, 'sales_orders', scope, [firstOrderId]) : []
      const firstQuoteId = quoteIdForIndex({ profile, seed: options.seed, scope }, 0)
      const existingQuotes = baseline.quotes > 0 ? await selectRowsByIds(db, 'sales_quotes', scope, [firstQuoteId]) : []
      if (existingOrders.length || existingQuotes.length) {
        deps.writeError(
          '[sales:seed-perf] This profile and seed already have rows in the selected scope. Resume their original checkpoint or target a fresh tenant/organization.',
        )
        return SEED_PERF_EXIT.usage
      }
      const existingOrderNumberCount =
        baseline.orders > 0
          ? await countByColumnValues(db, 'sales_orders', 'order_number', scope, [orderNumberForIndex(0)])
          : 0
      const existingQuoteNumberCount =
        baseline.quotes > 0
          ? await countByColumnValues(db, 'sales_quotes', 'quote_number', scope, [quoteNumberForIndex(0)])
          : 0
      if (existingOrderNumberCount > 0 || existingQuoteNumberCount > 0) {
        deps.writeError(
          `[sales:seed-perf] Perf document numbers (${orderNumberForIndex(0)} / ${quoteNumberForIndex(0)}) already exist in the selected scope. Resume the original checkpoint or target a fresh tenant/organization.`,
        )
        return SEED_PERF_EXIT.usage
      }
    }

    if (options.linkExisting) {
      linkedPools = await loadSalesLinkedPools({
        db,
        scope,
        customersCatalog: options.customersCatalog,
        catalogCatalog: options.catalogCatalog,
        encryptionService,
        em,
        container,
        profileCurrencies: profile.currencies,
      })
      linkedReferences = sanitizeLinkedReferences([linkedPools.customers, linkedPools.products])
    }

    const resumingLegacyStandalone =
      decision.kind === 'resume' && isLegacySeedState(decision.state) && referenceMode === 'standalone'

    const setupResult = await em.transactional(async (setupEm) => {
      const setup = await ensurePerfSetup(setupEm, scope, profile, owners, now())
      const inputsChecksum = computeSalesInputsChecksum({
        refs: setup.refs,
        encryptionEnabled,
        referenceMode,
        catalogInputs,
        linkedPools: linkedPools ? [linkedPools.customers, linkedPools.products] : null,
      })
      const expectedChecksum = resumingLegacyStandalone
        ? computeLegacySalesInputsChecksum({ refs: setup.refs, encryptionEnabled })
        : inputsChecksum
      const checksumGuard = checkInputsChecksumGuard({
        decisionKind: decision.kind,
        savedChecksum: decision.kind === 'resume' ? decision.state.inputsChecksum : undefined,
        currentChecksum: expectedChecksum,
      })
      if (!checksumGuard.ok) {
        throw changedInputs
      }
      return { ...setup, inputsChecksum }
    })
    await ensureBackingDocumentSequences(em, setupResult.sequenceIdsToCreate)

    const schema = await loadTableSchema(db, ALL_SALES_SEED_TABLES)
    ctx = {
      profile,
      tier: options.tier,
      seed: options.seed,
      anchor: parseAnchorDate(options.anchor),
      scale: options.scale,
      scope,
      orderCount,
      quoteCount,
      refs: setupResult.refs,
      referenceMode,
      ...(linkedPools ? {
        linkedCustomers: linkedPools.customers.rows,
        linkedProducts: linkedPools.products.rows,
      } : {}),
      ...(linkedReferences ? { linkedReferences } : {}),
    }
    encryptor = createRowEncryptor({
      service: encryptionService,
      em,
      scope,
      schema,
    })

    if (decision.kind === 'resume') {
      if (resumingLegacyStandalone) {
        state = {
          ...decision.state,
          inputsChecksum: setupResult.inputsChecksum,
          updatedAt: now().toISOString(),
        }
        await writeSeedState(options.outDir, state)
      } else {
        state = decision.state
      }
      deps.writeLine(
        `[sales:seed-perf] resuming at orders=${state.progress.orders}/${orderCount} quotes=${state.progress.quotes}/${quoteCount}`,
      )
    } else {
      state = createInitialState(identity, baseline, setupResult.inputsChecksum, now())
      state.counts.channels = ctx.refs.channels.length
      state.counts.shippingMethods = ctx.refs.shippingMethods.length
      state.counts.deliveryWindows = ctx.refs.deliveryWindows.length
      state.counts.paymentMethods = ctx.refs.paymentMethods.length
      state.counts.taxRates = ctx.refs.taxRates.length
      state.counts.tags = ctx.refs.tags.length
      await writeSeedState(options.outDir, state)
    }
  } catch (error) {
    if (error === changedInputs) {
      deps.writeError(`[sales:seed-perf] ${changedInputs.message}`)
      return SEED_PERF_EXIT.usage
    }
    if (error instanceof SalesPerfLinkUsageError) {
      deps.writeError(`[sales:seed-perf] ${error.message}`)
      return SEED_PERF_EXIT.usage
    }
    reportTelemetryError(error, { module: 'sales', code: 'sales.perf_seed_setup_failed' })
    deps.writeError(`[sales:seed-perf] setup failed: ${errorMessage(error)}`)
    return SEED_PERF_EXIT.resumable
  }

  const orderStartedAtMs = now().getTime()
  let processedOrders = 0
  try {
    for (const { start, end } of pendingBatchRanges(state.progress.orders, orderCount, options.batch)) {
      const batch = buildOrderBatch(ctx, start, end)
      await insertOrderBatch(db, encryptor, batch)
      state = advanceOrderState(state, end, orderBatchCounts(batch), now())
      await writeSeedState(options.outDir, state)
      processedOrders += end - start
      deps.writeLine(
        formatProgressLine({
          phase: 'orders',
          done: end,
          total: orderCount,
          counts: state.counts,
          elapsedMs: now().getTime() - orderStartedAtMs,
          processedThisRun: processedOrders,
        }),
      )
    }
  } catch (error) {
    reportTelemetryError(error, { module: 'sales', code: 'sales.perf_seed_order_insert_failed' })
    deps.writeError(`[sales:seed-perf] order insert failed at index ${state.progress.orders}: ${errorMessage(error)}`)
    deps.writeError('[sales:seed-perf] re-run the same command with --resume to continue from the checkpoint')
    return SEED_PERF_EXIT.resumable
  }

  const quoteStartedAtMs = now().getTime()
  let processedQuotes = 0
  try {
    for (const { start, end } of pendingBatchRanges(state.progress.quotes, quoteCount, options.batch)) {
      const batch = buildQuoteBatch(ctx, start, end)
      await insertQuoteBatch(db, encryptor, batch)
      state = advanceQuoteState(state, end, quoteBatchCounts(batch), now())
      await writeSeedState(options.outDir, state)
      processedQuotes += end - start
      deps.writeLine(
        formatProgressLine({
          phase: 'quotes',
          done: end,
          total: quoteCount,
          counts: state.counts,
          elapsedMs: now().getTime() - quoteStartedAtMs,
          processedThisRun: processedQuotes,
        }),
      )
    }
    if (!state.insertFinishedAt) {
      state = markInsertFinished(state, now())
      await writeSeedState(options.outDir, state)
    }
  } catch (error) {
    reportTelemetryError(error, { module: 'sales', code: 'sales.perf_seed_quote_insert_failed' })
    deps.writeError(`[sales:seed-perf] quote insert failed at index ${state.progress.quotes}: ${errorMessage(error)}`)
    deps.writeError('[sales:seed-perf] re-run the same command with --resume to continue from the checkpoint')
    return SEED_PERF_EXIT.resumable
  }

  for (const column of encryptor.droppedColumns()) {
    deps.writeLine(
      `[sales:seed-perf] warning: encryption produced column ${column} that does not exist in the table; it was not written`,
    )
  }

  try {
    const manifest = buildManifest(ctx, state.counts, { startedAt: state.startedAt, finishedAt: now() })
    await writeManifest(options.outDir, manifest)
    await writeCatalog(options.outDir, buildCatalog(ctx))
    deps.writeLine(`[sales:seed-perf] wrote manifest.json and catalog.json to ${options.outDir}`)
  } catch (error) {
    reportTelemetryError(error, { module: 'sales', code: 'sales.perf_seed_output_failed' })
    deps.writeError(`[sales:seed-perf] writing manifest/catalog failed: ${errorMessage(error)}`)
    return SEED_PERF_EXIT.resumable
  }

  let result: Awaited<ReturnType<typeof verifySeed>>
  try {
    result = await verifySeed({
      ctx,
      db,
      em: em.fork(),
      service: encryptionService,
      expected: state.counts,
      baseline: state.baseline,
    })
  } catch (error) {
    reportTelemetryError(error, { module: 'sales', code: 'sales.perf_seed_verification_failed' })
    deps.writeError(`[sales:seed-perf] verification could not run: ${errorMessage(error)}`)
    return SEED_PERF_EXIT.verifyFailed
  }
  if (!result.ok) {
    deps.writeError(`[sales:seed-perf] verification failed (${result.failures.length} problems):`)
    for (const failure of result.failures.slice(0, 50)) deps.writeError(`[sales:seed-perf]   ${failure}`)
    return SEED_PERF_EXIT.verifyFailed
  }
  deps.writeLine(
    `[sales:seed-perf] verification passed (${result.checked.counts} table counts, ${result.checked.rows} sampled rows)`,
  )
  deps.writeLine(`[sales:seed-perf] next: yarn mercato search reindex --tenant ${scope.tenantId} --org ${scope.organizationId} --force`)
  deps.writeLine(`[sales:seed-perf] then: yarn mercato query_index reindex --tenant ${scope.tenantId} --force`)
  return SEED_PERF_EXIT.ok
}
