import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { loadScopedCustomFieldDefs } from '@open-mercato/core/modules/entities/lib/scoped-field-defs'
import {
  advanceSeedState,
  checkFreshCollisionGuard,
  checkInputsChecksumGuard,
  checkNonEmptyGuard,
  computeInputsChecksum,
  countByColumnValues,
  createInitialSeedState,
  createRowEncryptor,
  createSeedNamespace,
  createSeedStateSchema,
  decideResume,
  insertRows,
  inspectTableSchemas,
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
  type CustomFieldDefIndex,
  type PerfSeedDatabase,
  type PerfSeedDb,
  type RowEncryptor,
  type SeedPerfExitCode,
  type SeedScope,
  type SqlRow,
} from '@open-mercato/shared/lib/perfSeed'
import { E } from '#generated/entities.ids.generated'
import { buildStaffCatalog, buildStaffManifest } from './catalog'
import {
  buildEntryBatch,
  buildMemberBatch,
  buildReportBatch,
  buildTaskBatch,
  customFieldRowId,
} from './generator'
import {
  parseStaffSeedPerfOptions,
  STAFF_SEED_PERF_USAGE,
  type StaffSeedPerfOptions,
} from './options'
import {
  resolveScaledCounts,
  STAFF_PERF_PROFILE_BY_ID,
  STAFF_PERF_PROFILES,
  STAFF_PERF_SUITE,
  type StaffPerfProfile,
} from './profile'
import {
  buildStaffSetupBundle,
  defaultStaffSeedDictionaries,
  ensureStaffPerfPrerequisites,
  loadExistingSupportRoutingCategories,
  loadStaffPerfDictionaries,
  validateStaffPerfScope,
  type SetupBundle,
} from './setup'
import {
  ALL_STAFF_INSPECT_TABLES,
  emptyStaffManifestCounts,
  ENCRYPTION_ENTITY_BY_TABLE,
  STAFF_ENTRY_BATCH_TABLES,
  STAFF_JSONB_COLUMNS,
  STAFF_MANIFEST_COUNT_KEYS,
  STAFF_MEMBER_BATCH_TABLES,
  STAFF_REPORT_BATCH_TABLES,
  STAFF_SETUP_TABLES,
  STAFF_TASK_BATCH_TABLES,
  type GeneratedEntryBatch,
  type GeneratedMemberBatch,
  type GeneratedReportBatch,
  type GeneratedTaskBatch,
  type StaffGeneratorContext,
  type StaffManifestCounts,
  type StaffSeedIdentity,
  type StaffSeedProgress,
  type StaffSeedState,
} from './types'
import { captureStaffTableCounts, verifyStaffSeed } from './verify'

export type StaffPerfSeedDeps = {
  createContainer: () => Promise<AppContainer>
  writeLine: (line: string) => void
  writeError: (line: string) => void
  now?: () => Date
  cwd?: string
  validateScope?: typeof validateStaffPerfScope
  ensurePrerequisites?: typeof ensureStaffPerfPrerequisites
  loadDictionaries?: typeof loadStaffPerfDictionaries
  loadExistingRoutingCategories?: typeof loadExistingSupportRoutingCategories
  loadCustomFieldDefs?: (em: EntityManager, scope: SeedScope, entityIds: readonly string[]) => Promise<CustomFieldDefIndex>
  withLock?: typeof withPerfSeedLock
  inspectSchemas?: typeof inspectTableSchemas
  insertBatchRows?: typeof insertRows
  verify?: typeof verifyStaffSeed
}

const staffIdentitySchema = seedIdentityBaseSchema.extend({
  profile: z.enum(STAFF_PERF_PROFILES),
  teamCount: z.number().int().positive(),
  projectCount: z.number().int().positive(),
  memberCount: z.number().int().positive(),
  taskCount: z.number().int().positive(),
  entryCount: z.number().int().positive(),
  reportCount: z.number().int().positive(),
})

