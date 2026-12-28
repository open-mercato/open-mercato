import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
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
  withPerfSeedLock,
  writeCatalog,
  writeManifest,
  writeSeedState,
  type PerfSeedDatabase,
  type PerfSeedDb,
  type RowEncryptor,
} from '@open-mercato/shared/lib/perfSeed'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { buildCatalog, buildManifest } from './catalog'
import {
  buildBatch,
  emailWindowIdForThread,
  resolveThreadCount,
  rootMessageIdForThread,
} from './generator'
import {
  parseSeedPerfOptions,
  readOwnersFile,
  SEED_PERF_USAGE,
  type SeedPerfOptions,
} from './options'
import { PERF_PROFILES, type PerfProfile } from './profile'
import {
  buildPlaceholderOwners,
  loadTenantOwnerIds,
  validatePerfSeedScope,
} from './setup'
import {
  emptyManifestCounts,
  ENCRYPTION_ENTITY_BY_TABLE,
  MESSAGE_SEED_SUITE,
  MESSAGE_SEED_TABLES,
  MESSAGES_JSONB_COLUMNS,
  type GeneratedBatch,
  type GeneratorContext,
  type ManifestCounts,
  type MessageSeedIdentity,
  type MessageSeedState,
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
  hashToken?: (rawToken: string) => string
}

const manifestCountsSchema = z.object({
  messages: z.number().int().nonnegative(),
  message_recipients: z.number().int().nonnegative(),
  message_channel_inbox_states: z.number().int().nonnegative(),
  message_objects: z.number().int().nonnegative(),
  message_access_tokens: z.number().int().nonnegative(),
  message_confirmations: z.number().int().nonnegative(),
  message_external_participants: z.number().int().nonnegative(),
  message_external_recipient_days: z.number().int().nonnegative(),
  message_external_email_windows: z.number().int().nonnegative(),
})

export const messageSeedStateSchema = createSeedStateSchema({
  identity: seedIdentityBaseSchema.extend({
    threadCount: z.number().int().positive(),
  }),
  progress: z.object({
    nextThreadIndex: z.number().int().nonnegative(),
  }),
  counts: manifestCountsSchema,
}) as z.ZodType<MessageSeedState>

export function batchCounts(batch: GeneratedBatch): ManifestCounts {
  return {
    messages: batch.rows.messages.length,
    message_recipients: batch.rows.message_recipients.length,
    message_channel_inbox_states: batch.rows.message_channel_inbox_states.length,
    message_objects: batch.rows.message_objects.length,
    message_access_tokens: batch.rows.message_access_tokens.length,
    message_confirmations: batch.rows.message_confirmations.length,
    message_external_participants: batch.rows.message_external_participants.length,
    message_external_recipient_days: batch.rows.message_external_recipient_days.length,
    message_external_email_windows: batch.rows.message_external_email_windows.length,
  }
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
    `[messages:seed-perf] threads ${input.done}/${input.total} (${percent}%)`,
    `messages ${input.counts.messages}`,
    `recipients ${input.counts.message_recipients}`,
    `external ${input.counts.message_external_participants}`,
    `${rate.toFixed(0)} threads/s`,
    `eta ${formatDuration(remaining)}`,
  ].join(' | ')
}

