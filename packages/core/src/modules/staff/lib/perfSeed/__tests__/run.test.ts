import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
} from 'kysely'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import {
  SEED_PERF_EXIT,
  type InsertRowsOptions,
  type PerfSeedDatabase,
  type PerfSeedDb,
  type SqlRow,
} from '@open-mercato/shared/lib/perfSeed'
import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import { runStaffPerfSeed, type StaffPerfSeedDeps } from '../run'
import { defaultStaffSeedDictionaries } from '../setup'
import { emptyStaffManifestCounts } from '../types'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'

function makeFakeDb(initialCount = 0, executedSql?: string[]): PerfSeedDb {
  const connection: DatabaseConnection = {
    executeQuery: async <R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> => {
      executedSql?.push(compiledQuery.sql)
      return { rows: [{ total: initialCount }] as unknown as R[] }
    },
    streamQuery: async function* () {
      return
    },
  }
  const driver: Driver = {
    init: async () => undefined,
    acquireConnection: async () => connection,
    beginTransaction: async () => undefined,
    commitTransaction: async () => undefined,
    rollbackTransaction: async () => undefined,
    releaseConnection: async () => undefined,
    destroy: async () => undefined,
  }
  return new Kysely<PerfSeedDatabase>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
}

function makeFakeContainer(db: PerfSeedDb): AppContainer {
  const em = {
    fork: () => em,
    getKysely: () => db,
    transactional: async <T>(fn: (tem: unknown) => Promise<T>) => fn(em),
  }
  return {
    hasRegistration: () => false,
    resolve: (key: string) => (key === 'em' ? em : null),
    dispose: async () => undefined,
  } as unknown as AppContainer
}

