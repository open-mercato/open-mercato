const validatePerfSeedScopeMock = jest.fn()
const loadTenantOwnerIdsMock = jest.fn()
const withPerfSeedLockMock = jest.fn()
const inspectTableSchemasMock = jest.fn()
const insertRowsMock = jest.fn()
const countByColumnValuesMock = jest.fn()
const captureTableCountsMock = jest.fn()
const verifySeedMock = jest.fn()
const reportErrorMock = jest.fn()

jest.mock('../setup', () => {
  const actual = jest.requireActual('../setup')
  return {
    ...actual,
    validatePerfSeedScope: (...args: unknown[]) => validatePerfSeedScopeMock(...args),
    loadTenantOwnerIds: (...args: unknown[]) => loadTenantOwnerIdsMock(...args),
  }
})

jest.mock('../verify', () => {
  const actual = jest.requireActual('../verify')
  return {
    ...actual,
    captureTableCounts: (...args: unknown[]) => captureTableCountsMock(...args),
    verifySeed: (...args: unknown[]) => verifySeedMock(...args),
  }
})

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => reportErrorMock(...args),
}))

jest.mock('@open-mercato/shared/lib/perfSeed', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/perfSeed')
  return {
    ...actual,
    withPerfSeedLock: (...args: unknown[]) => withPerfSeedLockMock(...args),
    inspectTableSchemas: (...args: unknown[]) => inspectTableSchemasMock(...args),
    insertRows: (...args: unknown[]) => insertRowsMock(...args),
    countByColumnValues: (...args: unknown[]) => countByColumnValuesMock(...args),
  }
})

import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { SEED_PERF_EXIT, type TableSchemaInfo } from '@open-mercato/shared/lib/perfSeed'
import { runPerfSeed, type PerfSeedDeps } from '../run'
import { emptyManifestCounts, MESSAGES_JSONB_COLUMNS } from '../types'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const OWNER_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const OWNER_2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
const ORIGINAL_ENCRYPTION = process.env.TENANT_DATA_ENCRYPTION

const hashToken = (raw: string) => createHash('sha256').update(`run-test:${raw}`).digest('hex')

function createMockContainer() {
  const trx = {}
  const db = {
    transaction: () => ({
      execute: async (fn: (tx: unknown) => Promise<void>) => fn(trx),
    }),
  }
  const em = {
    fork: () => em,
    getKysely: () => db,
  }
  const container = {
    hasRegistration: () => false,
    resolve: (name: string) => {
      if (name === 'em') return em
      return null
    },
    dispose: jest.fn(async () => undefined),
  } as unknown as AppContainer
  return { container, em, db }
}

function makeSchema(): TableSchemaInfo {
  return {
    columns: new Map(),
    jsonbColumns: new Map([
      ['messages', new Set(MESSAGES_JSONB_COLUMNS.messages)],
      ['message_objects', new Set(MESSAGES_JSONB_COLUMNS.message_objects)],
    ]),
    softDeleteTables: new Set(['messages', 'message_recipients', 'message_channel_inbox_states']),
  }
}

let tempDir: string

beforeEach(async () => {
  process.env.TENANT_DATA_ENCRYPTION = 'false'
  tempDir = await mkdtemp(path.join(os.tmpdir(), 'messages-perf-seed-run-'))
  validatePerfSeedScopeMock.mockReset().mockResolvedValue(null)
  loadTenantOwnerIdsMock.mockReset().mockResolvedValue([OWNER_1, OWNER_2])
  withPerfSeedLockMock
    .mockReset()
    .mockImplementation(async (_db: unknown, _input: unknown, fn: () => Promise<number>) => fn())
  inspectTableSchemasMock.mockReset().mockResolvedValue(makeSchema())
  insertRowsMock.mockReset().mockResolvedValue(0)
  countByColumnValuesMock.mockReset().mockResolvedValue(0)
  captureTableCountsMock.mockReset().mockResolvedValue(emptyManifestCounts())
  verifySeedMock.mockReset().mockResolvedValue({ ok: true, failures: [], checked: { counts: 9, rows: 10 } })
  reportErrorMock.mockReset()
})

afterEach(async () => {
  if (ORIGINAL_ENCRYPTION === undefined) delete process.env.TENANT_DATA_ENCRYPTION
  else process.env.TENANT_DATA_ENCRYPTION = ORIGINAL_ENCRYPTION
  await rm(tempDir, { recursive: true, force: true })
})

