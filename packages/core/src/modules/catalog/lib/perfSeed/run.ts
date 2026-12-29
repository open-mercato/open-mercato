import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import {
  countByColumnValues,
  insertRows,
  inspectTableSchemas,
  SEED_PERF_EXIT,
  withPerfSeedLock,
  type PerfSeedDatabase,
  type PerfSeedDb,
  type TableSchemaInfo,
} from '@open-mercato/shared/lib/perfSeed'
import { buildCatalog, buildManifest } from './catalog'
import { createRowEncryptor, resolvePerfEncryptionService, type RowEncryptor } from './encryption'
import {
  buildProductBatch,
  buildServiceBatch,
  ENCRYPTION_ENTITY_BY_TABLE,
  idNamespace,
  parseAnchorDate,
  productSku,
  resolveProductCount,
  resolveServiceCount,
  seedRecordId,
  type GeneratedProductBatch,
} from './generator'
import { parseSeedPerfOptions, SEED_PERF_USAGE, type SeedPerfOptions } from './options'
import { PERF_PROFILES, type PerfProfile } from './profile'
import {
  buildChannelIds,
  buildPlaceholderRefs,
  ensurePerfCategories,
  ensurePerfOptionSchemas,
  ensurePerfPriceKinds,
  ensurePerfTags,
  validatePerfSeedScope,
} from './setup'
import {
  advanceProductState,
  advanceServiceState,
  checkFreshCollisionGuard,
  checkInputsChecksumGuard,
  checkNonEmptyGuard,
  computeInputsChecksum,
  createInitialState,
  decideResume,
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
  ALL_CATALOG_SEED_TABLES,
  emptyManifestCounts,
  PRODUCT_BATCH_TABLES,
  type GeneratorContext,
  type ManifestCounts,
  type SeedScope,
} from './types'
import { captureTableCounts, verifySeed } from './verify'

export { SEED_PERF_EXIT }

export type PerfSeedDeps = {
  createContainer: () => Promise<AppContainer>
  seedUnits: (em: EntityManager, scope: SeedScope) => Promise<void>
  writeLine: (line: string) => void
  writeError: (line: string) => void
  now?: () => Date
  cwd?: string
}

export function productBatchCounts(batch: GeneratedProductBatch): Partial<ManifestCounts> {
  const { rows } = batch
  return {
    products: rows.catalog_products.length,
    variants: rows.catalog_product_variants.length,
    prices: rows.catalog_product_variant_prices.length,
    priceHistory: rows.catalog_price_history_entries.length,
    categoryAssignments: rows.catalog_product_category_assignments.length,
    tagAssignments: rows.catalog_product_tag_assignments.length,
    offers: rows.catalog_product_offers.length,
    unitConversions: rows.catalog_product_unit_conversions.length,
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
    `[catalog:seed-perf] products ${input.done}/${input.total} (${percent}%)`,
    `variants ${input.counts.variants}`,
    `prices ${input.counts.prices}`,
    `history ${input.counts.priceHistory}`,
    `${rate.toFixed(0)} products/s`,
    `eta ${formatDuration(remaining)}`,
  ].join(' | ')
}