function identityFor(options: SeedPerfOptions, threadCount: number): MessageSeedIdentity {
  return {
    suite: MESSAGE_SEED_SUITE,
    profile: options.profile,
    tier: options.tier,
    seed: options.seed,
    anchor: options.anchor,
    scale: options.scale,
    tenantId: options.tenantId,
    organizationId: options.organizationId,
    threadCount,
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function runDryRun(
  options: SeedPerfOptions,
  profile: PerfProfile,
  explicitOwners: readonly string[],
  deps: PerfSeedDeps,
): Promise<number> {
  const scope: SeedScope = { tenantId: options.tenantId, organizationId: options.organizationId }
  const namespace = `dry-run|${MESSAGE_SEED_SUITE}|${options.profile}|${options.seed}`
  const owners = explicitOwners.length > 0 ? [...explicitOwners] : buildPlaceholderOwners(namespace)
  const threadCount = resolveThreadCount(profile, options.tier, options.scale)
  const ctx: GeneratorContext = {
    profile,
    tier: options.tier,
    seed: options.seed,
    anchor: parseAnchorDate(options.anchor),
    scope,
    threadCount,
    scale: options.scale,
    refs: { owners },
    hashToken: deps.hashToken,
  }

  const counts = emptyManifestCounts()
  for (const { start, end } of pendingBatchRanges(0, threadCount, options.batch)) {
    const batch = buildBatch(ctx, start, end)
    const delta = batchCounts(batch)
    for (const table of MESSAGE_SEED_TABLES) {
      counts[table] += delta[table]
    }
  }

  deps.writeLine(
    `[messages:seed-perf] dry run: profile=${options.profile} tier=${options.tier} scale=${options.scale} threads=${threadCount} seed=${options.seed} anchor=${options.anchor}`,
  )
  for (const table of MESSAGE_SEED_TABLES) {
    deps.writeLine(`[messages:seed-perf]   ${table}: ${counts[table]}`)
  }
  return SEED_PERF_EXIT.ok
}

async function insertBatch(
  db: PerfSeedDb,
  encryptor: RowEncryptor,
  batch: GeneratedBatch,
): Promise<void> {
  const prepared = new Map<string, Awaited<ReturnType<RowEncryptor['encryptRows']>>>()
  for (const table of MESSAGE_SEED_TABLES) {
    const entityId = ENCRYPTION_ENTITY_BY_TABLE[table]
    const tableRows = batch.rows[table]
    prepared.set(
      table,
      entityId ? await encryptor.encryptRows(entityId, table, tableRows) : tableRows,
    )
  }

  await db.transaction().execute(async (trx) => {
    for (const table of MESSAGE_SEED_TABLES) {
      const rowsToInsert = prepared.get(table) ?? []
      if (!rowsToInsert.length) continue
      await insertRows(trx, table, rowsToInsert, {
        onConflict: { columns: ['id'] },
      })
    }
  })
}

export async function runPerfSeed(argv: readonly string[], deps: PerfSeedDeps): Promise<number> {
  const now = deps.now ?? (() => new Date())
  const parsed = parseSeedPerfOptions(argv, now(), deps.cwd ?? process.cwd())
  if (!parsed.ok) {
    deps.writeError(`[messages:seed-perf] ${parsed.message}`)
    deps.writeError(SEED_PERF_USAGE)
    return SEED_PERF_EXIT.usage
  }

  const options = parsed.options
  const profile = PERF_PROFILES[options.profile]
  try {
    parseAnchorDate(options.anchor)
  } catch {
    deps.writeError(`[messages:seed-perf] --anchor: invalid date ${options.anchor}`)
    return SEED_PERF_EXIT.usage
  }

  let explicitOwners: string[] = []
  if (options.ownersFile) {
    try {
      explicitOwners = await readOwnersFile(options.ownersFile)
    } catch (error) {
      deps.writeError(`[messages:seed-perf] cannot read --owners-file: ${errorMessage(error)}`)
      return SEED_PERF_EXIT.usage
    }
  }

  if (options.dryRun) {
    try {
      return await runDryRun(options, profile, explicitOwners, deps)
    } catch (error) {
      reportTelemetryError(error, {
        module: MESSAGE_SEED_SUITE,
        code: 'messages.perf_seed_dry_run_failed',
      })
      deps.writeError(`[messages:seed-perf] dry run failed: ${errorMessage(error)}`)
      return SEED_PERF_EXIT.resumable
    }
  }

  try {
    await readSeedState<MessageSeedState>(options.outDir, messageSeedStateSchema)
  } catch (error) {
    deps.writeError(`[messages:seed-perf] cannot read seed state: ${errorMessage(error)}`)
    return SEED_PERF_EXIT.usage
  }

  const scope: SeedScope = { tenantId: options.tenantId, organizationId: options.organizationId }
  const container = await deps.createContainer()
  try {
    const em = (container.resolve('em') as EntityManager).fork()
    const db = em.getKysely<PerfSeedDatabase>()

    const scopeError = await validatePerfSeedScope(em, scope, explicitOwners)
    if (scopeError) {
      deps.writeError(`[messages:seed-perf] ${scopeError}`)
      return SEED_PERF_EXIT.usage
    }

    const owners = explicitOwners.length > 0 ? explicitOwners : await loadTenantOwnerIds(em, scope)
    if (owners.length === 0) {
      deps.writeError(
        '[messages:seed-perf] No active users found for the selected tenant. Pass --owners-file <path> with tenant users.',
      )
      return SEED_PERF_EXIT.usage
    }

    const exit = await withPerfSeedLock(
      db,
      {
        moduleName: MESSAGE_SEED_SUITE,
        scope,
        outDir: options.outDir,
        extraKeys: [`${MESSAGE_SEED_SUITE}.seed-perf:tenant:${scope.tenantId}`],
      },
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
        }),
    )

    if (exit !== null) return exit
    deps.writeError(
      '[messages:seed-perf] Another seed run is using this scope or output directory. Retry after it completes.',
    )
    return SEED_PERF_EXIT.resumable
  } finally {
    await container.dispose?.()
  }
}

