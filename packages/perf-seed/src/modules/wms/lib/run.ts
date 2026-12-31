import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import { SEED_PERF_EXIT, type PerfSeedDatabase, type PerfSeedDb, type SeedScope } from '@open-mercato/shared/lib/perfSeed'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { buildWmsCatalog, buildWmsManifest } from './catalog'
import { createWmsRowEncryptor, resolveWmsEncryptionService, type WmsRowEncryptor } from './encryption'
import {
  buildAsnRows,
  buildAssignmentRows,
  buildBalanceRows,
  buildLocationRows,
  buildLotRows,
  buildMovementRows,
  buildProfileRows,
  buildPutawayTaskRows,
  buildReceivingLineRows,
  buildReservationRows,
  buildWarehouseRows,
  buildWmsDatasetPlan,
  buildZoneRows,
  type WmsDatasetPlan,
} from './generator'
import { insertWmsRows, inspectWmsTableSchemas, withWmsPerfSeedLock } from './insert'
import { checkLinkedSecondaryCollisions, loadWmsLinkedPools } from './links'
import {
  parseAnchorDate,
  parseWmsSeedPerfOptions,
  readOwnersFile,
  WMS_SEED_PERF_USAGE,
  type WmsSeedPerfOptions,
} from './options'
import { resolveWmsTargets, WMS_PERF_PROFILE_DEFS, type WmsPerfProfile } from './profile'
import {
  captureWmsTableCounts,
  checkWmsScopeAndCollisionGuards,
  ensureWmsUnitDictionary,
  hasExistingPrimaryWarehouse,
  resolveValidatedOwners,
  validateOrganizationScope,
} from './setup'
import {
  advanceSeedState,
  checkInputsChecksumGuard,
  computeWmsInputsChecksum,
  createInitialWmsSeedState,
  decideWmsResume,
  markInsertFinished,
  pendingBatchRanges,
  readWmsSeedState,
  resolveResumeAnchor,
  writeCatalog,
  writeManifest,
  writeSeedState,
} from './state'
import {
  WMS_SEED_SUITE,
  WMS_SEED_TABLES,
  type WmsCatalogInputFlags,
  type WmsLinkedPools,
  type WmsManifestCounts,
  type WmsReferenceMode,
  type WmsSeedIdentity,
  type WmsSeedPhase,
  type WmsSeedState,
  type WmsSeedTable,
} from './types'
import { verifyWmsSeed } from './verify'

export { SEED_PERF_EXIT }