const staffProgressSchema = z.object({
  nextMemberIndex: z.number().int().nonnegative(),
  nextTaskIndex: z.number().int().nonnegative(),
  nextEntryIndex: z.number().int().nonnegative(),
  nextReportIndex: z.number().int().nonnegative(),
})

const staffCountsSchema = z.object(
  Object.fromEntries(
    STAFF_MANIFEST_COUNT_KEYS.map((key) => [key, z.number().int().nonnegative()]),
  ) as Record<(typeof STAFF_MANIFEST_COUNT_KEYS)[number], z.ZodNumber>,
)

export const staffSeedStateSchema = createSeedStateSchema({
  identity: staffIdentitySchema,
  progress: staffProgressSchema,
  counts: staffCountsSchema,
})

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function addCountDeltas(target: StaffManifestCounts, delta: Partial<StaffManifestCounts>): StaffManifestCounts {
  const next = { ...target }
  for (const [key, value] of Object.entries(delta) as Array<[keyof StaffManifestCounts, number | undefined]>) {
    if (value !== undefined) next[key] += value
  }
  return next
}

function setupCounts(bundle: SetupBundle): Partial<StaffManifestCounts> {
  return {
    staff_teams: bundle.rows.staff_teams.length,
    staff_team_roles: bundle.rows.staff_team_roles.length,
    staff_time_tags: bundle.rows.staff_time_tags.length,
    staff_time_projects: bundle.rows.staff_time_projects.length,
    staff_time_task_statuses: bundle.rows.staff_time_task_statuses.length,
    staff_support_routing_rules: bundle.rows.staff_support_routing_rules.length,
  }
}

function memberBatchCounts(batch: GeneratedMemberBatch, customFieldCount: number): Partial<StaffManifestCounts> {
  return {
    staff_team_members: batch.rows.staff_team_members.length,
    staff_team_member_addresses: batch.rows.staff_team_member_addresses.length,
    staff_team_member_job_histories: batch.rows.staff_team_member_job_histories.length,
    staff_team_member_comments: batch.rows.staff_team_member_comments.length,
    staff_team_member_activities: batch.rows.staff_team_member_activities.length,
    staff_leave_requests: batch.rows.staff_leave_requests.length,
    staff_time_project_members: batch.rows.staff_time_project_members.length,
    staff_timesheet_preferences: batch.rows.staff_timesheet_preferences.length,
    custom_field_values: customFieldCount,
  }
}

function taskBatchCounts(batch: GeneratedTaskBatch): Partial<StaffManifestCounts> {
  return {
    staff_time_tasks: batch.rows.staff_time_tasks.length,
    staff_support_tickets: batch.rows.staff_support_tickets.length,
    staff_time_task_tags: batch.rows.staff_time_task_tags.length,
    staff_time_task_comments: batch.rows.staff_time_task_comments.length,
  }
}

function entryBatchCounts(batch: GeneratedEntryBatch): Partial<StaffManifestCounts> {
  return {
    staff_time_entries: batch.rows.staff_time_entries.length,
    staff_time_entry_segments: batch.rows.staff_time_entry_segments.length,
    staff_time_entry_tags: batch.rows.staff_time_entry_tags.length,
  }
}

function reportBatchCounts(batch: GeneratedReportBatch): Partial<StaffManifestCounts> {
  return {
    staff_time_reports: batch.rows.staff_time_reports.length,
    staff_time_report_projects: batch.rows.staff_time_report_projects.length,
    staff_time_report_entries: batch.rows.staff_time_report_entries.length,
    staff_time_report_events: batch.rows.staff_time_report_events.length,
  }
}

async function defaultLoadStaffCustomFieldDefs(
  em: EntityManager,
  scope: SeedScope,
  entityIds: readonly string[],
): Promise<CustomFieldDefIndex> {
  const index: CustomFieldDefIndex = new Map()
  for (const entityId of entityIds) {
    const defs = await loadScopedCustomFieldDefs(em, {
      entityId,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    })
    const byKey = new Map<string, { kind: string; encrypted: boolean }>()
    for (const [key, def] of defs) {
      const cfg = (def.configJson ?? {}) as Record<string, unknown>
      byKey.set(key, {
        kind: def.kind,
        encrypted: cfg.encrypted === true,
      })
    }
    index.set(entityId, byKey)
  }
  return index
}

