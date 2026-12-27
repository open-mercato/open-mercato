import path from 'node:path'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTenantEncryptionService } from '@open-mercato/shared/lib/encryption/customFieldValues'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import { buildCatalog, buildManifest } from './catalog'
import { createRowEncryptor, type RowEncryptor } from './encryption'
import {
  buildProductBatch,
  buildServiceBatch,
  ENCRYPTION_ENTITY_BY_TABLE,
  idNamespace,
  parseAnchorDate,
  resolveProductCount,
  resolveServiceCount,
  type GeneratedProductBatch,
} from './generator'
import { insertRows, loadTableColumns, type PerfSeedDatabase, type PerfSeedDb } from './insert'
import { parseSeedPerfOptions, SEED_PERF_USAGE, type SeedPerfOptions } from './options'
import { PERF_PROFILES, type PerfProfile } from './profile'
import {
  buildChannelIds,
  buildPlaceholderRefs,
  ensurePerfCategories,
  ensurePerfOptionSchemas,
  ensurePerfPriceKinds,
  ensurePerfTags,
} from './setup'
import {
  advanceProductState,
  advanceServiceState,
  createInitialState,
  decideResume,
  pendingBatchRanges,
  readSeedState,
  writeJsonAtomic,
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

export const SEED_PERF_EXIT = {
  ok: 0,
  usage: 2,
  verifyFailed: 3,
  resumable: 4,
} as const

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

function identityFor(options: SeedPerfOptions, productCount: number, serviceCount: number): SeedIdentity {
  return {
    suite: 'catalog',
    profile: options.profile,
    tier: options.tier,
    seed: options.seed,
    anchor: options.anchor,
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

function resolveEncryptionService(container: AppContainer, em: EntityManager): TenantDataEncryptionService | null {
  try {
    if (container.hasRegistration('tenantEncryptionService')) {
      return container.resolve('tenantEncryptionService') as TenantDataEncryptionService
    }
  } catch {
    return resolveTenantEncryptionService(em)
  }
  return resolveTenantEncryptionService(em)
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
  let anchorDate: Date
  try {
    anchorDate = parseAnchorDate(options.anchor)
  } catch {
    deps.writeError(`[catalog:seed-perf] --anchor: invalid date ${options.anchor}`)
    return SEED_PERF_EXIT.usage
  }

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
  const identity = identityFor(options, productCount, serviceCount)

  let existing: SeedState | null
  try {
    existing = await readSeedState(options.outDir)
  } catch (error) {
    deps.writeError(`[catalog:seed-perf] cannot read seed state: ${errorMessage(error)}`)
    return SEED_PERF_EXIT.usage
  }
  const decision = decideResume(existing, identity, options.resume)
  if (decision.kind === 'error') {
    deps.writeError(`[catalog:seed-perf] ${decision.message}`)
    return SEED_PERF_EXIT.usage
  }
  if (decision.kind === 'fresh' && decision.notice) deps.writeLine(`[catalog:seed-perf] ${decision.notice}`)

  const scope: SeedScope = { tenantId: options.tenantId, organizationId: options.organizationId }
  const container = await deps.createContainer()
  try {
    const em = (container.resolve('em') as EntityManager).fork()
    const db = em.getKysely<PerfSeedDatabase>()
    const encryptionService = resolveEncryptionService(container, em)
    const encryptionEnabled = isTenantDataEncryptionEnabled()
    deps.writeLine(
      `[catalog:seed-perf] profile=${options.profile} tier=${options.tier} scale=${options.scale} products=${productCount} services=${serviceCount} seed=${options.seed} anchor=${options.anchor} encryption=${encryptionEnabled ? 'on' : 'off'} out=${options.outDir}`,
    )

    let state: SeedState
    let ctx: GeneratorContext
    let encryptor: RowEncryptor
    try {
      if (encryptionEnabled && !encryptionService) {
        throw new Error('tenant data encryption is enabled but TenantDataEncryptionService is unavailable')
      }
      const baseline = decision.kind === 'resume' ? decision.state.baseline : await captureTableCounts(db, { scope })
      if (decision.kind !== 'resume' && baseline.products > 0 && !options.allowNonEmpty) {
        deps.writeError(
          `[catalog:seed-perf] target tenant/org already contains ${baseline.products} catalog_products; seed-perf is intended for dedicated test tenants. Pass --allow-non-empty to seed into a non-empty tenant or --resume to continue an interrupted run.`,
        )
        return SEED_PERF_EXIT.usage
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
      const tableColumns = await loadTableColumns(db, [...ALL_CATALOG_SEED_TABLES])

      ctx = {
        profile,
        tier: options.tier,
        seed: options.seed,
        anchor: anchorDate,
        scale: options.scale,
        scope,
        productCount,
        serviceCount,
        refs: {
          ...categoryTree,
          tags,
          priceKinds,
          optionSchemas,
          channelIds,
        },
      }
      encryptor = createRowEncryptor({
        service: encryptionService,
        em,
        scope,
        tableColumns,
      })

      if (decision.kind === 'resume') {
        state = decision.state
        deps.writeLine(
          `[catalog:seed-perf] resuming at product ${state.nextProductIndex}/${productCount}, service ${state.nextServiceIndex}/${serviceCount}`,
        )
      } else {
        state = createInitialState(identity, baseline, now())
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
      for (const { start, end } of pendingBatchRanges(state.nextProductIndex, productCount, options.batch)) {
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
      for (const { start, end } of pendingBatchRanges(state.nextServiceIndex, serviceCount, options.batch)) {
        const serviceRows = buildServiceBatch(ctx, start, end)
        await insertServiceBatch(db, encryptor, serviceRows)
        state = advanceServiceState(state, end, serviceRows.length, now())
        await writeSeedState(options.outDir, state)
      }
      if (!state.insertFinishedAt) {
        state = { ...state, insertFinishedAt: now().toISOString() }
        await writeSeedState(options.outDir, state)
      }
    } catch (error) {
      deps.writeError(
        `[catalog:seed-perf] insert failed at product ${state.nextProductIndex}, service ${state.nextServiceIndex}: ${errorMessage(error)}`,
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
      await writeJsonAtomic(path.join(options.outDir, 'manifest.json'), manifest)
      await writeJsonAtomic(path.join(options.outDir, 'catalog.json'), buildCatalog(ctx))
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
  } finally {
    await container.dispose?.()
  }
}