describe('staff perfSeed run orchestration', () => {
  let tmpDir: string
  const previousFlag = process.env.TENANT_DATA_ENCRYPTION

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'staff-perf-run-'))
    process.env.TENANT_DATA_ENCRYPTION = 'no'
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
    if (previousFlag === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = previousFlag
  })

  it('supports --dry-run without opening a container or writing files', async () => {
    const lines: string[] = []
    const errors: string[] = []
    const createContainer = jest.fn()

    const exitCode = await runStaffPerfSeed(
      ['--tenant', TENANT_ID, '--org', ORG_ID, '--tier', 'XS', '--scale', '0.1', '--dry-run', '--out-dir', tmpDir],
      {
        createContainer,
        writeLine: (line) => lines.push(line),
        writeError: (line) => errors.push(line),
      },
    )

    expect(exitCode).toBe(SEED_PERF_EXIT.ok)
    expect(createContainer).not.toHaveBeenCalled()
    expect(errors).toEqual([])
    expect(lines.some((line) => line.includes('dry run:'))).toBe(true)
    expect(lines.some((line) => line.includes('staff_team_members:'))).toBe(true)
  })

  it('rejects invalid tenant/org scope with exit code 2 before writing rows', async () => {
    const db = makeFakeDb(0)
    const errors: string[] = []
    const insertBatchRows = jest.fn()

    const exitCode = await runStaffPerfSeed(
      ['--tenant', TENANT_ID, '--org', ORG_ID, '--tier', 'XS', '--scale', '0.1', '--out-dir', tmpDir],
      {
        createContainer: async () => makeFakeContainer(db),
        writeLine: () => undefined,
        writeError: (line) => errors.push(line),
        validateScope: async () => 'The organization must be active and belong to the selected tenant.',
        insertBatchRows,
      },
    )

    expect(exitCode).toBe(SEED_PERF_EXIT.usage)
    expect(insertBatchRows).not.toHaveBeenCalled()
    expect(errors.some((line) => line.includes('organization must be active'))).toBe(true)
  })

  it('maps advisory lock contention (withPerfSeedLock returning null) to SEED_PERF_EXIT.resumable', async () => {
    const db = makeFakeDb(0)
    const errors: string[] = []

    const exitCode = await runStaffPerfSeed(
      ['--tenant', TENANT_ID, '--org', ORG_ID, '--tier', 'XS', '--scale', '0.1', '--out-dir', tmpDir],
      {
        createContainer: async () => makeFakeContainer(db),
        writeLine: () => undefined,
        writeError: (line) => errors.push(line),
        validateScope: async () => null,
        withLock: async () => null,
      },
    )

    expect(exitCode).toBe(SEED_PERF_EXIT.resumable)
    expect(errors.some((line) => line.includes('holds the lock'))).toBe(true)
  })

  it('refuses seeding into a non-empty tenant without --allow-non-empty', async () => {
    const db = makeFakeDb(5)
    const errors: string[] = []

    const exitCode = await runStaffPerfSeed(
      ['--tenant', TENANT_ID, '--org', ORG_ID, '--tier', 'XS', '--scale', '0.1', '--out-dir', tmpDir],
      {
        createContainer: async () => makeFakeContainer(db),
        writeLine: () => undefined,
        writeError: (line) => errors.push(line),
        validateScope: async () => null,
        withLock: async (_db, _input, fn) => fn(),
        inspectSchemas: async () => ({
          columns: new Map(),
          jsonbColumns: new Map(),
          softDeleteTables: new Set(),
        }),
      },
    )

    expect(exitCode).toBe(SEED_PERF_EXIT.usage)
    expect(errors.some((line) => line.includes('already contains 5 staff_team_members'))).toBe(true)
  })

  it('checkpoints after committed batches, reports error on mid-run failure, and resumes cleanly with explicit PK conflict target', async () => {
    const executedSql: string[] = []
    const db = makeFakeDb(0, executedSql)
    const insertedCalls: Array<{ table: string; count: number; onConflict?: InsertRowsOptions['onConflict'] }> = []
    let failOnce = true
    const reportedErrors: unknown[] = []
    const unregisterReporter = registerTelemetryErrorReporter((error) => {
      reportedErrors.push(error)
    })

    const baseDeps = (): StaffPerfSeedDeps => ({
      createContainer: async () => makeFakeContainer(db),
      writeLine: () => undefined,
      writeError: () => undefined,
      validateScope: async () => null,
      ensurePrerequisites: async () => undefined,
      loadDictionaries: async () => defaultStaffSeedDictionaries(),
      loadExistingRoutingCategories: async () => new Set(),
      loadCustomFieldDefs: async () => new Map(),
      withLock: async (_db, _input, fn) => fn(),
      inspectSchemas: async () => ({
        columns: new Map(),
        jsonbColumns: new Map(),
        softDeleteTables: new Set(['staff_team_members', 'staff_time_projects', 'staff_time_tags']),
      }),
      insertBatchRows: async (_trx, table: string, rows: readonly SqlRow[], opts?: InsertRowsOptions) => {
        if (failOnce && table === 'staff_time_tasks') {
          failOnce = false
          throw new Error('simulated transient DB disconnect')
        }
        insertedCalls.push({ table, count: rows.length, onConflict: opts?.onConflict })
        return rows.length
      },
      verify: async () => ({ ok: true, failures: [], checked: { counts: 26, rows: 20 } }),
    })

    try {
      const commonArgs = [
        '--tenant', TENANT_ID,
        '--org', ORG_ID,
        '--tier', 'XS',
        '--scale', '0.1',
        '--batch', '4',
        '--anchor', '2026-11-26',
        '--out-dir', tmpDir,
      ]

      const firstExit = await runStaffPerfSeed(commonArgs, baseDeps())
      expect(firstExit).toBe(SEED_PERF_EXIT.resumable)
      expect(reportedErrors.length).toBeGreaterThan(0)

      // Fresh collision guard queries must check including soft-deleted rows (no `deleted_at is null`)
      const collisionQueries = executedSql.filter(
        (query) => /"id" in \(/i.test(query) || /"code" in \(/i.test(query) || /"slug" in \(/i.test(query),
      )
      expect(collisionQueries.length).toBeGreaterThanOrEqual(13)
      for (const query of collisionQueries) {
        expect(query.toLowerCase()).not.toContain('deleted_at is null')
      }

      const checkpointRaw = JSON.parse(await fs.readFile(path.join(tmpDir, 'seed-state.json'), 'utf8'))
      expect(checkpointRaw.progress.nextMemberIndex).toBe(10)
      expect(checkpointRaw.progress.nextTaskIndex).toBe(0)
      expect(checkpointRaw.insertFinishedAt).toBeNull()

      // Every insertRows call MUST specify explicit PK conflict target `{ columns: ['id'] }`
      expect(insertedCalls.length).toBeGreaterThan(0)
      for (const call of insertedCalls) {
        expect(call.onConflict).toEqual({ columns: ['id'] })
      }

      const secondExit = await runStaffPerfSeed([...commonArgs, '--resume'], baseDeps())
      expect(secondExit).toBe(SEED_PERF_EXIT.ok)

      const finalState = JSON.parse(await fs.readFile(path.join(tmpDir, 'seed-state.json'), 'utf8'))
      expect(finalState.insertFinishedAt).toBeTruthy()
      expect(finalState.progress.nextTaskIndex).toBe(16)
      expect(finalState.progress.nextEntryIndex).toBe(30)
      expect(finalState.progress.nextReportIndex).toBe(4)

      const manifest = JSON.parse(await fs.readFile(path.join(tmpDir, 'manifest.json'), 'utf8'))
      const catalog = JSON.parse(await fs.readFile(path.join(tmpDir, 'catalog.json'), 'utf8'))
      expect(manifest.suite).toBe('staff')
      expect(manifest.counts.staff_team_members).toBe(10)
      expect(catalog.suite).toBe('staff')
      expect(catalog.members.all).toHaveLength(10)
    } finally {
      unregisterReporter()
    }
  })

  it('does not call ensurePrerequisites when fresh collision guard or resume checksum guard fails', async () => {
    const ensurePrereqsSpy = jest.fn(async () => undefined)
    const collidingDb = makeFakeDb(1)
    const errors: string[] = []
    const collisionExit = await runStaffPerfSeed(
      [
        '--tenant', TENANT_ID,
        '--org', ORG_ID,
        '--tier', 'XS',
        '--scale', '0.1',
        '--anchor', '2026-11-26',
        '--allow-non-empty',
        '--out-dir', tmpDir,
      ],
      {
        createContainer: async () => makeFakeContainer(collidingDb),
        writeLine: () => undefined,
        writeError: (line) => errors.push(line),
        validateScope: async () => null,
        ensurePrerequisites: ensurePrereqsSpy,
        loadDictionaries: async () => defaultStaffSeedDictionaries(),
        loadExistingRoutingCategories: async () => new Set(),
        loadCustomFieldDefs: async () => new Map(),
        withLock: async (_db, _input, fn) => fn(),
        inspectSchemas: async () => ({
          columns: new Map(),
          jsonbColumns: new Map(),
          softDeleteTables: new Set(),
        }),
      },
    )
    expect(collisionExit).toBe(SEED_PERF_EXIT.usage)
    expect(ensurePrereqsSpy).not.toHaveBeenCalled()
    expect(errors.some((line) => line.includes('staff_teams.id') || line.includes('staff_team_members.id'))).toBe(true)

    // Resume with drifted inputsChecksum must also fail with exit code 2 before calling ensurePrerequisites
    await fs.writeFile(
      path.join(tmpDir, 'seed-state.json'),
      JSON.stringify({
        version: 1,
        inputsChecksum: '0'.repeat(64),
        startedAt: '2026-11-26T00:00:00.000Z',
        updatedAt: '2026-11-26T00:00:01.000Z',
        insertFinishedAt: null,
        identity: {
          suite: 'staff',
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          tier: 'XS',
          profile: 'perf-v1',
          seed: 42,
          anchor: '2026-11-26',
          scale: 0.1,
          teamCount: 3,
          projectCount: 4,
          memberCount: 10,
          taskCount: 16,
          entryCount: 30,
          reportCount: 4,
        },
        progress: {
          nextMemberIndex: 4,
          nextTaskIndex: 0,
          nextEntryIndex: 0,
          nextReportIndex: 0,
        },
        baseline: emptyStaffManifestCounts(),
        counts: {
          ...emptyStaffManifestCounts(),
          staff_teams: 3,
          staff_team_roles: 9,
          staff_team_members: 4,
          staff_time_projects: 4,
        },
      }),
    )

    const resumeErrors: string[] = []
    const resumeExit = await runStaffPerfSeed(
      [
        '--tenant', TENANT_ID,
        '--org', ORG_ID,
        '--tier', 'XS',
        '--scale', '0.1',
        '--anchor', '2026-11-26',
        '--resume',
        '--out-dir', tmpDir,
      ],
      {
        createContainer: async () => makeFakeContainer(makeFakeDb(0)),
        writeLine: () => undefined,
        writeError: (line) => resumeErrors.push(line),
        validateScope: async () => null,
        ensurePrerequisites: ensurePrereqsSpy,
        loadDictionaries: async () => defaultStaffSeedDictionaries(),
        loadExistingRoutingCategories: async () => new Set(),
        loadCustomFieldDefs: async () => new Map(),
        withLock: async (_db, _input, fn) => fn(),
        inspectSchemas: async () => ({
          columns: new Map(),
          jsonbColumns: new Map(),
          softDeleteTables: new Set(),
        }),
      },
    )
    expect(resumeExit).toBe(SEED_PERF_EXIT.usage)
    expect(ensurePrereqsSpy).not.toHaveBeenCalled()
    expect(resumeErrors.some((line) => /checksum|changed/i.test(line))).toBe(true)
  })
})