function createDeps() {
  const stdout: string[] = []
  const stderr: string[] = []
  const { container } = createMockContainer()
  const createContainer = jest.fn(async () => container)
  const deps: PerfSeedDeps = {
    createContainer,
    writeLine: (line) => stdout.push(line),
    writeError: (line) => stderr.push(line),
    now: () => new Date('2026-11-26T12:00:00.000Z'),
    cwd: tempDir,
    hashToken,
  }
  return { deps, stdout, stderr, createContainer }
}

describe('messages perfSeed run orchestration', () => {
  it('supports --dry-run without opening a database container', async () => {
    const { deps, stdout, createContainer } = createDeps()
    const exit = await runPerfSeed(
      ['--tenant', TENANT_ID, '--org', ORG_ID, '--tier', 'XS', '--scale', '0.1', '--dry-run'],
      deps,
    )
    expect(exit).toBe(SEED_PERF_EXIT.ok)
    expect(createContainer).not.toHaveBeenCalled()
    expect(stdout.some((line) => line.includes('dry run:'))).toBe(true)
    expect(stdout.some((line) => line.includes('messages:'))).toBe(true)
  })

  it('refuses invalid scope, lock contention, non-empty tenant, and fresh-run soft-deleted collisions', async () => {
    const outDir = path.join(tempDir, 'out')

    // Scope failure
    validatePerfSeedScopeMock.mockResolvedValueOnce(
      'The organization must be active and belong to the selected tenant.',
    )
    const scopeRun = createDeps()
    expect(
      await runPerfSeed(
        ['--tenant', TENANT_ID, '--org', ORG_ID, '--tier', 'XS', '--scale', '0.04', '--out-dir', outDir],
        scopeRun.deps,
      ),
    ).toBe(SEED_PERF_EXIT.usage)

    // Lock contention -> SEED_PERF_EXIT.resumable (4)
    withPerfSeedLockMock.mockResolvedValueOnce(null)
    const lockRun = createDeps()
    expect(
      await runPerfSeed(
        ['--tenant', TENANT_ID, '--org', ORG_ID, '--tier', 'XS', '--scale', '0.04', '--out-dir', outDir],
        lockRun.deps,
      ),
    ).toBe(SEED_PERF_EXIT.resumable)
    expect(lockRun.stderr.some((line) => line.includes('Another seed run'))).toBe(true)

    // Non-empty tenant without --allow-non-empty
    captureTableCountsMock.mockResolvedValueOnce({ ...emptyManifestCounts(), messages: 5 })
    const nonEmptyRun = createDeps()
    expect(
      await runPerfSeed(
        ['--tenant', TENANT_ID, '--org', ORG_ID, '--tier', 'XS', '--scale', '0.04', '--out-dir', outDir],
        nonEmptyRun.deps,
      ),
    ).toBe(SEED_PERF_EXIT.usage)
    expect(nonEmptyRun.stderr.some((line) => line.includes('--allow-non-empty'))).toBe(true)

    // Fresh collision guard checks includeDeleted: true even with --allow-non-empty
    countByColumnValuesMock.mockResolvedValueOnce(1)
    const collisionRun = createDeps()
    expect(
      await runPerfSeed(
        [
          '--tenant',
          TENANT_ID,
          '--org',
          ORG_ID,
          '--tier',
          'XS',
          '--scale',
          '0.04',
          '--allow-non-empty',
          '--out-dir',
          outDir,
        ],
        collisionRun.deps,
      ),
    ).toBe(SEED_PERF_EXIT.usage)
    expect(countByColumnValuesMock).toHaveBeenCalledWith(
      expect.anything(),
      'messages',
      'id',
      { tenantId: TENANT_ID, organizationId: ORG_ID },
      [expect.any(String)],
      expect.objectContaining({ scopeMode: 'org', includeDeleted: true }),
    )
  })

  it('commits checkpoints per batch, reports errors on interruption, resumes cleanly, and rejects input drift', async () => {
    const outDir = path.join(tempDir, 'resume-out')
    const ownersFile = path.join(tempDir, 'owners.json')
    await writeFile(ownersFile, JSON.stringify({ owners: [{ userId: OWNER_1 }, { userId: OWNER_2 }] }))

    // Fail on the 2nd batch (after 1st batch committed 4 threads)
    let messageInsertCalls = 0
    insertRowsMock.mockImplementation(async (_trx: unknown, table: string) => {
      if (table === 'messages') {
        messageInsertCalls += 1
        if (messageInsertCalls === 2) throw new Error('Simulated DB disconnect')
      }
      return 1
    })

    const baseArgs = [
      '--tenant',
      TENANT_ID,
      '--org',
      ORG_ID,
      '--tier',
      'XS',
      '--scale',
      '0.04',
      '--batch',
      '4',
      '--anchor',
      '2026-11-26',
      '--owners-file',
      ownersFile,
      '--out-dir',
      outDir,
    ]

    const firstRun = createDeps()
    const firstExit = await runPerfSeed(baseArgs, firstRun.deps)
    expect(firstExit).toBe(SEED_PERF_EXIT.resumable)
    expect(reportErrorMock).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ module: 'messages', code: 'messages.perf_seed_insert_failed' }),
    )

    // Verify every insert call used explicit PK conflict target
    for (const call of insertRowsMock.mock.calls) {
      expect(call[3]).toEqual({ onConflict: { columns: ['id'] } })
    }

    const checkpoint = JSON.parse(await readFile(path.join(outDir, 'seed-state.json'), 'utf8')) as {
      progress: { nextThreadIndex: number }
      insertFinishedAt: string | null
    }
    expect(checkpoint.progress.nextThreadIndex).toBe(4)
    expect(checkpoint.insertFinishedAt).toBeNull()

    // Resume with changed owners -> refused by inputsChecksum guard
    const otherOwnersFile = path.join(tempDir, 'owners-changed.json')
    await writeFile(otherOwnersFile, JSON.stringify({ owners: [{ userId: OWNER_1 }] }))
    const driftRun = createDeps()
    const driftExit = await runPerfSeed(
      [
        ...baseArgs.filter((arg) => arg !== ownersFile),
        '--owners-file',
        otherOwnersFile,
        '--resume',
      ],
      driftRun.deps,
    )
    expect(driftExit).toBe(SEED_PERF_EXIT.usage)
    expect(driftRun.stderr.some((line) => line.includes('Checkpoint inputs changed'))).toBe(true)

    // Resume with original owners succeeds and finishes remaining threads (4..10)
    insertRowsMock.mockReset().mockResolvedValue(1)
    const resumeRun = createDeps()
    const resumeExit = await runPerfSeed([...baseArgs, '--resume'], resumeRun.deps)
    expect(resumeExit).toBe(SEED_PERF_EXIT.ok)
    expect(resumeRun.stdout.some((line) => line.includes('resuming at thread 4/10'))).toBe(true)
    expect(resumeRun.stdout.some((line) => line.includes('verification passed'))).toBe(true)

    const finalState = JSON.parse(await readFile(path.join(outDir, 'seed-state.json'), 'utf8')) as {
      progress: { nextThreadIndex: number }
      insertFinishedAt: string | null
    }
    expect(finalState.progress.nextThreadIndex).toBe(10)
    expect(finalState.insertFinishedAt).toBeTruthy()

    const manifest = JSON.parse(await readFile(path.join(outDir, 'manifest.json'), 'utf8')) as {
      suite: string
      counts: { messages: number }
    }
    expect(manifest.suite).toBe('messages')
    expect(manifest.counts.messages).toBeGreaterThanOrEqual(10)

    const catalog = JSON.parse(await readFile(path.join(outDir, 'catalog.json'), 'utf8')) as {
      suite: string
      searchTerms: { unique: unknown[]; common: unknown[]; prefix: unknown[]; noMatch: unknown[] }
    }
    expect(catalog.suite).toBe('messages')
    expect(catalog.searchTerms.noMatch.length).toBeGreaterThan(0)
  })

  it('registers seed-perf in cli.ts with tenant-or-maintenance access and sets process.exitCode', async () => {
    const { default: commands } = await import('../../../cli')
    const seedPerf = commands.find((entry) => entry.command === 'seed-perf')
    expect(seedPerf).toBeDefined()
    expect(seedPerf?.databaseAccess).toBe('tenant-or-maintenance')

    const originalExitCode = process.exitCode
    const stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true)
    try {
      await seedPerf?.run([
        '--tenant',
        TENANT_ID,
        '--org',
        ORG_ID,
        '--tier',
        'XS',
        '--scale',
        '0.1',
        '--dry-run',
      ])
      expect(process.exitCode).toBe(SEED_PERF_EXIT.ok)
      expect(stdoutSpy).toHaveBeenCalledWith(expect.stringContaining('[messages:seed-perf] dry run:'))
    } finally {
      stdoutSpy.mockRestore()
      process.exitCode = originalExitCode
    }
  })
})