function runDryRun(
  options: StaffSeedPerfOptions,
  profile: StaffPerfProfile,
  owners: readonly string[],
  deps: StaffPerfSeedDeps,
): SeedPerfExitCode {
  const scope: SeedScope = { tenantId: options.tenantId, organizationId: options.organizationId }
  const namespace = createSeedNamespace({
    suite: STAFF_PERF_SUITE,
    profile: profile.id,
    seed: options.seed,
    scope,
  })
  const anchor = parseAnchorDate(options.anchor)
  const scaled = resolveScaledCounts(profile, options.tier, options.scale)
  const setup = buildStaffSetupBundle({
    profile,
    tier: options.tier,
    scope,
    namespace,
    anchor,
    teamCount: scaled.teamCount,
    projectCount: scaled.projectCount,
    owners,
    dictionaries: defaultStaffSeedDictionaries(),
  })
  const ctx: StaffGeneratorContext = {
    profile,
    tier: options.tier,
    seed: options.seed,
    anchor,
    scale: options.scale,
    scope,
    namespace,
    ...scaled,
    refs: setup.refs,
  }

  let counts = addCountDeltas(emptyStaffManifestCounts(), setupCounts(setup))
  for (const range of pendingBatchRanges(0, ctx.memberCount, options.batch)) {
    const batch = buildMemberBatch(ctx, range.start, range.end)
    counts = addCountDeltas(counts, memberBatchCounts(batch, batch.customFields.length))
  }
  for (const range of pendingBatchRanges(0, ctx.taskCount, options.batch)) {
    counts = addCountDeltas(counts, taskBatchCounts(buildTaskBatch(ctx, range.start, range.end)))
  }
  for (const range of pendingBatchRanges(0, ctx.entryCount, options.batch)) {
    counts = addCountDeltas(counts, entryBatchCounts(buildEntryBatch(ctx, range.start, range.end)))
  }
  for (const range of pendingBatchRanges(0, ctx.reportCount, options.batch)) {
    counts = addCountDeltas(counts, reportBatchCounts(buildReportBatch(ctx, range.start, range.end)))
  }

  deps.writeLine(
    `[staff:seed-perf] dry run: profile=${options.profile} tier=${options.tier} scale=${options.scale} seed=${options.seed} anchor=${options.anchor}`,
  )
  for (const key of STAFF_MANIFEST_COUNT_KEYS) {
    deps.writeLine(`[staff:seed-perf]   ${key}: ${counts[key]}`)
  }
  return SEED_PERF_EXIT.ok
}

async function insertTableMap(
  db: PerfSeedDb,
  tables: readonly string[],
  rowsByTable: Map<string, SqlRow[]>,
  insertFn: typeof insertRows,
): Promise<void> {
  await db.transaction().execute(async (trx) => {
    for (const table of tables) {
      const rows = rowsByTable.get(table) ?? []
      if (!rows.length) continue
      await insertFn(trx, table, rows, { onConflict: { columns: ['id'] } })
    }
  })
}

async function encryptAndInsertSetup(
  db: PerfSeedDb,
  encryptor: RowEncryptor,
  bundle: SetupBundle,
  insertFn: typeof insertRows,
): Promise<void> {
  const encrypted = new Map<string, SqlRow[]>()
  for (const table of STAFF_SETUP_TABLES) {
    encrypted.set(table, await encryptor.encryptRows(ENCRYPTION_ENTITY_BY_TABLE[table], table, bundle.rows[table]))
  }
  await insertTableMap(db, STAFF_SETUP_TABLES, encrypted, insertFn)
}

