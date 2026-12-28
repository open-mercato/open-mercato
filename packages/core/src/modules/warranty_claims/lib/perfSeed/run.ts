import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { resolveCurrency } from '@open-mercato/shared/lib/money'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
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
  markInsertFinished,
  parseAnchorDate,
  pendingBatchRanges,
  readSeedState,
  resolvePerfEncryptionService,
  resolveResumeAnchor,
  SEED_PERF_EXIT,
  seedIdentityBaseSchema,
  selectRowsByIds,
  withPerfSeedLock,
  writeCatalog,
  writeManifest,
  writeSeedState,
  type PerfSeedDatabase,
  type PerfSeedDb,
  type RowEncryptor,
  type SeedScope,
} from '@open-mercato/shared/lib/perfSeed'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { buildCatalog, buildManifest } from './catalog'
import {
  buildClaimBatch,
  buildReferenceBatch,
  buildRegistrationBatch,
  idNamespace,
  primaryClaimIdForIndex,
  primaryClaimNumberForIndex,
  registrationIdForIndex,
  resolvePrimaryClaimCount,
  resolveRegistrationCount,
  troubleshootingGuideIdForKey,
  vendorPolicyIdForKey,
  type GeneratedClaimBatch,
  type GeneratedReferenceBatch,
  type GeneratedRegistrationBatch,
} from './generator'
import {
  createSyntheticUpstreamData,
  LinkedUpstreamUsageError,
  loadLinkedUpstreamData,
} from './links'
import {
  parseSeedPerfOptions,
  readOwnersFile,
  SEED_PERF_USAGE,
  type WarrantyClaimsSeedPerfOptions,
} from './options'
import { PERF_PROFILES } from './profile'
import {
  buildPlaceholderRefs,
  ensurePerfSetup,
  validatePerfSeedScope,
} from './setup'
import {
  ALL_WARRANTY_CLAIMS_SEED_TABLES,
  CLAIM_BATCH_TABLES,
  emptyManifestCounts,
  ENCRYPTION_ENTITY_BY_TABLE,
  REFERENCE_SEED_TABLES,
  REGISTRATION_BATCH_TABLES,
  WARRANTY_CLAIMS_PERF_SUITE,
  type GeneratorContext,
  type LinkedUpstreamData,
  type ManifestCounts,
  type WarrantyClaimsPerfProfile,
  type WarrantyClaimsSeedIdentity,
  type WarrantyClaimsSeedProgress,
  type WarrantyClaimsSeedState,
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

const manifestCountsSchema = z.object({
  claims: z.number().int().nonnegative(),
  claimLines: z.number().int().nonnegative(),
  claimEvents: z.number().int().nonnegative(),
  registrations: z.number().int().nonnegative(),
  vendorPolicies: z.number().int().nonnegative(),
  troubleshootingGuides: z.number().int().nonnegative(),
  slaSignals: z.number().int().nonnegative(),
  returnLabelOperations: z.number().int().nonnegative(),
  settings: z.number().int().nonnegative(),
  sequences: z.number().int().nonnegative(),
})

const warrantyClaimsSeedStateSchema = createSeedStateSchema({
  identity: seedIdentityBaseSchema.extend({
    primaryClaimCount: z.number().int().nonnegative(),
    registrationCount: z.number().int().nonnegative(),
    linkExisting: z.boolean(),
  }),
  progress: z.object({
    referenceSeeded: z.number().int().nonnegative(),
    nextRegistrationIndex: z.number().int().nonnegative(),
    nextClaimIndex: z.number().int().nonnegative(),
  }),
  counts: manifestCountsSchema,
})

export function referenceBatchCounts(batch: GeneratedReferenceBatch): Partial<ManifestCounts> {
  return {
    vendorPolicies: batch.rows.warranty_claim_vendor_policies.length,
    troubleshootingGuides: batch.rows.warranty_claim_troubleshooting_guides.length,
  }
}

export function registrationBatchCounts(batch: GeneratedRegistrationBatch): Partial<ManifestCounts> {
  return {
    registrations: batch.rows.warranty_claim_registrations.length,
  }
}

export function claimBatchCounts(batch: GeneratedClaimBatch): Partial<ManifestCounts> {
  return {
    claims: batch.rows.warranty_claims.length,
    claimLines: batch.rows.warranty_claim_lines.length,
    claimEvents: batch.rows.warranty_claim_events.length,
    slaSignals: batch.rows.warranty_claim_sla_signals.length,
    returnLabelOperations: batch.rows.warranty_claim_return_label_operations.length,
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function mergeCounts(base: ManifestCounts, delta: Partial<ManifestCounts>): ManifestCounts {
  const next = { ...base }
  for (const [key, value] of Object.entries(delta) as Array<[keyof ManifestCounts, number | undefined]>) {
    if (value !== undefined) next[key] += value
  }
  return next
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

export function formatProgressLine(input: {
  phase: 'registrations' | 'claims'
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
    `[warranty_claims:seed-perf] ${input.phase} ${input.done}/${input.total} (${percent}%)`,
    `claims ${input.counts.claims}`,
    `lines ${input.counts.claimLines}`,
    `events ${input.counts.claimEvents}`,
    `registrations ${input.counts.registrations}`,
    `${rate.toFixed(0)} ${input.phase}/s`,
    `eta ${formatDuration(remaining)}`,
  ].join(' | ')
}

function identityFor(
  options: WarrantyClaimsSeedPerfOptions,
  primaryClaimCount: number,
  registrationCount: number,
): WarrantyClaimsSeedIdentity {
  return {
    suite: WARRANTY_CLAIMS_PERF_SUITE,
    profile: options.profile,
    tier: options.tier,
    seed: options.seed,
    anchor: options.anchor,
    scale: options.scale,
    tenantId: options.tenantId,
    organizationId: options.organizationId,
    primaryClaimCount,
    registrationCount,
    linkExisting: options.linkExisting,
  }
}

async function runDryRun(
  options: WarrantyClaimsSeedPerfOptions,
  profile: WarrantyClaimsPerfProfile,
  owners: readonly string[],
  deps: PerfSeedDeps,
): Promise<number> {
  const scope: SeedScope = { tenantId: options.tenantId, organizationId: options.organizationId }
  const linked = createSyntheticUpstreamData()
  const namespace = idNamespace({ profile, seed: options.seed, scope })
  const primaryClaimCount = resolvePrimaryClaimCount(profile, options.tier, options.scale)
  const registrationCount = resolveRegistrationCount(profile, primaryClaimCount)
  const refs = buildPlaceholderRefs(namespace, owners, linked)
  const ctx: GeneratorContext = {
    profile,
    tier: options.tier,
    seed: options.seed,
    anchor: parseAnchorDate(options.anchor),
    scale: options.scale,
    scope,
    primaryClaimCount,
    registrationCount,
    refs,
    linked,
  }

  let counts = emptyManifestCounts()
  counts.settings = 1
  counts.sequences = 4
  counts = mergeCounts(counts, referenceBatchCounts(buildReferenceBatch(ctx)))
  for (let start = 0; start < registrationCount; start += options.batch) {
    counts = mergeCounts(counts, registrationBatchCounts(buildRegistrationBatch(ctx, start, start + options.batch)))
  }
  for (let start = 0; start < primaryClaimCount; start += options.batch) {
    counts = mergeCounts(counts, claimBatchCounts(buildClaimBatch(ctx, start, start + options.batch)))
  }

  deps.writeLine(
    `[warranty_claims:seed-perf] dry run: profile=${options.profile} tier=${options.tier} scale=${options.scale} seed=${options.seed} anchor=${options.anchor} linkExisting=${options.linkExisting ? 'on' : 'off'}`,
  )
  for (const [key, value] of Object.entries(counts)) {
    deps.writeLine(`[warranty_claims:seed-perf]   ${key}: ${value}`)
  }
  return SEED_PERF_EXIT.ok
}

async function insertReferenceBatch(
  db: PerfSeedDb,
  encryptor: RowEncryptor,
  batch: GeneratedReferenceBatch,
): Promise<void> {
  const encrypted = new Map<string, Awaited<ReturnType<RowEncryptor['encryptRows']>>>()
  for (const table of REFERENCE_SEED_TABLES) {
    encrypted.set(table, await encryptor.encryptRows(ENCRYPTION_ENTITY_BY_TABLE[table], table, batch.rows[table]))
  }
  await db.transaction().execute(async (trx) => {
    for (const table of REFERENCE_SEED_TABLES) {
      await insertRows(trx, table, encrypted.get(table) ?? [], { onConflict: { columns: ['id'] } })
    }
  })
}

async function insertRegistrationBatch(
  db: PerfSeedDb,
  encryptor: RowEncryptor,
  batch: GeneratedRegistrationBatch,
): Promise<void> {
  const encrypted = new Map<string, Awaited<ReturnType<RowEncryptor['encryptRows']>>>()
  for (const table of REGISTRATION_BATCH_TABLES) {
    encrypted.set(table, await encryptor.encryptRows(ENCRYPTION_ENTITY_BY_TABLE[table], table, batch.rows[table]))
  }
  await db.transaction().execute(async (trx) => {
    for (const table of REGISTRATION_BATCH_TABLES) {
      await insertRows(trx, table, encrypted.get(table) ?? [], { onConflict: { columns: ['id'] } })
    }
  })
}

async function insertClaimBatch(
  db: PerfSeedDb,
  encryptor: RowEncryptor,
  batch: GeneratedClaimBatch,
): Promise<void> {
  const encrypted = new Map<string, Awaited<ReturnType<RowEncryptor['encryptRows']>>>()
  for (const table of CLAIM_BATCH_TABLES) {
    encrypted.set(table, await encryptor.encryptRows(ENCRYPTION_ENTITY_BY_TABLE[table], table, batch.rows[table]))
  }
  await db.transaction().execute(async (trx) => {
    for (const table of CLAIM_BATCH_TABLES) {
      await insertRows(trx, table, encrypted.get(table) ?? [], { onConflict: { columns: ['id'] } })
    }
  })
}

export async function runPerfSeed(argv: readonly string[], deps: PerfSeedDeps): Promise<number> {
  const now = deps.now ?? (() => new Date())
  const cwd = deps.cwd ?? process.cwd()
  const parsed = parseSeedPerfOptions(argv, now(), cwd)
  if (!parsed.ok) {
    deps.writeError(`[warranty_claims:seed-perf] ${parsed.message}`)
    deps.writeError(SEED_PERF_USAGE)
    return SEED_PERF_EXIT.usage
  }
  const options = parsed.options
  const profile = PERF_PROFILES[options.profile]

  try {
    parseAnchorDate(options.anchor)
  } catch {
    deps.writeError(`[warranty_claims:seed-perf] --anchor: invalid date ${options.anchor}`)
    return SEED_PERF_EXIT.usage
  }

  let owners: string[] = []
  if (options.ownersFile) {
    try {
      owners = await readOwnersFile(options.ownersFile)
    } catch (error) {
      deps.writeError(`[warranty_claims:seed-perf] cannot read --owners-file: ${errorMessage(error)}`)
      return SEED_PERF_EXIT.usage
    }
  }

  if (options.dryRun) {
    try {
      return await runDryRun(options, profile, owners, deps)
    } catch (error) {
      reportTelemetryError(error, {
        module: WARRANTY_CLAIMS_PERF_SUITE,
        code: 'warranty_claims.perf_seed_dry_run_failed',
      })
      deps.writeError(`[warranty_claims:seed-perf] dry run failed: ${errorMessage(error)}`)
      return SEED_PERF_EXIT.resumable
    }
  }

  try {
    await readSeedState<WarrantyClaimsSeedState>(options.outDir, warrantyClaimsSeedStateSchema)
  } catch (error) {
    deps.writeError(`[warranty_claims:seed-perf] cannot read seed state: ${errorMessage(error)}`)
    return SEED_PERF_EXIT.usage
  }

  const scope: SeedScope = { tenantId: options.tenantId, organizationId: options.organizationId }
  const container = await deps.createContainer()
  try {
    const em = (container.resolve('em') as EntityManager).fork()
    const db = em.getKysely<PerfSeedDatabase>()
    const scopeError = await validatePerfSeedScope(db, scope, owners)
    if (scopeError) {
      deps.writeError(`[warranty_claims:seed-perf] ${scopeError}`)
      return SEED_PERF_EXIT.usage
    }

    const exit = await withPerfSeedLock(
      db,
      { moduleName: WARRANTY_CLAIMS_PERF_SUITE, scope, outDir: options.outDir },
      () =>
        runDatabaseSeed({
          options,
          profile,
          owners,
          container,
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
      '[warranty_claims:seed-perf] Another seed run is using this scope or output directory. Retry after it completes.',
    )
    return SEED_PERF_EXIT.resumable
  } finally {
    await container.dispose?.()
  }
}

async function runDatabaseSeed(input: {
  options: WarrantyClaimsSeedPerfOptions
  profile: WarrantyClaimsPerfProfile
  owners: string[]
  container: AppContainer
  em: EntityManager
  db: PerfSeedDb
  encryptionService: TenantDataEncryptionService | null
  deps: PerfSeedDeps
  now: () => Date
  cwd: string
}): Promise<number> {
  const { profile, owners, container, em, db, encryptionService, deps, now, cwd } = input
  let { options } = input
  const primaryClaimCount = resolvePrimaryClaimCount(profile, options.tier, options.scale)
  const registrationCount = resolveRegistrationCount(profile, primaryClaimCount)

  let existing: WarrantyClaimsSeedState | null
  try {
    existing = await readSeedState<WarrantyClaimsSeedState>(options.outDir, warrantyClaimsSeedStateSchema)
  } catch (error) {
    deps.writeError(`[warranty_claims:seed-perf] cannot read seed state: ${errorMessage(error)}`)
    return SEED_PERF_EXIT.usage
  }

  const resolvedAnchor = resolveResumeAnchor(existing, options)
  if (resolvedAnchor !== options.anchor) {
    options = { ...options, anchor: resolvedAnchor }
  }

  const identity = identityFor(options, primaryClaimCount, registrationCount)
  const decision = decideResume(existing, identity, options.resume, {
    progressLimits: {
      referenceSeeded: 1,
      nextRegistrationIndex: registrationCount,
      nextClaimIndex: primaryClaimCount,
    },
  })
  if (decision.kind === 'error') {
    deps.writeError(`[warranty_claims:seed-perf] ${decision.message}`)
    return SEED_PERF_EXIT.usage
  }
  if (decision.kind === 'fresh' && decision.notice) {
    deps.writeLine(`[warranty_claims:seed-perf] ${decision.notice}`)
  }

  const scope: SeedScope = { tenantId: options.tenantId, organizationId: options.organizationId }
  const encryptionEnabled = isTenantDataEncryptionEnabled()
  deps.writeLine(
    `[warranty_claims:seed-perf] profile=${options.profile} tier=${options.tier} scale=${options.scale} primaryClaims=${primaryClaimCount} registrations=${registrationCount} seed=${options.seed} anchor=${options.anchor} linkExisting=${options.linkExisting ? 'on' : 'off'} encryption=${encryptionEnabled ? 'on' : 'off'} out=${options.outDir}`,
  )

  let state: WarrantyClaimsSeedState
  let ctx: GeneratorContext
  let encryptor: RowEncryptor
  let schema: Awaited<ReturnType<typeof inspectTableSchemas>>
  let linked: LinkedUpstreamData
  let setupUsageError: string | null = null

  try {
    if (encryptionEnabled && !encryptionService) {
      throw new Error('tenant data encryption is enabled but TenantDataEncryptionService is unavailable')
    }

    schema = await inspectTableSchemas(db, ALL_WARRANTY_CLAIMS_SEED_TABLES)
    const baseline = decision.kind === 'resume'
      ? decision.state.baseline
      : await captureTableCounts(db, scope, schema)

    const nonEmptyGuard = checkNonEmptyGuard({
      decisionKind: decision.kind,
      existingCount: baseline.claims + baseline.registrations,
      allowNonEmpty: options.allowNonEmpty,
      tableLabel: 'warranty_claims / warranty_claim_registrations rows',
    })
    if (!nonEmptyGuard.ok) {
      deps.writeError(`[warranty_claims:seed-perf] ${nonEmptyGuard.message}`)
      return SEED_PERF_EXIT.usage
    }

    if (decision.kind === 'fresh') {
      const firstClaimId = primaryClaimIdForIndex({ profile, seed: options.seed, scope }, 0)
      const firstClaimNumber = primaryClaimNumberForIndex(0)
      const firstRegistrationId = registrationIdForIndex({ profile, seed: options.seed, scope }, 0)
      const firstPolicyId = vendorPolicyIdForKey({ profile, seed: options.seed, scope }, profile.vendorPolicies[0].key)
      const firstGuideId = troubleshootingGuideIdForKey(
        { profile, seed: options.seed, scope },
        profile.troubleshootingGuides[0].key,
      )

      const [
        existingClaimIds,
        existingClaimNumbers,
        existingRegIds,
        existingPolicyIds,
        existingGuideIds,
      ] = await Promise.all([
        selectRowsByIds(db, 'warranty_claims', scope, [firstClaimId], { schema, includeDeleted: true }),
        countByColumnValues(db, 'warranty_claims', 'claim_number', scope, [firstClaimNumber], {
          schema,
          includeDeleted: true,
        }),
        selectRowsByIds(db, 'warranty_claim_registrations', scope, [firstRegistrationId], {
          schema,
          includeDeleted: true,
        }),
        selectRowsByIds(db, 'warranty_claim_vendor_policies', scope, [firstPolicyId], {
          schema,
          includeDeleted: true,
        }),
        selectRowsByIds(db, 'warranty_claim_troubleshooting_guides', scope, [firstGuideId], {
          schema,
          includeDeleted: true,
        }),
      ])

      const collisionGuard = checkFreshCollisionGuard({
        decisionKind: decision.kind,
        existingRowCount:
          existingClaimIds.length
          + existingClaimNumbers
          + existingRegIds.length
          + existingPolicyIds.length
          + existingGuideIds.length,
        conflictingKeys: [firstClaimNumber],
      })
      if (!collisionGuard.ok) {
        deps.writeError(`[warranty_claims:seed-perf] ${collisionGuard.message}`)
        return SEED_PERF_EXIT.usage
      }
    }

    try {
      linked = options.linkExisting
        ? await loadLinkedUpstreamData({
            db,
            em,
            scope,
            encryptionService,
            salesCatalogPath: options.salesCatalog,
            customersCatalogPath: options.customersCatalog,
            cwd,
          })
        : createSyntheticUpstreamData()
    } catch (error) {
      if (error instanceof LinkedUpstreamUsageError) {
        setupUsageError = errorMessage(error)
      }
      throw error
    }

    const currencyCodes = Array.from(new Set([
      ...profile.currencies.map((currency) => currency.code),
      ...linked.orders.flatMap((order) => order.currencyCode ? [order.currencyCode] : []),
    ])).sort((left, right) => left.localeCompare(right))
    const currencies = new Map(await Promise.all(currencyCodes.map(async (code) => [
      code,
      await resolveCurrency(container, { code, ...scope }),
    ] as const)))

    const setupResult = await em.transactional(async (setupEm) => {
      const setup = await ensurePerfSetup(setupEm, scope, owners, linked, now())
      const inputsChecksum = computeInputsChecksum({
        refs: setup.refs,
        encryptionEnabled,
        extra: {
          linkedMode: linked.mode,
          linkedFingerprint: linked.fingerprint,
          currencies: Array.from(currencies, ([code, currency]) => [code, currency.decimalPlaces]),
        },
      })
      const checksumGuard = checkInputsChecksumGuard({
        decisionKind: decision.kind,
        savedChecksum: decision.kind === 'resume' ? decision.state.inputsChecksum : undefined,
        currentChecksum: inputsChecksum,
        detail: 'dictionaries, owners, linked upstream pools, currencies, or encryption settings changed',
      })
      if (!checksumGuard.ok) {
        setupUsageError = checksumGuard.message
        throw new Error(checksumGuard.message)
      }
      return { ...setup, inputsChecksum }
    })

    ctx = {
      profile,
      tier: options.tier,
      seed: options.seed,
      anchor: parseAnchorDate(options.anchor),
      scale: options.scale,
      scope,
      primaryClaimCount,
      registrationCount,
      refs: setupResult.refs,
      linked,
      currencies,
    }

    encryptor = createRowEncryptor({
      service: encryptionService,
      em,
      scope,
      schema,
    })

    if (decision.kind === 'resume') {
      state = decision.state
      deps.writeLine(
        `[warranty_claims:seed-perf] resuming at refs=${state.progress.referenceSeeded}/1 registrations=${state.progress.nextRegistrationIndex}/${registrationCount} claims=${state.progress.nextClaimIndex}/${primaryClaimCount}`,
      )
    } else {
      const initialProgress: WarrantyClaimsSeedProgress = {
        referenceSeeded: 0,
        nextRegistrationIndex: 0,
        nextClaimIndex: 0,
      }
      const initialCounts = emptyManifestCounts()
      initialCounts.settings = setupResult.createdSettings
      initialCounts.sequences = setupResult.createdSequences
      state = createInitialSeedState({
        identity,
        initialProgress,
        initialCounts,
        baseline,
        inputsChecksum: setupResult.inputsChecksum,
        now: now(),
      })
      await writeSeedState(options.outDir, state)
    }
  } catch (error) {
    if (setupUsageError) {
      deps.writeError(`[warranty_claims:seed-perf] ${setupUsageError}`)
      return SEED_PERF_EXIT.usage
    }
    reportTelemetryError(error, {
      module: WARRANTY_CLAIMS_PERF_SUITE,
      code: 'warranty_claims.perf_seed_setup_failed',
    })
    deps.writeError(`[warranty_claims:seed-perf] setup failed: ${errorMessage(error)}`)
    return SEED_PERF_EXIT.resumable
  }

  // Phase 1: Reference tables (vendor policies + troubleshooting guides)
  if (state.progress.referenceSeeded < 1) {
    try {
      const refBatch = buildReferenceBatch(ctx)
      await insertReferenceBatch(db, encryptor, refBatch)
      state = advanceSeedState(state, {
        progress: { referenceSeeded: 1 },
        countDelta: referenceBatchCounts(refBatch),
        now: now(),
      })
      await writeSeedState(options.outDir, state)
    } catch (error) {
      reportTelemetryError(error, {
        module: WARRANTY_CLAIMS_PERF_SUITE,
        code: 'warranty_claims.perf_seed_reference_insert_failed',
      })
      deps.writeError(`[warranty_claims:seed-perf] reference insert failed: ${errorMessage(error)}`)
      deps.writeError('[warranty_claims:seed-perf] re-run the same command with --resume to continue from the checkpoint')
      return SEED_PERF_EXIT.resumable
    }
  }

  // Phase 2: Warranty registrations
  const regStartedAtMs = now().getTime()
  let processedRegs = 0
  try {
    for (const { start, end } of pendingBatchRanges(
      state.progress.nextRegistrationIndex,
      registrationCount,
      options.batch,
    )) {
      const batch = buildRegistrationBatch(ctx, start, end)
      await insertRegistrationBatch(db, encryptor, batch)
      state = advanceSeedState(state, {
        progress: { nextRegistrationIndex: end },
        countDelta: registrationBatchCounts(batch),
        now: now(),
      })
      await writeSeedState(options.outDir, state)
      processedRegs += end - start
      deps.writeLine(
        formatProgressLine({
          phase: 'registrations',
          done: end,
          total: registrationCount,
          counts: state.counts,
          elapsedMs: now().getTime() - regStartedAtMs,
          processedThisRun: processedRegs,
        }),
      )
    }
  } catch (error) {
    reportTelemetryError(error, {
      module: WARRANTY_CLAIMS_PERF_SUITE,
      code: 'warranty_claims.perf_seed_registration_insert_failed',
    })
    deps.writeError(
      `[warranty_claims:seed-perf] registration insert failed at index ${state.progress.nextRegistrationIndex}: ${errorMessage(error)}`,
    )
    deps.writeError('[warranty_claims:seed-perf] re-run the same command with --resume to continue from the checkpoint')
    return SEED_PERF_EXIT.resumable
  }

  // Phase 3: Primary claims (+ paired vendor_recovery claims, lines, events, SLA signals, return label ops)
  const claimStartedAtMs = now().getTime()
  let processedClaims = 0
  try {
    for (const { start, end } of pendingBatchRanges(
      state.progress.nextClaimIndex,
      primaryClaimCount,
      options.batch,
    )) {
      const batch = buildClaimBatch(ctx, start, end)
      await insertClaimBatch(db, encryptor, batch)
      state = advanceSeedState(state, {
        progress: { nextClaimIndex: end },
        countDelta: claimBatchCounts(batch),
        now: now(),
      })
      await writeSeedState(options.outDir, state)
      processedClaims += end - start
      deps.writeLine(
        formatProgressLine({
          phase: 'claims',
          done: end,
          total: primaryClaimCount,
          counts: state.counts,
          elapsedMs: now().getTime() - claimStartedAtMs,
          processedThisRun: processedClaims,
        }),
      )
    }
    if (!state.insertFinishedAt) {
      state = markInsertFinished(state, now())
      await writeSeedState(options.outDir, state)
    }
  } catch (error) {
    reportTelemetryError(error, {
      module: WARRANTY_CLAIMS_PERF_SUITE,
      code: 'warranty_claims.perf_seed_claim_insert_failed',
    })
    deps.writeError(
      `[warranty_claims:seed-perf] claim insert failed at index ${state.progress.nextClaimIndex}: ${errorMessage(error)}`,
    )
    deps.writeError('[warranty_claims:seed-perf] re-run the same command with --resume to continue from the checkpoint')
    return SEED_PERF_EXIT.resumable
  }

  for (const column of encryptor.droppedColumns()) {
    deps.writeLine(
      `[warranty_claims:seed-perf] warning: encryption produced column ${column} that does not exist in the table; it was not written`,
    )
  }

  try {
    const manifest = buildManifest(ctx, state.counts, { startedAt: state.startedAt, finishedAt: now() })
    await writeManifest(options.outDir, manifest)
    await writeCatalog(options.outDir, buildCatalog(ctx))
    deps.writeLine(`[warranty_claims:seed-perf] wrote manifest.json and catalog.json to ${options.outDir}`)
  } catch (error) {
    reportTelemetryError(error, {
      module: WARRANTY_CLAIMS_PERF_SUITE,
      code: 'warranty_claims.perf_seed_output_failed',
    })
    deps.writeError(`[warranty_claims:seed-perf] writing manifest/catalog failed: ${errorMessage(error)}`)
    return SEED_PERF_EXIT.resumable
  }

  let result: Awaited<ReturnType<typeof verifySeed>>
  try {
    result = await verifySeed({
      ctx,
      db,
      em: em.fork(),
      service: encryptionService,
      schema,
      expected: state.counts,
      baseline: state.baseline,
    })
  } catch (error) {
    reportTelemetryError(error, {
      module: WARRANTY_CLAIMS_PERF_SUITE,
      code: 'warranty_claims.perf_seed_verification_failed',
    })
    deps.writeError(`[warranty_claims:seed-perf] verification could not run: ${errorMessage(error)}`)
    return SEED_PERF_EXIT.verifyFailed
  }

  if (!result.ok) {
    deps.writeError(`[warranty_claims:seed-perf] verification failed (${result.failures.length} problems):`)
    for (const failure of result.failures.slice(0, 50)) {
      deps.writeError(`[warranty_claims:seed-perf]   ${failure}`)
    }
    return SEED_PERF_EXIT.verifyFailed
  }

  deps.writeLine(
    `[warranty_claims:seed-perf] verification passed (${result.checked.counts} table counts, ${result.checked.rows} sampled rows)`,
  )
  deps.writeLine(
    `[warranty_claims:seed-perf] next: yarn mercato search reindex --tenant ${scope.tenantId} --org ${scope.organizationId} --force`,
  )
  deps.writeLine(
    `[warranty_claims:seed-perf] then: yarn mercato query_index reindex --tenant ${scope.tenantId} --force`,
  )
  return SEED_PERF_EXIT.ok
}