async function runDatabaseSeed(input: {
  options: SeedPerfOptions
  profile: PerfProfile
  owners: string[]
  em: EntityManager
  db: PerfSeedDb
  encryptionService: TenantDataEncryptionService | null
  deps: PerfSeedDeps
  now: () => Date
}): Promise<number> {
  const { profile, owners, em, db, encryptionService, deps, now } = input
  let { options } = input
  const threadCount = resolveThreadCount(profile, options.tier, options.scale)

  let existing: MessageSeedState | null
  try {
    existing = await readSeedState<MessageSeedState>(options.outDir, messageSeedStateSchema)
  } catch (error) {
    deps.writeError(`[messages:seed-perf] cannot read seed state: ${errorMessage(error)}`)
    return SEED_PERF_EXIT.usage
  }

  const effectiveAnchor = resolveResumeAnchor(existing, options)
  try {
    parseAnchorDate(effectiveAnchor)
  } catch {
    deps.writeError(`[messages:seed-perf] invalid checkpoint anchor date: ${effectiveAnchor}`)
    return SEED_PERF_EXIT.usage
  }
  if (effectiveAnchor !== options.anchor) {
    options = { ...options, anchor: effectiveAnchor }
  }

  const identity = identityFor(options, threadCount)
  const decision = decideResume(existing, identity, options.resume, {
    progressLimits: { nextThreadIndex: threadCount },
  })
  if (decision.kind === 'error') {
    deps.writeError(`[messages:seed-perf] ${decision.message}`)
    return SEED_PERF_EXIT.usage
  }
  if (decision.kind === 'fresh' && decision.notice) {
    deps.writeLine(`[messages:seed-perf] ${decision.notice}`)
  }

  const scope: SeedScope = { tenantId: options.tenantId, organizationId: options.organizationId }
  const encryptionEnabled = isTenantDataEncryptionEnabled()
  deps.writeLine(
    `[messages:seed-perf] profile=${options.profile} tier=${options.tier} scale=${options.scale} threads=${threadCount} seed=${options.seed} anchor=${options.anchor} encryption=${encryptionEnabled ? 'on' : 'off'} out=${options.outDir}`,
  )

  let state: MessageSeedState
  let ctx: GeneratorContext
  let encryptor: RowEncryptor
  let schema: Awaited<ReturnType<typeof inspectTableSchemas>>

  try {
    if (encryptionEnabled && !encryptionService) {
      throw new Error(
        'tenant data encryption is enabled but TenantDataEncryptionService is unavailable',
      )
    }

    schema = await inspectTableSchemas(db, MESSAGE_SEED_TABLES)
    const baseline =
      decision.kind === 'resume'
        ? decision.state.baseline
        : await captureTableCounts(db, scope, schema)

    const nonEmptyGuard = checkNonEmptyGuard({
      decisionKind: decision.kind,
      existingCount: baseline.messages,
      allowNonEmpty: options.allowNonEmpty,
      tableLabel: 'messages',
    })
    if (!nonEmptyGuard.ok) {
      deps.writeError(`[messages:seed-perf] ${nonEmptyGuard.message}`)
      return SEED_PERF_EXIT.usage
    }

    const firstMessageId = rootMessageIdForThread({ profile, seed: options.seed, scope }, 0)
    const firstEmailWindowId = emailWindowIdForThread({ profile, seed: options.seed, scope }, 0)
    if (decision.kind === 'fresh') {
      const [existingMessageCollisions, existingWindowCollisions] = await Promise.all([
        countByColumnValues(
          db,
          'messages',
          'id',
          scope,
          [firstMessageId],
          { scopeMode: 'org', schema, includeDeleted: true },
        ),
        countByColumnValues(
          db,
          'message_external_email_windows',
          'id',
          scope,
          [firstEmailWindowId],
          { scopeMode: 'tenant', schema, includeDeleted: true },
        ),
      ])
      const existingCollisionCount = existingMessageCollisions + existingWindowCollisions
      const conflictingKeys = [
        ...(existingMessageCollisions > 0 ? [firstMessageId] : []),
        ...(existingWindowCollisions > 0 ? [firstEmailWindowId] : []),
      ]
      const collisionGuard = checkFreshCollisionGuard({
        decisionKind: decision.kind,
        existingRowCount: existingCollisionCount,
        conflictingKeys: conflictingKeys.length > 0 ? conflictingKeys : [firstMessageId],
        detail: 'This profile and seed already have messages in the selected scope',
      })
      if (!collisionGuard.ok) {
        deps.writeError(`[messages:seed-perf] ${collisionGuard.message}`)
        return SEED_PERF_EXIT.usage
      }
    }

    const refs = { owners }
    const inputsChecksum = computeInputsChecksum({
      refs,
      encryptionEnabled,
    })

    const checksumGuard = checkInputsChecksumGuard({
      decisionKind: decision.kind,
      savedChecksum: decision.kind === 'resume' ? decision.state.inputsChecksum : undefined,
      currentChecksum: inputsChecksum,
      detail: 'owners or encryption settings changed',
    })
    if (!checksumGuard.ok) {
      deps.writeError(`[messages:seed-perf] ${checksumGuard.message}`)
      return SEED_PERF_EXIT.usage
    }

    ctx = {
      profile,
      tier: options.tier,
      seed: options.seed,
      anchor: parseAnchorDate(options.anchor),
      scope,
      threadCount,
      scale: options.scale,
      refs,
      hashToken: deps.hashToken,
    }

    encryptor = createRowEncryptor({
      service: encryptionService,
      em,
      scope,
      schema,
      fallbackJsonbColumns: MESSAGES_JSONB_COLUMNS,
    })

    if (decision.kind === 'resume') {
      state = decision.state
      deps.writeLine(
        `[messages:seed-perf] resuming at thread ${state.progress.nextThreadIndex}/${threadCount}`,
      )
    } else {
      state = createInitialSeedState({
        identity,
        initialProgress: { nextThreadIndex: 0 },
        initialCounts: emptyManifestCounts(),
        baseline,
        inputsChecksum,
        now: now(),
      })
      await writeSeedState(options.outDir, state)
    }
  } catch (error) {
    reportTelemetryError(error, { module: MESSAGE_SEED_SUITE, code: 'messages.perf_seed_setup_failed' })
    deps.writeError(`[messages:seed-perf] setup failed: ${errorMessage(error)}`)
    return SEED_PERF_EXIT.resumable
  }

  const startedAtMs = now().getTime()
  let processedThisRun = 0
  try {
    for (const { start, end } of pendingBatchRanges(
      state.progress.nextThreadIndex,
      threadCount,
      options.batch,
    )) {
      const batch = buildBatch(ctx, start, end)
      await insertBatch(db, encryptor, batch)
      state = advanceSeedState(state, {
        progress: { nextThreadIndex: end },
        countDelta: batchCounts(batch),
        now: now(),
      })
      await writeSeedState(options.outDir, state)
      processedThisRun += end - start
      deps.writeLine(
        formatProgressLine({
          done: end,
          total: threadCount,
          counts: state.counts,
          elapsedMs: now().getTime() - startedAtMs,
          processedThisRun,
        }),
      )
    }

    if (!state.insertFinishedAt) {
      state = markInsertFinished(state, now())
      await writeSeedState(options.outDir, state)
    }
  } catch (error) {
    reportTelemetryError(error, { module: MESSAGE_SEED_SUITE, code: 'messages.perf_seed_insert_failed' })
    deps.writeError(
      `[messages:seed-perf] insert failed at thread ${state.progress.nextThreadIndex}: ${errorMessage(error)}`,
    )
    deps.writeError(
      '[messages:seed-perf] re-run the same command with --resume to continue from the checkpoint',
    )
    return SEED_PERF_EXIT.resumable
  }

  for (const column of encryptor.droppedColumns()) {
    deps.writeLine(
      `[messages:seed-perf] warning: encryption produced column ${column} that does not exist in the table; it was not written`,
    )
  }

  try {
    const manifest = buildManifest(ctx, state.counts, {
      startedAt: state.startedAt,
      finishedAt: now(),
    })
    await writeManifest(options.outDir, manifest)
    await writeCatalog(options.outDir, buildCatalog(ctx))
    deps.writeLine(`[messages:seed-perf] wrote manifest.json and catalog.json to ${options.outDir}`)
  } catch (error) {
    reportTelemetryError(error, { module: MESSAGE_SEED_SUITE, code: 'messages.perf_seed_output_failed' })
    deps.writeError(`[messages:seed-perf] writing manifest/catalog failed: ${errorMessage(error)}`)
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
      module: MESSAGE_SEED_SUITE,
      code: 'messages.perf_seed_verification_failed',
    })
    deps.writeError(`[messages:seed-perf] verification could not run: ${errorMessage(error)}`)
    return SEED_PERF_EXIT.verifyFailed
  }

  if (!result.ok) {
    deps.writeError(`[messages:seed-perf] verification failed (${result.failures.length} problems):`)
    for (const failure of result.failures.slice(0, 50)) {
      deps.writeError(`[messages:seed-perf]   ${failure}`)
    }
    return SEED_PERF_EXIT.verifyFailed
  }

  deps.writeLine(
    `[messages:seed-perf] verification passed (${result.checked.counts} table counts, ${result.checked.rows} sampled rows)`,
  )
  deps.writeLine(
    `[messages:seed-perf] next: yarn mercato search reindex --tenant ${scope.tenantId} --org ${scope.organizationId} --force`,
  )
  deps.writeLine(
    `[messages:seed-perf] then: yarn mercato query_index reindex --tenant ${scope.tenantId} --force`,
  )
  return SEED_PERF_EXIT.ok
}