export type WmsPerfSeedDeps = {
  createContainer: () => Promise<AppContainer>
  writeLine: (line: string) => void
  writeError: (line: string) => void
  now?: () => Date
  cwd?: string
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function buildIdentity(options: WmsSeedPerfOptions, referenceMode: WmsReferenceMode): WmsSeedIdentity {
  return {
    suite: WMS_SEED_SUITE,
    profile: options.profile,
    tier: options.tier,
    seed: options.seed,
    anchor: options.anchor,
    scale: options.scale,
    tenantId: options.tenantId,
    organizationId: options.organizationId,
    referenceMode,
  }
}

async function runDryRun(
  options: WmsSeedPerfOptions,
  profile: WmsPerfProfile,
  deps: WmsPerfSeedDeps,
): Promise<number> {
  const scope: SeedScope = { tenantId: options.tenantId, organizationId: options.organizationId }
  const owners = options.ownersFile ? await readOwnersFile(options.ownersFile) : []
  let linkedPools: WmsLinkedPools | null = null
  let referenceMode: WmsReferenceMode = options.linkExisting ? 'linked' : 'standalone'

  if (options.linkExisting) {
    // Attempt read-only DB + catalog pool resolution when DB is available; fall back to standalone counts if unavailable
    let container: AppContainer | null = null
    try {
      container = await deps.createContainer()
      const em = (container.resolve('em') as EntityManager).fork()
      const db = em.getKysely<PerfSeedDatabase>()
      const loaded = await loadWmsLinkedPools({
        db,
        scope,
        catalogCatalogPath: options.catalogCatalog,
        salesCatalogPath: options.salesCatalog,
        customersCatalogPath: options.customersCatalog,
        cwd: deps.cwd,
      })
      if (!loaded.ok) {
        deps.writeError(`[wms:seed-perf] ${loaded.message}`)
        return SEED_PERF_EXIT.usage
      }
      linkedPools = loaded.linkedPools
    } catch (error) {
      reportTelemetryError(error, { module: 'wms', code: 'wms.perf_seed_dry_run_link_fallback' })
      referenceMode = 'standalone'
      linkedPools = null
      deps.writeLine('[wms:seed-perf] dry run: database unavailable for --link-existing lookup; showing standalone target counts')
    } finally {
      await container?.dispose?.()
    }
  }

  const plan = buildWmsDatasetPlan({
    profile,
    tier: options.tier,
    seed: options.seed,
    anchor: parseAnchorDate(options.anchor),
    scale: options.scale,
    scope,
    owners,
    referenceMode,
    linkedPools,
  })

  deps.writeLine(
    `[wms:seed-perf] dry run: profile=${options.profile} tier=${options.tier} scale=${options.scale} seed=${options.seed} anchor=${options.anchor} mode=${referenceMode}`,
  )
  for (const table of WMS_SEED_TABLES) {
    deps.writeLine(`[wms:seed-perf]   ${table}: ${plan.counts[table]}`)
  }
  return SEED_PERF_EXIT.ok
}

async function insertEncryptedTableBatch(input: {
  db: PerfSeedDb
  encryptor: WmsRowEncryptor
  table: WmsSeedTable
  rows: ReturnType<typeof buildWarehouseRows>
}): Promise<void> {
  if (input.rows.length === 0) return
  const encrypted = await input.encryptor.encryptTableRows(input.table, input.rows)
  await input.db.transaction().execute(async (trx) => {
    await insertWmsRows(trx, input.table, encrypted)
  })
}

export async function runWmsPerfSeed(
  argv: readonly string[],
  deps: WmsPerfSeedDeps,
): Promise<number> {
  const now = deps.now ?? (() => new Date())
  const cwd = deps.cwd ?? process.cwd()
  const parsed = parseWmsSeedPerfOptions(argv, now(), cwd)
  if (!parsed.ok) {
    deps.writeError(`[wms:seed-perf] ${parsed.message}`)
    deps.writeError(WMS_SEED_PERF_USAGE)
    return SEED_PERF_EXIT.usage
  }

  const options = parsed.options
  const profile = WMS_PERF_PROFILE_DEFS[options.profile]

  try {
    parseAnchorDate(options.anchor)
  } catch {
    deps.writeError(`[wms:seed-perf] --anchor: invalid date ${options.anchor}`)
    return SEED_PERF_EXIT.usage
  }

  if (options.dryRun) {
    try {
      return await runDryRun(options, profile, deps)
    } catch (error) {
      reportTelemetryError(error, { module: 'wms', code: 'wms.perf_seed_dry_run_failed' })
      deps.writeError(`[wms:seed-perf] dry run failed: ${errorMessage(error)}`)
      return SEED_PERF_EXIT.usage
    }
  }

  let providedOwners: string[] | null = null
  if (options.ownersFile) {
    try {
      providedOwners = await readOwnersFile(options.ownersFile)
    } catch (error) {
      deps.writeError(`[wms:seed-perf] cannot read --owners-file: ${errorMessage(error)}`)
      return SEED_PERF_EXIT.usage
    }
  }

  try {
    await readWmsSeedState(options.outDir)
  } catch (error) {
    deps.writeError(`[wms:seed-perf] cannot read seed state: ${errorMessage(error)}`)
    return SEED_PERF_EXIT.usage
  }

  const scope: SeedScope = { tenantId: options.tenantId, organizationId: options.organizationId }
  const container = await deps.createContainer()
  try {
    const em = (container.resolve('em') as EntityManager).fork()
    const db = em.getKysely<PerfSeedDatabase>()

    const orgError = await validateOrganizationScope(db, scope)
    if (orgError) {
      deps.writeError(`[wms:seed-perf] ${orgError}`)
      return SEED_PERF_EXIT.usage
    }

    const ownerResolution = await resolveValidatedOwners(db, scope, providedOwners)
    if (!ownerResolution.ok) {
      deps.writeError(`[wms:seed-perf] ${ownerResolution.message}`)
      return SEED_PERF_EXIT.usage
    }

    const exit = await withWmsPerfSeedLock(db, scope, options.outDir, () =>
      runLockedDatabaseSeed({
        options,
        profile,
        owners: ownerResolution.owners,
        em,
        db,
        encryptionService: resolveWmsEncryptionService(container, em),
        deps,
        now,
        cwd,
      }),
    )

    if (exit !== null) return exit
    deps.writeError(
      '[wms:seed-perf] Another seed run is using this scope or output directory. Retry after it completes.',
    )
    return SEED_PERF_EXIT.resumable
  } finally {
    await container.dispose?.()
  }
}

async function runLockedDatabaseSeed(input: {
  options: WmsSeedPerfOptions
  profile: WmsPerfProfile
  owners: string[]
  em: EntityManager
  db: PerfSeedDb
  encryptionService: ReturnType<typeof resolveWmsEncryptionService>
  deps: WmsPerfSeedDeps
  now: () => Date
  cwd: string
}): Promise<number> {
  const { profile, owners, em, db, encryptionService, deps, now, cwd } = input
  let { options } = input
  const scope: SeedScope = { tenantId: options.tenantId, organizationId: options.organizationId }
  const referenceMode: WmsReferenceMode = options.linkExisting ? 'linked' : 'standalone'
  const catalogInputs: WmsCatalogInputFlags = {
    catalog: Boolean(options.catalogCatalog),
    sales: Boolean(options.salesCatalog),
    customers: Boolean(options.customersCatalog),
  }

  let existingState: WmsSeedState | null
  try {
    existingState = await readWmsSeedState(options.outDir)
  } catch (error) {
    deps.writeError(`[wms:seed-perf] cannot read seed state: ${errorMessage(error)}`)
    return SEED_PERF_EXIT.usage
  }

  const resolvedAnchor = resolveResumeAnchor(existingState, {
    resume: options.resume,
    anchor: options.anchor,
    anchorProvided: options.anchorProvided,
  })
  options = { ...options, anchor: resolvedAnchor }
  const identity = buildIdentity(options, referenceMode)
  const decision = decideWmsResume(existingState, identity, options.resume)
  if (decision.kind === 'error') {
    deps.writeError(`[wms:seed-perf] ${decision.message}`)
    return SEED_PERF_EXIT.usage
  }
  if (decision.kind === 'fresh' && decision.notice) {
    deps.writeLine(`[wms:seed-perf] ${decision.notice}`)
  }

  const encryptionEnabled = isTenantDataEncryptionEnabled()
  if (encryptionEnabled && !encryptionService) {
    deps.writeError('[wms:seed-perf] tenant data encryption is enabled but TenantDataEncryptionService is unavailable')
    return SEED_PERF_EXIT.resumable
  }

  const schema = await inspectWmsTableSchemas(db)
  const baseline = decision.kind === 'resume'
    ? decision.state.baseline
    : await captureWmsTableCounts(db, scope, schema)

  const plannedWarehouseCount = resolveWmsTargets(profile, options.tier, options.scale).warehouses
  const scopeCollisionGuard = await checkWmsScopeAndCollisionGuards({
    db,
    scope,
    profile,
    seed: options.seed,
    decisionKind: decision.kind,
    allowNonEmpty: options.allowNonEmpty,
    baseline,
    plannedWarehouseCount,
    schema,
  })
  if (!scopeCollisionGuard.ok) {
    deps.writeError(`[wms:seed-perf] ${scopeCollisionGuard.message}`)
    return SEED_PERF_EXIT.usage
  }

  let linkedPools: WmsLinkedPools | null = null
  if (options.linkExisting) {
    const loaded = await loadWmsLinkedPools({
      db,
      scope,
      catalogCatalogPath: options.catalogCatalog,
      salesCatalogPath: options.salesCatalog,
      customersCatalogPath: options.customersCatalog,
      cwd,
    })
    if (!loaded.ok) {
      deps.writeError(`[wms:seed-perf] ${loaded.message}`)
      return SEED_PERF_EXIT.usage
    }
    linkedPools = loaded.linkedPools
  }

  // On resume, infer whether original run suppressed primary warehouse via baseline warehouse count
  // and verify via inputsChecksum (which hashes hasExistingPrimaryWarehouse directly!)
  let existingPrimary = decision.kind === 'fresh'
    ? await hasExistingPrimaryWarehouse(db, scope)
    : false

  if (decision.kind === 'resume') {
    // Check which boolean matches the saved inputsChecksum so resumed runs reproduce identical primary flag
    const checksumWithFalse = computeWmsInputsChecksum({
      owners,
      encryptionEnabled,
      hasExistingPrimaryWarehouse: false,
      referenceMode,
      catalogInputs,
      linkedPools: linkedPools?.pools ?? null,
    })
    const checksumWithTrue = computeWmsInputsChecksum({
      owners,
      encryptionEnabled,
      hasExistingPrimaryWarehouse: true,
      referenceMode,
      catalogInputs,
      linkedPools: linkedPools?.pools ?? null,
    })
    if (decision.state.inputsChecksum === checksumWithTrue) {
      existingPrimary = true
    } else if (decision.state.inputsChecksum === checksumWithFalse) {
      existingPrimary = false
    } else {
      const guard = checkInputsChecksumGuard({
        decisionKind: 'resume',
        savedChecksum: decision.state.inputsChecksum,
        currentChecksum: checksumWithFalse,
        detail: 'owners, encryption settings, primary warehouse flag, or linked reference pools',
      })
      deps.writeError(`[wms:seed-perf] ${guard.ok ? 'Checkpoint inputs mismatch' : guard.message}`)
      return SEED_PERF_EXIT.usage
    }
  }

  const inputsChecksum = computeWmsInputsChecksum({
    owners,
    encryptionEnabled,
    hasExistingPrimaryWarehouse: existingPrimary,
    referenceMode,
    catalogInputs,
    linkedPools: linkedPools?.pools ?? null,
  })

  const plan = buildWmsDatasetPlan({
    profile,
    tier: options.tier,
    seed: options.seed,
    anchor: parseAnchorDate(options.anchor),
    scale: options.scale,
    scope,
    owners,
    referenceMode,
    linkedPools,
    hasExistingPrimaryWarehouse: existingPrimary,
  })

  // Validate progress limits against generated plan on resume
  const phaseLimits: Record<WmsSeedPhase, number> = {
    topology: plan.locations.length,
    profiles: plan.profiles.length,
    lots: plan.lots.length,
    asns: plan.asns.length,
    putaway: plan.putawayTasks.length,
    movements: plan.movements.length,
    balances: plan.buckets.length,
    reservations: plan.reservations.length,
    assignments: plan.assignments.length,
  }
  if (decision.kind === 'resume') {
    const resumeCheck = decideWmsResume(decision.state, identity, true, phaseLimits)
    if (resumeCheck.kind === 'error') {
      deps.writeError(`[wms:seed-perf] ${resumeCheck.message}`)
      return SEED_PERF_EXIT.usage
    }
  }

  // Fresh run with --allow-non-empty --link-existing: pre-check secondary unique indexes
  if (decision.kind === 'fresh' && options.allowNonEmpty && options.linkExisting) {
    const productIds = plan.profiles
      .filter((p) => p.catalogVariantId === null)
      .map((p) => p.catalogProductId)
    const variantIds = plan.profiles
      .filter((p): p is typeof p & { catalogVariantId: string } => p.catalogVariantId !== null)
      .map((p) => p.catalogVariantId)
    const salesOrderIds = plan.assignments.map((a) => a.salesOrderId)
    const secondaryGuard = await checkLinkedSecondaryCollisions({
      db,
      scope,
      productIds,
      variantIds,
      salesOrderIds,
    })
    if (!secondaryGuard.ok) {
      deps.writeError(`[wms:seed-perf] ${secondaryGuard.message}`)
      return SEED_PERF_EXIT.usage
    }
  }

  deps.writeLine(
    `[wms:seed-perf] profile=${options.profile} tier=${options.tier} scale=${options.scale} mode=${referenceMode} seed=${options.seed} anchor=${options.anchor} encryption=${encryptionEnabled ? 'on' : 'off'} out=${options.outDir}`,
  )

  try {
    await ensureWmsUnitDictionary(db, scope, now())
  } catch (error) {
    reportTelemetryError(error, { module: 'wms', code: 'wms.perf_seed_uom_setup_failed' })
    deps.writeError(`[wms:seed-perf] UoM dictionary setup failed: ${errorMessage(error)}`)
    return SEED_PERF_EXIT.resumable
  }

  const encryptor = createWmsRowEncryptor({
    service: encryptionService,
    em,
    scope,
    schema,
  })

  let state: WmsSeedState
  if (decision.kind === 'resume') {
    state = decision.state
    deps.writeLine(
      `[wms:seed-perf] resuming from checkpoint (topology=${state.progress.topology}/${phaseLimits.topology}, movements=${state.progress.movements}/${phaseLimits.movements}, balances=${state.progress.balances}/${phaseLimits.balances})`,
    )
  } else {
    state = createInitialWmsSeedState({
      identity,
      baseline,
      inputsChecksum,
      now: now(),
    })
    await writeSeedState(options.outDir, state)
  }

  try {
    state = await executeSeedPhases({
      plan,
      db,
      encryptor,
      state,
      batchSize: options.batch,
      outDir: options.outDir,
      now,
      deps,
    })
    state = markInsertFinished(state, now())
    await writeSeedState(options.outDir, state)
  } catch (error) {
    reportTelemetryError(error, { module: 'wms', code: 'wms.perf_seed_insert_failed' })
    deps.writeError(`[wms:seed-perf] insert failed: ${errorMessage(error)}`)
    deps.writeError('[wms:seed-perf] re-run the same command with --resume to continue from the checkpoint')
    return SEED_PERF_EXIT.resumable
  }

  for (const column of encryptor.droppedColumns()) {
    deps.writeLine(
      `[wms:seed-perf] warning: encryption produced column ${column} that does not exist in the table; it was not written`,
    )
  }

  try {
    const manifest = buildWmsManifest(plan, state.counts, { startedAt: state.startedAt, finishedAt: now() }, linkedPools?.pools ?? null)
    const catalog = buildWmsCatalog(plan)
    await writeManifest(options.outDir, manifest)
    await writeCatalog(options.outDir, catalog)
    deps.writeLine(`[wms:seed-perf] wrote manifest.json and catalog.json to ${options.outDir}`)
  } catch (error) {
    reportTelemetryError(error, { module: 'wms', code: 'wms.perf_seed_output_failed' })
    deps.writeError(`[wms:seed-perf] writing manifest/catalog failed: ${errorMessage(error)}`)
    return SEED_PERF_EXIT.resumable
  }

  let verifyResult: Awaited<ReturnType<typeof verifyWmsSeed>>
  try {
    verifyResult = await verifyWmsSeed({
      plan,
      db,
      em: em.fork(),
      service: encryptionService,
      expected: state.counts,
      baseline: state.baseline,
      schema,
    })
  } catch (error) {
    reportTelemetryError(error, { module: 'wms', code: 'wms.perf_seed_verification_failed' })
    deps.writeError(`[wms:seed-perf] verification could not run: ${errorMessage(error)}`)
    return SEED_PERF_EXIT.verifyFailed
  }

  if (!verifyResult.ok) {
    deps.writeError(`[wms:seed-perf] verification failed (${verifyResult.failures.length} problems):`)
    for (const failure of verifyResult.failures.slice(0, 50)) {
      deps.writeError(`[wms:seed-perf]   ${failure}`)
    }
    return SEED_PERF_EXIT.verifyFailed
  }

  deps.writeLine(
    `[wms:seed-perf] verification passed (${verifyResult.checked.counts} table counts, mode=${verifyResult.checked.reconciliationMode}, reconcilerChecks=${verifyResult.checked.reconcilerChecks}, encryptedRows=${verifyResult.checked.encryptedRows})`,
  )
  deps.writeLine(
    `[wms:seed-perf] next: yarn mercato search reindex --tenant ${scope.tenantId} --org ${scope.organizationId} --force`,
  )
  deps.writeLine(
    `[wms:seed-perf] then: yarn mercato query_index reindex --tenant ${scope.tenantId} --force`,
  )
  return SEED_PERF_EXIT.ok
}

async function executeSeedPhases(input: {
  plan: WmsDatasetPlan
  db: PerfSeedDb
  encryptor: WmsRowEncryptor
  state: WmsSeedState
  batchSize: number
  outDir: string
  now: () => Date
  deps: WmsPerfSeedDeps
}): Promise<WmsSeedState> {
  const { plan, db, encryptor, batchSize, outDir, now, deps } = input
  let state = input.state

  // Phase 1: topology (warehouses + zones first, then locations parent-first in batches)
  if (state.progress.topology < plan.locations.length) {
    if (
      state.progress.topology === 0
      && (state.counts.wms_warehouses < plan.warehouses.length
        || state.counts.wms_warehouse_zones < plan.zones.length)
    ) {
      const whRows = buildWarehouseRows(plan)
      const zoneRows = buildZoneRows(plan)
      const encWh = await encryptor.encryptTableRows('wms_warehouses', whRows)
      const encZones = await encryptor.encryptTableRows('wms_warehouse_zones', zoneRows)
      await db.transaction().execute(async (trx) => {
        await insertWmsRows(trx, 'wms_warehouses', encWh)
        await insertWmsRows(trx, 'wms_warehouse_zones', encZones)
      })
      state = advanceSeedState(state, {
        countDelta: {
          wms_warehouses: whRows.length - state.counts.wms_warehouses,
          wms_warehouse_zones: zoneRows.length - state.counts.wms_warehouse_zones,
        },
        now: now(),
      })
      await writeSeedState(outDir, state)
    }

    for (const { start, end } of pendingBatchRanges(state.progress.topology, plan.locations.length, batchSize)) {
      const locRows = buildLocationRows(plan, start, end)
      await insertEncryptedTableBatch({ db, encryptor, table: 'wms_warehouse_locations', rows: locRows })
      state = advanceSeedState(state, {
        progress: { topology: end },
        countDelta: { wms_warehouse_locations: locRows.length },
        now: now(),
      })
      await writeSeedState(outDir, state)
    }
    deps.writeLine(
      `[wms:seed-perf] topology complete (warehouses=${plan.warehouses.length}, zones=${plan.zones.length}, locations=${plan.locations.length})`,
    )
  }

  // Phase 2: profiles
  for (const { start, end } of pendingBatchRanges(state.progress.profiles, plan.profiles.length, batchSize)) {
    const rows = buildProfileRows(plan, start, end)
    await insertEncryptedTableBatch({ db, encryptor, table: 'wms_product_inventory_profiles', rows })
    state = advanceSeedState(state, {
      progress: { profiles: end },
      countDelta: { wms_product_inventory_profiles: rows.length },
      now: now(),
    })
    await writeSeedState(outDir, state)
  }

  // Phase 3: lots
  for (const { start, end } of pendingBatchRanges(state.progress.lots, plan.lots.length, batchSize)) {
    const rows = buildLotRows(plan, start, end)
    await insertEncryptedTableBatch({ db, encryptor, table: 'wms_inventory_lots', rows })
    state = advanceSeedState(state, {
      progress: { lots: end },
      countDelta: { wms_inventory_lots: rows.length },
      now: now(),
    })
    await writeSeedState(outDir, state)
  }

  // Phase 4: ASNs + their receiving lines (batched by ASN index so parent ASN always commits with its lines)
  if (state.progress.asns < plan.asns.length) {
    const linesByAsn = new Map<number, number[]>()
    for (const line of plan.receivingLines) {
      const list = linesByAsn.get(line.asnIndex)
      if (list) list.push(line.index)
      else linesByAsn.set(line.asnIndex, [line.index])
    }

    for (const { start, end } of pendingBatchRanges(state.progress.asns, plan.asns.length, batchSize)) {
      const asnRows = buildAsnRows(plan, start, end)
      const lineIndices: number[] = []
      for (let a = start; a < end; a += 1) {
        const list = linesByAsn.get(a)
        if (list) lineIndices.push(...list)
      }
      const lineRows = lineIndices.length > 0
        ? lineIndices.flatMap((idx) => buildReceivingLineRows(plan, idx, idx + 1))
        : []

      const encAsns = await encryptor.encryptTableRows('wms_asns', asnRows)
      const encLines = await encryptor.encryptTableRows('wms_receiving_lines', lineRows)
      await db.transaction().execute(async (trx) => {
        await insertWmsRows(trx, 'wms_asns', encAsns)
        await insertWmsRows(trx, 'wms_receiving_lines', encLines)
      })
      state = advanceSeedState(state, {
        progress: { asns: end },
        countDelta: {
          wms_asns: asnRows.length,
          wms_receiving_lines: lineRows.length,
        },
        now: now(),
      })
      await writeSeedState(outDir, state)
    }
  }

  // Phase 5: putaway tasks
  for (const { start, end } of pendingBatchRanges(state.progress.putaway, plan.putawayTasks.length, batchSize)) {
    const rows = buildPutawayTaskRows(plan, start, end)
    await insertEncryptedTableBatch({ db, encryptor, table: 'wms_putaway_tasks', rows })
    state = advanceSeedState(state, {
      progress: { putaway: end },
      countDelta: { wms_putaway_tasks: rows.length },
      now: now(),
    })
    await writeSeedState(outDir, state)
  }

  // Phase 6: movements
  for (const { start, end } of pendingBatchRanges(state.progress.movements, plan.movements.length, batchSize)) {
    const rows = buildMovementRows(plan, start, end)
    await insertEncryptedTableBatch({ db, encryptor, table: 'wms_inventory_movements', rows })
    state = advanceSeedState(state, {
      progress: { movements: end },
      countDelta: { wms_inventory_movements: rows.length },
      now: now(),
    })
    await writeSeedState(outDir, state)
  }

  // Phase 7: balances
  for (const { start, end } of pendingBatchRanges(state.progress.balances, plan.buckets.length, batchSize)) {
    const rows = buildBalanceRows(plan, start, end)
    await insertEncryptedTableBatch({ db, encryptor, table: 'wms_inventory_balances', rows })
    state = advanceSeedState(state, {
      progress: { balances: end },
      countDelta: { wms_inventory_balances: rows.length },
      now: now(),
    })
    await writeSeedState(outDir, state)
  }

  // Phase 8: reservations
  for (const { start, end } of pendingBatchRanges(state.progress.reservations, plan.reservations.length, batchSize)) {
    const rows = buildReservationRows(plan, start, end)
    await insertEncryptedTableBatch({ db, encryptor, table: 'wms_inventory_reservations', rows })
    state = advanceSeedState(state, {
      progress: { reservations: end },
      countDelta: { wms_inventory_reservations: rows.length },
      now: now(),
    })
    await writeSeedState(outDir, state)
  }

  // Phase 9: sales order warehouse assignments
  for (const { start, end } of pendingBatchRanges(state.progress.assignments, plan.assignments.length, batchSize)) {
    const rows = buildAssignmentRows(plan, start, end)
    await insertEncryptedTableBatch({ db, encryptor, table: 'wms_sales_order_warehouse_assignments', rows })
    state = advanceSeedState(state, {
      progress: { assignments: end },
      countDelta: { wms_sales_order_warehouse_assignments: rows.length },
      now: now(),
    })
    await writeSeedState(outDir, state)
  }

  return state
}