async function encryptAndInsertMemberBatch(
  db: PerfSeedDb,
  encryptor: RowEncryptor,
  batch: GeneratedMemberBatch,
  insertFn: typeof insertRows,
): Promise<number> {
  const encrypted = new Map<string, SqlRow[]>()
  for (const table of STAFF_MEMBER_BATCH_TABLES) {
    encrypted.set(table, await encryptor.encryptRows(ENCRYPTION_ENTITY_BY_TABLE[table], table, batch.rows[table]))
  }
  const cfRows = await encryptor.buildCustomFieldRows(batch.customFields)
  encrypted.set('custom_field_values', cfRows)
  await insertTableMap(db, [...STAFF_MEMBER_BATCH_TABLES, 'custom_field_values'], encrypted, insertFn)
  return cfRows.length
}

async function encryptAndInsertTaskBatch(
  db: PerfSeedDb,
  encryptor: RowEncryptor,
  batch: GeneratedTaskBatch,
  insertFn: typeof insertRows,
): Promise<void> {
  const encrypted = new Map<string, SqlRow[]>()
  for (const table of STAFF_TASK_BATCH_TABLES) {
    encrypted.set(table, await encryptor.encryptRows(ENCRYPTION_ENTITY_BY_TABLE[table], table, batch.rows[table]))
  }
  await insertTableMap(db, STAFF_TASK_BATCH_TABLES, encrypted, insertFn)
}

async function encryptAndInsertEntryBatch(
  db: PerfSeedDb,
  encryptor: RowEncryptor,
  batch: GeneratedEntryBatch,
  insertFn: typeof insertRows,
): Promise<void> {
  const encrypted = new Map<string, SqlRow[]>()
  for (const table of STAFF_ENTRY_BATCH_TABLES) {
    encrypted.set(table, await encryptor.encryptRows(ENCRYPTION_ENTITY_BY_TABLE[table], table, batch.rows[table]))
  }
  await insertTableMap(db, STAFF_ENTRY_BATCH_TABLES, encrypted, insertFn)
}

async function encryptAndInsertReportBatch(
  db: PerfSeedDb,
  encryptor: RowEncryptor,
  batch: GeneratedReportBatch,
  insertFn: typeof insertRows,
): Promise<void> {
  const encrypted = new Map<string, SqlRow[]>()
  for (const table of STAFF_REPORT_BATCH_TABLES) {
    encrypted.set(table, await encryptor.encryptRows(ENCRYPTION_ENTITY_BY_TABLE[table], table, batch.rows[table]))
  }
  await insertTableMap(db, STAFF_REPORT_BATCH_TABLES, encrypted, insertFn)
}