function identityFor(options: SeedPerfOptions, anchor: string, productCount: number, serviceCount: number): SeedIdentity {
  return {
    suite: 'catalog',
    profile: options.profile,
    tier: options.tier,
    seed: options.seed,
    anchor,
    scale: options.scale,
    tenantId: options.tenantId,
    organizationId: options.organizationId,
    productCount,
    serviceCount,
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function runDryRun(options: SeedPerfOptions, profile: PerfProfile, deps: PerfSeedDeps): number {
  const scope: SeedScope = { tenantId: options.tenantId, organizationId: options.organizationId }
  const namespace = idNamespace({ profile, seed: options.seed, scope })
  const productCount = resolveProductCount(profile, options.tier, options.scale)
  const serviceCount = resolveServiceCount(profile, productCount)
  const refs = buildPlaceholderRefs(namespace, profile)
  const ctx: GeneratorContext = {
    profile,
    tier: options.tier,
    seed: options.seed,
    anchor: parseAnchorDate(options.anchor),
    scale: options.scale,
    scope,
    productCount,
    serviceCount,
    refs,
  }
  let counts = emptyManifestCounts()
  counts.categories = refs.categories.length
  counts.tags = refs.tags.length
  counts.optionSchemas = refs.optionSchemas.length
  counts.services = serviceCount
  for (let start = 0; start < productCount; start += options.batch) {
    const batch = buildProductBatch(ctx, start, start + options.batch)
    const delta = productBatchCounts(batch)
    const next = { ...counts }
    for (const [key, value] of Object.entries(delta) as Array<[keyof ManifestCounts, number]>) next[key] += value
    counts = next
  }
  deps.writeLine(
    `[catalog:seed-perf] dry run: profile=${options.profile} tier=${options.tier} scale=${options.scale} seed=${options.seed} anchor=${options.anchor}`,
  )
  for (const [key, value] of Object.entries(counts)) deps.writeLine(`[catalog:seed-perf]   ${key}: ${value}`)
  return SEED_PERF_EXIT.ok
}

async function insertProductBatch(db: PerfSeedDb, encryptor: RowEncryptor, batch: GeneratedProductBatch): Promise<void> {
  const encrypted = new Map<string, Awaited<ReturnType<RowEncryptor['encryptRows']>>>()
  for (const table of PRODUCT_BATCH_TABLES) {
    encrypted.set(table, await encryptor.encryptRows(ENCRYPTION_ENTITY_BY_TABLE[table], table, batch.rows[table]))
  }
  await db.transaction().execute(async (trx) => {
    for (const table of PRODUCT_BATCH_TABLES) {
      await insertRows(trx, table, encrypted.get(table) ?? [])
    }
  })
}

async function insertServiceBatch(db: PerfSeedDb, encryptor: RowEncryptor, rows: ReturnType<typeof buildServiceBatch>): Promise<void> {
  const encrypted = await encryptor.encryptRows(ENCRYPTION_ENTITY_BY_TABLE.catalog_services, 'catalog_services', rows)
  await db.transaction().execute(async (trx) => {
    await insertRows(trx, 'catalog_services', encrypted)
  })
}

export async function runPerfSeed(argv: readonly string[], deps: PerfSeedDeps): Promise<number> {
  const now = deps.now ?? (() => new Date())
  const parsed = parseSeedPerfOptions(argv, now(), deps.cwd ?? process.cwd())
  if (!parsed.ok) {
    deps.writeError(`[catalog:seed-perf] ${parsed.message}`)
    deps.writeError(SEED_PERF_USAGE)
    return SEED_PERF_EXIT.usage
  }
  const options = parsed.options
  const profile = PERF_PROFILES[options.profile]

  if (options.dryRun) {
    try {
      return runDryRun(options, profile, deps)
    } catch (error) {
      deps.writeError(`[catalog:seed-perf] dry run failed: ${errorMessage(error)}`)
      return SEED_PERF_EXIT.usage
    }
  }

  const productCount = resolveProductCount(profile, options.tier, options.scale)
  const serviceCount = resolveServiceCount(profile, productCount)

  let preflightState: SeedState | null
  try {
    preflightState = await readSeedState(options.outDir)
  } catch (error) {
    deps.writeError(`[catalog:seed-perf] cannot read seed state: ${errorMessage(error)}`)
    return SEED_PERF_EXIT.usage
  }
  const preflightAnchor = resolveResumeAnchor(preflightState, options)
  try {
    parseAnchorDate(preflightAnchor)
  } catch {
    deps.writeError(`[catalog:seed-perf] --anchor: invalid date ${preflightAnchor}`)
    return SEED_PERF_EXIT.usage
  }
  const preflightIdentity = identityFor(options, preflightAnchor, productCount, serviceCount)
  const preflightDecision = decideResume(preflightState, preflightIdentity, options.resume)
  if (preflightDecision.kind === 'error') {
    deps.writeError(`[catalog:seed-perf] ${preflightDecision.message}`)
    return SEED_PERF_EXIT.usage
  }

  const scope: SeedScope = { tenantId: options.tenantId, organizationId: options.organizationId }
  const container = await deps.createContainer()
  try {
    const em = (container.resolve('em') as EntityManager).fork()
    const db = em.getKysely<PerfSeedDatabase>()

    let lockResult: number | null
    try {
      lockResult = await withPerfSeedLock(
        db,
        { moduleName: 'catalog', scope, outDir: options.outDir },
        async () => {
          let existing: SeedState | null
          try {
            existing = await readSeedState(options.outDir)
          } catch (error) {
            deps.writeError(`[catalog:seed-perf] cannot read seed state: ${errorMessage(error)}`)
            return SEED_PERF_EXIT.usage
          }

          const effectiveAnchor = resolveResumeAnchor(existing, options)
          let anchorDate: Date
          try {
            anchorDate = parseAnchorDate(effectiveAnchor)
          } catch {
            deps.writeError(`[catalog:seed-perf] --anchor: invalid date ${effectiveAnchor}`)
            return SEED_PERF_EXIT.usage
          }
          const identity = identityFor(options, effectiveAnchor, productCount, serviceCount)
          const decision = decideResume(existing, identity, options.resume)
          if (decision.kind === 'error') {
            deps.writeError(`[catalog:seed-perf] ${decision.message}`)
            return SEED_PERF_EXIT.usage
          }
          if (decision.kind === 'fresh' && decision.notice) {
            deps.writeLine(`[catalog:seed-perf] ${decision.notice}`)
          }

          const encryptionService = resolvePerfEncryptionService(container, em)
          const encryptionEnabled = isTenantDataEncryptionEnabled()
          deps.writeLine(
            `[catalog:seed-perf] profile=${options.profile} tier=${options.tier} scale=${options.scale} products=${productCount} services=${serviceCount} seed=${options.seed} anchor=${effectiveAnchor} encryption=${encryptionEnabled ? 'on' : 'off'} out=${options.outDir}`,
          )

          let state: SeedState
          let ctx: GeneratorContext
          let encryptor: RowEncryptor
          let tableSchema: TableSchemaInfo
          try {
            const scopeError = await validatePerfSeedScope(em, scope)
            if (scopeError) {
              deps.writeError(`[catalog:seed-perf] ${scopeError}`)
              return SEED_PERF_EXIT.usage
            }
            if (encryptionEnabled && !encryptionService) {
              throw new Error('tenant data encryption is enabled but TenantDataEncryptionService is unavailable')
            }
            tableSchema = await inspectTableSchemas(db, [...ALL_CATALOG_SEED_TABLES])
            const baseline = decision.kind === 'resume'
              ? decision.state.baseline
              : await captureTableCounts(db, { scope }, tableSchema)
            const nonEmptyCheck = checkNonEmptyGuard({
              decisionKind: decision.kind,
              existingCount: baseline.products,
              allowNonEmpty: options.allowNonEmpty,
              tableLabel: 'catalog_products',
            })
            if (!nonEmptyCheck.ok) {
              deps.writeError(`[catalog:seed-perf] ${nonEmptyCheck.message}`)
              return SEED_PERF_EXIT.usage
            }

            if (decision.kind === 'fresh') {
              const probeProductId = seedRecordId({ profile, seed: options.seed, scope }, 'product', 0)
              const probes = [
                ['id', probeProductId],
                ['sku', productSku(0)],
              ] as const
              let collisionCount = 0
              for (const [column, value] of probes) {
                collisionCount += await countByColumnValues(db, 'catalog_products', column, scope, [value], {
                  includeDeleted: true,
                })
              }
              const collisionCheck = checkFreshCollisionGuard({
                decisionKind: 'fresh',
                existingRowCount: collisionCount,
                conflictingKeys: [productSku(0)],
                detail: 'The selected scope already has perf seed products, possibly soft-deleted or from another seed',
              })
              if (!collisionCheck.ok) {
                deps.writeError(`[catalog:seed-perf] ${collisionCheck.message}`)
                return SEED_PERF_EXIT.usage
              }
            }

            const namespace = idNamespace({ profile, seed: options.seed, scope })
            await em.transactional(async (transactionalEm) => {
              await deps.seedUnits(transactionalEm, scope)
            })
            const optionSchemas = await ensurePerfOptionSchemas(em, scope, profile, namespace, anchorDate)
            const categoryTree = await ensurePerfCategories(em, scope, profile, namespace, anchorDate)
            const tags = await ensurePerfTags(em, scope, profile, namespace, anchorDate)
            const priceKinds = await ensurePerfPriceKinds(em, scope, profile, namespace, anchorDate)
            const channelIds = buildChannelIds(namespace, profile)

            const refs = {
              ...categoryTree,
              tags,
              priceKinds,
              optionSchemas,
              channelIds,
            }
            const inputsChecksum = computeInputsChecksum({
              refs,
              encryptionEnabled,
            })
            const checksumCheck = checkInputsChecksumGuard({
              decisionKind: decision.kind,
              savedChecksum: decision.kind === 'resume' ? decision.state.inputsChecksum : undefined,
              currentChecksum: inputsChecksum,
              detail: 'catalog refs or encryption setting',
            })
            if (!checksumCheck.ok) {
              deps.writeError(`[catalog:seed-perf] ${checksumCheck.message}`)
              return SEED_PERF_EXIT.usage
            }

            ctx = {
              profile,
              tier: options.tier,
              seed: options.seed,
              anchor: anchorDate,
              scale: options.scale,
              scope,
              productCount,
              serviceCount,
              refs,
            }
            encryptor = createRowEncryptor({
              service: encryptionService,
              em,
              scope,
              schema: tableSchema,
            })

            if (decision.kind === 'resume') {
              state = decision.state
              deps.writeLine(
                `[catalog:seed-perf] resuming at product ${state.progress.nextProductIndex}/${productCount}, service ${state.progress.nextServiceIndex}/${serviceCount}`,
              )
            } else {
              state = createInitialState(identity, baseline, inputsChecksum, now())
              state.counts.categories = categoryTree.categories.length
              state.counts.tags = tags.length
              state.counts.optionSchemas = optionSchemas.length
              await writeSeedState(options.outDir, state)
            }
          } catch (error) {
            deps.writeError(`[catalog:seed-perf] setup failed: ${errorMessage(error)}`)
            return SEED_PERF_EXIT.resumable
          }

          const startedAtMs = now().getTime()
          let processedThisRun = 0
          try {
            for (const { start, end } of pendingBatchRanges(state.progress.nextProductIndex, productCount, options.batch)) {
              const batch = buildProductBatch(ctx, start, end)
              await insertProductBatch(db, encryptor, batch)
              state = advanceProductState(state, end, productBatchCounts(batch), now())
              await writeSeedState(options.outDir, state)
              processedThisRun += end - start
              deps.writeLine(
                formatProgressLine({
                  done: end,
                  total: productCount,
                  counts: state.counts,
                  elapsedMs: now().getTime() - startedAtMs,
                  processedThisRun,
                }),
              )
            }
            for (const { start, end } of pendingBatchRanges(state.progress.nextServiceIndex, serviceCount, options.batch)) {
              const serviceRows = buildServiceBatch(ctx, start, end)
              await insertServiceBatch(db, encryptor, serviceRows)
              state = advanceServiceState(state, end, serviceRows.length, now())
              await writeSeedState(options.outDir, state)
            }
            if (!state.insertFinishedAt) {
              state = markInsertFinished(state, now())
              await writeSeedState(options.outDir, state)
            }
          } catch (error) {
            deps.writeError(
              `[catalog:seed-perf] insert failed at product ${state.progress.nextProductIndex}, service ${state.progress.nextServiceIndex}: ${errorMessage(error)}`,
            )
            deps.writeError('[catalog:seed-perf] re-run the same command with --resume to continue from the checkpoint')
            return SEED_PERF_EXIT.resumable
          }

          for (const column of encryptor.droppedColumns()) {
            deps.writeLine(
              `[catalog:seed-perf] warning: encryption produced column ${column} that does not exist in the table; it was not written`,
            )
          }

          try {
            const manifest = buildManifest(ctx, state.counts, { startedAt: state.startedAt, finishedAt: now() })
            await writeManifest(options.outDir, manifest)
            await writeCatalog(options.outDir, buildCatalog(ctx))
            deps.writeLine(`[catalog:seed-perf] wrote manifest.json and catalog.json to ${options.outDir}`)
          } catch (error) {
            deps.writeError(`[catalog:seed-perf] writing manifest/catalog failed: ${errorMessage(error)}`)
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
              schema: tableSchema,
            })
          } catch (error) {
            deps.writeError(`[catalog:seed-perf] verification could not run: ${errorMessage(error)}`)
            return SEED_PERF_EXIT.verifyFailed
          }
          if (!result.ok) {
            deps.writeError(`[catalog:seed-perf] verification failed (${result.failures.length} problems):`)
            for (const failure of result.failures.slice(0, 50)) deps.writeError(`[catalog:seed-perf]   ${failure}`)
            return SEED_PERF_EXIT.verifyFailed
          }
          deps.writeLine(
            `[catalog:seed-perf] verification passed (${result.checked.counts} table counts, ${result.checked.rows} sampled rows)`,
          )
          deps.writeLine(`[catalog:seed-perf] next: yarn mercato search reindex --tenant ${scope.tenantId} --org ${scope.organizationId} --force`)
          deps.writeLine(`[catalog:seed-perf] then: yarn mercato query_index reindex --tenant ${scope.tenantId} --force`)
          return SEED_PERF_EXIT.ok
        },
      )
    } catch (error) {
      deps.writeError(`[catalog:seed-perf] lock acquisition failed: ${errorMessage(error)}`)
      return SEED_PERF_EXIT.resumable
    }

    if (lockResult === null) {
      deps.writeError(
        '[catalog:seed-perf] another catalog seed-perf run is already active for this tenant/org or output directory; wait for it to finish and retry.',
      )
      return SEED_PERF_EXIT.resumable
    }
    return lockResult
  } finally {
    await container.dispose?.()
  }
}