export async function runStaffPerfSeed(
  argv: readonly string[],
  deps: StaffPerfSeedDeps,
): Promise<SeedPerfExitCode> {
  const now = deps.now ?? (() => new Date())
  const parsed = parseStaffSeedPerfOptions(argv, { now: now(), cwd: deps.cwd ?? process.cwd() })
  if (!parsed.ok) {
    deps.writeError(`[staff:seed-perf] ${parsed.message}`)
    deps.writeError(STAFF_SEED_PERF_USAGE)
    return SEED_PERF_EXIT.usage
  }

  let options = parsed.options
  const profile = STAFF_PERF_PROFILE_BY_ID[options.profile]

  let owners: string[] = []
  if (options.ownersFile) {
    try {
      owners = await readOwnersFile(options.ownersFile)
    } catch (error) {
      deps.writeError(`[staff:seed-perf] cannot read owners file: ${errorMessage(error)}`)
      return SEED_PERF_EXIT.usage
    }
  }

  if (options.dryRun) {
    try {
      return runDryRun(options, profile, owners, deps)
    } catch (error) {
      reportTelemetryError(error, { module: 'staff', code: 'staff.seed_perf_dry_run_failed' })
      deps.writeError(`[staff:seed-perf] dry run failed: ${errorMessage(error)}`)
      return SEED_PERF_EXIT.usage
    }
  }

  let existingState: StaffSeedState | null
  try {
    existingState = await readSeedState(options.outDir, staffSeedStateSchema)
  } catch (error) {
    deps.writeError(`[staff:seed-perf] cannot read seed state: ${errorMessage(error)}`)
    return SEED_PERF_EXIT.usage
  }

  const effectiveAnchor = resolveResumeAnchor(existingState, options)
  options = { ...options, anchor: effectiveAnchor }
  let anchorDate: Date
  try {
    anchorDate = parseAnchorDate(options.anchor)
  } catch {
    deps.writeError(`[staff:seed-perf] --anchor: invalid date ${options.anchor}`)
    return SEED_PERF_EXIT.usage
  }

  const scaled = resolveScaledCounts(profile, options.tier, options.scale)
  const identity: StaffSeedIdentity = {
    suite: STAFF_PERF_SUITE,
    profile: options.profile,
    tier: options.tier,
    seed: options.seed,
    anchor: options.anchor,
    scale: options.scale,
    tenantId: options.tenantId,
    organizationId: options.organizationId,
    ...scaled,
  }

  const decision = decideResume(existingState, identity, options.resume, {
    progressLimits: {
      nextMemberIndex: scaled.memberCount,
      nextTaskIndex: scaled.taskCount,
      nextEntryIndex: scaled.entryCount,
      nextReportIndex: scaled.reportCount,
    },
  })
  if (decision.kind === 'error') {
    deps.writeError(`[staff:seed-perf] ${decision.message}`)
    return SEED_PERF_EXIT.usage
  }
  if (decision.kind === 'fresh' && decision.notice) {
    deps.writeLine(`[staff:seed-perf] ${decision.notice}`)
  }

  const scope: SeedScope = { tenantId: options.tenantId, organizationId: options.organizationId }
  const namespace = createSeedNamespace({
    suite: STAFF_PERF_SUITE,
    profile: profile.id,
    seed: options.seed,
    scope,
  })
  const container = await deps.createContainer()
  const validateScope = deps.validateScope ?? validateStaffPerfScope
  const ensurePrereqs = deps.ensurePrerequisites ?? ensureStaffPerfPrerequisites
  const loadDicts = deps.loadDictionaries ?? loadStaffPerfDictionaries
  const loadRouting = deps.loadExistingRoutingCategories ?? loadExistingSupportRoutingCategories
  const loadCfDefs = deps.loadCustomFieldDefs ?? defaultLoadStaffCustomFieldDefs
  const lockRunner = deps.withLock ?? withPerfSeedLock
  const inspectSchemas = deps.inspectSchemas ?? inspectTableSchemas
  const insertFn = deps.insertBatchRows ?? insertRows
  const verifyFn = deps.verify ?? verifyStaffSeed

  try {
    const em = (container.resolve('em') as EntityManager).fork()
    const db = em.getKysely<PerfSeedDatabase>()

    const scopeError = await validateScope(em, scope, owners)
    if (scopeError) {
      deps.writeError(`[staff:seed-perf] ${scopeError}`)
      return SEED_PERF_EXIT.usage
    }

    const lockedResult = await lockRunner(
      db,
      { moduleName: STAFF_PERF_SUITE, scope, outDir: options.outDir },
      async (): Promise<SeedPerfExitCode> => {
        const encryptionService = resolvePerfEncryptionService(container, em)
        const encryptionEnabled = isTenantDataEncryptionEnabled()
        deps.writeLine(
          `[staff:seed-perf] profile=${options.profile} tier=${options.tier} scale=${options.scale} members=${scaled.memberCount} tasks=${scaled.taskCount} entries=${scaled.entryCount} reports=${scaled.reportCount} seed=${options.seed} anchor=${options.anchor} encryption=${encryptionEnabled ? 'on' : 'off'} out=${options.outDir}`,
        )

        let state: StaffSeedState
        let ctx: StaffGeneratorContext
        let encryptor: RowEncryptor
        let schema: Awaited<ReturnType<typeof inspectTableSchemas>>
        let customFieldDefs: CustomFieldDefIndex

        try {
          if (encryptionEnabled && !encryptionService) {
            throw new Error('tenant data encryption is enabled but TenantDataEncryptionService is unavailable')
          }

          schema = await inspectSchemas(db, ALL_STAFF_INSPECT_TABLES)
          const baseline = decision.kind === 'resume'
            ? decision.state.baseline
            : await captureStaffTableCounts(db, scope, schema)

          const nonEmptyCheck = checkNonEmptyGuard({
            decisionKind: decision.kind,
            existingCount: baseline.staff_team_members,
            allowNonEmpty: options.allowNonEmpty,
            tableLabel: 'staff_team_members',
          })
          if (!nonEmptyCheck.ok) {
            deps.writeError(`[staff:seed-perf] ${nonEmptyCheck.message}`)
            return SEED_PERF_EXIT.usage
          }

          await em.transactional(async (transactionalEm) => {
            await ensurePrereqs(transactionalEm, scope)
          })
          const dictionaries = await loadDicts(em, scope)
          const existingRoutingCategories = await loadRouting(em, scope)

          const setupBundle = buildStaffSetupBundle({
            profile,
            tier: options.tier,
            scope,
            namespace,
            anchor: anchorDate,
            teamCount: scaled.teamCount,
            projectCount: scaled.projectCount,
            owners,
            dictionaries,
            existingRoutingCategories,
          })

          ctx = {
            profile,
            tier: options.tier,
            seed: options.seed,
            anchor: anchorDate,
            scale: options.scale,
            scope,
            namespace,
            ...scaled,
            refs: setupBundle.refs,
          }

          const firstMemberId = buildMemberBatch(ctx, 0, 1).rows.staff_team_members[0]?.id
          if (decision.kind === 'fresh' && typeof firstMemberId === 'string') {
            const existingMembers = await countByColumnValues(
              db,
              'staff_team_members',
              'id',
              scope,
              [firstMemberId],
              { schema, includeDeleted: true },
            )
            const existingProjects = await countByColumnValues(
              db,
              'staff_time_projects',
              'code',
              scope,
              setupBundle.refs.projects.slice(0, 4).map((project) => project.code),
              { schema, includeDeleted: true },
            )
            const existingTags = await countByColumnValues(
              db,
              'staff_time_tags',
              'slug',
              scope,
              setupBundle.refs.tags.slice(0, 4).map((tag) => tag.slug),
              { schema, includeDeleted: true },
            )
            const collision = checkFreshCollisionGuard({
              decisionKind: decision.kind,
              existingRowCount: existingMembers + existingProjects + existingTags,
              conflictingKeys: [
                ...(existingMembers > 0 ? ['staff_team_members.id'] : []),
                ...(existingProjects > 0 ? ['staff_time_projects.code'] : []),
                ...(existingTags > 0 ? ['staff_time_tags.slug'] : []),
              ],
            })
            if (!collision.ok) {
              deps.writeError(`[staff:seed-perf] ${collision.message}`)
              return SEED_PERF_EXIT.usage
            }
          }

          const currentInputsChecksum = computeInputsChecksum({
            refs: {
              owners,
              activityTypes: dictionaries.activityTypes.map((entry) => entry.value),
              addressTypes: dictionaries.addressTypes.map((entry) => entry.value),
              supportCategories: dictionaries.supportCategories.map((entry) => entry.value),
            },
            encryptionEnabled,
          })

          const checksumGuard = checkInputsChecksumGuard({
            decisionKind: decision.kind,
            savedChecksum: decision.kind === 'resume' ? decision.state.inputsChecksum : undefined,
            currentChecksum: currentInputsChecksum,
            detail: 'owners, dictionaries, or encryption setting changed',
          })
          if (!checksumGuard.ok) {
            deps.writeError(`[staff:seed-perf] ${checksumGuard.message}`)
            return SEED_PERF_EXIT.usage
          }

          customFieldDefs = await loadCfDefs(em, scope, [
            E.staff.staff_team_member,
            E.staff.staff_team_member_activity,
          ])

          encryptor = createRowEncryptor({
            service: encryptionService,
            em,
            scope,
            schema,
            fallbackJsonbColumns: STAFF_JSONB_COLUMNS,
            customFields: {
              definitions: customFieldDefs,
              rowId: (draft) => customFieldRowId(namespace, draft),
              createdAt: anchorDate,
            },
          })

          if (decision.kind === 'resume') {
            state = decision.state
            deps.writeLine(
              `[staff:seed-perf] resuming at member ${state.progress.nextMemberIndex}/${ctx.memberCount}, task ${state.progress.nextTaskIndex}/${ctx.taskCount}, entry ${state.progress.nextEntryIndex}/${ctx.entryCount}, report ${state.progress.nextReportIndex}/${ctx.reportCount}`,
            )
            await encryptAndInsertSetup(db, encryptor, setupBundle, insertFn)
          } else {
            await encryptAndInsertSetup(db, encryptor, setupBundle, insertFn)
            const initialCounts = addCountDeltas(emptyStaffManifestCounts(), setupCounts(setupBundle))
            const initialProgress: StaffSeedProgress = {
              nextMemberIndex: 0,
              nextTaskIndex: 0,
              nextEntryIndex: 0,
              nextReportIndex: 0,
            }
            state = createInitialSeedState({
              identity,
              initialProgress,
              initialCounts,
              baseline,
              inputsChecksum: currentInputsChecksum,
              now: now(),
            })
            await writeSeedState(options.outDir, state)
          }
        } catch (error) {
          reportTelemetryError(error, { module: 'staff', code: 'staff.seed_perf_setup_failed' })
          deps.writeError(`[staff:seed-perf] setup failed: ${errorMessage(error)}`)
          return SEED_PERF_EXIT.resumable
        }

        try {
          for (const range of pendingBatchRanges(state.progress.nextMemberIndex, ctx.memberCount, options.batch)) {
            const batch = buildMemberBatch(ctx, range.start, range.end)
            const insertedCfCount = await encryptAndInsertMemberBatch(db, encryptor, batch, insertFn)
            state = advanceSeedState(state, {
              progress: { nextMemberIndex: range.end },
              countDelta: memberBatchCounts(batch, insertedCfCount),
              now: now(),
            })
            await writeSeedState(options.outDir, state)
            deps.writeLine(`[staff:seed-perf] members ${range.end}/${ctx.memberCount}`)
          }

          for (const range of pendingBatchRanges(state.progress.nextTaskIndex, ctx.taskCount, options.batch)) {
            const batch = buildTaskBatch(ctx, range.start, range.end)
            await encryptAndInsertTaskBatch(db, encryptor, batch, insertFn)
            state = advanceSeedState(state, {
              progress: { nextTaskIndex: range.end },
              countDelta: taskBatchCounts(batch),
              now: now(),
            })
            await writeSeedState(options.outDir, state)
            deps.writeLine(`[staff:seed-perf] tasks ${range.end}/${ctx.taskCount}`)
          }

          for (const range of pendingBatchRanges(state.progress.nextEntryIndex, ctx.entryCount, options.batch)) {
            const batch = buildEntryBatch(ctx, range.start, range.end)
            await encryptAndInsertEntryBatch(db, encryptor, batch, insertFn)
            state = advanceSeedState(state, {
              progress: { nextEntryIndex: range.end },
              countDelta: entryBatchCounts(batch),
              now: now(),
            })
            await writeSeedState(options.outDir, state)
            deps.writeLine(`[staff:seed-perf] entries ${range.end}/${ctx.entryCount}`)
          }

          for (const range of pendingBatchRanges(state.progress.nextReportIndex, ctx.reportCount, options.batch)) {
            const batch = buildReportBatch(ctx, range.start, range.end)
            await encryptAndInsertReportBatch(db, encryptor, batch, insertFn)
            state = advanceSeedState(state, {
              progress: { nextReportIndex: range.end },
              countDelta: reportBatchCounts(batch),
              now: now(),
            })
            await writeSeedState(options.outDir, state)
            deps.writeLine(`[staff:seed-perf] reports ${range.end}/${ctx.reportCount}`)
          }

          const finishedState = markInsertFinished(state, now())
          if (finishedState !== state) {
            state = finishedState
            await writeSeedState(options.outDir, state)
          }
        } catch (error) {
          reportTelemetryError(error, { module: 'staff', code: 'staff.seed_perf_insert_failed' })
          deps.writeError(
            `[staff:seed-perf] insert failed at member=${state.progress.nextMemberIndex} task=${state.progress.nextTaskIndex} entry=${state.progress.nextEntryIndex} report=${state.progress.nextReportIndex}: ${errorMessage(error)}`,
          )
          deps.writeError('[staff:seed-perf] re-run the same command with --resume to continue from the checkpoint')
          return SEED_PERF_EXIT.resumable
        }

        for (const column of encryptor.droppedColumns()) {
          deps.writeLine(
            `[staff:seed-perf] warning: encryption produced column ${column} that does not exist in the table; it was not written`,
          )
        }

        try {
          const manifest = buildStaffManifest(ctx, state.counts, {
            startedAt: state.startedAt,
            finishedAt: now(),
          })
          await writeManifest(options.outDir, manifest)
          await writeCatalog(options.outDir, buildStaffCatalog(ctx))
          deps.writeLine(`[staff:seed-perf] wrote manifest.json and catalog.json to ${options.outDir}`)
        } catch (error) {
          reportTelemetryError(error, { module: 'staff', code: 'staff.seed_perf_artifact_write_failed' })
          deps.writeError(`[staff:seed-perf] writing manifest/catalog failed: ${errorMessage(error)}`)
          return SEED_PERF_EXIT.resumable
        }

        let verifyResult: Awaited<ReturnType<typeof verifyStaffSeed>>
        try {
          verifyResult = await verifyFn({
            ctx,
            db,
            em: em.fork(),
            service: encryptionService,
            schema,
            customFieldDefs,
            expected: state.counts,
            baseline: state.baseline,
          })
        } catch (error) {
          reportTelemetryError(error, { module: 'staff', code: 'staff.seed_perf_verify_failed' })
          deps.writeError(`[staff:seed-perf] verification could not run: ${errorMessage(error)}`)
          return SEED_PERF_EXIT.verifyFailed
        }

        if (!verifyResult.ok) {
          deps.writeError(`[staff:seed-perf] verification failed (${verifyResult.failures.length} problems):`)
          for (const failure of verifyResult.failures.slice(0, 50)) {
            deps.writeError(`[staff:seed-perf]   ${failure}`)
          }
          return SEED_PERF_EXIT.verifyFailed
        }

        deps.writeLine(
          `[staff:seed-perf] verification passed (${verifyResult.checked.counts} table counts, ${verifyResult.checked.rows} sampled rows)`,
        )
        deps.writeLine(
          `[staff:seed-perf] next: yarn mercato search reindex --tenant ${scope.tenantId} --org ${scope.organizationId} --force`,
        )
        deps.writeLine(
          `[staff:seed-perf] then: yarn mercato query_index reindex --tenant ${scope.tenantId} --force`,
        )
        return SEED_PERF_EXIT.ok
      },
    )

    if (lockedResult === null) {
      deps.writeError('[staff:seed-perf] another seed-perf run already holds the lock for this scope or output directory')
      return SEED_PERF_EXIT.resumable
    }

    return lockedResult
  } catch (error) {
    reportTelemetryError(error, { module: 'staff', code: 'staff.seed_perf_unhandled_error' })
    deps.writeError(`[staff:seed-perf] unexpected failure: ${errorMessage(error)}`)
    return SEED_PERF_EXIT.resumable
  } finally {
    const disposable = container as unknown as { dispose?: () => Promise<void> }
    if (typeof disposable.dispose === 'function') {
      await disposable.dispose()
    }
  }
}
