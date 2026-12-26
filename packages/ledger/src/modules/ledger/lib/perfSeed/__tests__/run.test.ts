/** @jest-environment node */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import {
  MANIFEST_FILE_NAME,
  CATALOG_FILE_NAME,
  STATE_FILE_NAME,
  SEED_PERF_EXIT,
  parseAnchorDate,
  type PerfSeedDb,
  type TableSchemaInfo,
} from '@open-mercato/shared/lib/perfSeed'

const mockValidateScope = jest.fn()
const mockEnsureSetup = jest.fn()
const mockReadNextSequenceStart = jest.fn()
const mockLoadLinkedRefs = jest.fn()
const mockVerifySeed = jest.fn()
const mockCaptureCounts = jest.fn()
const mockWithPerfSeedLock = jest.fn()
const mockInspectTableSchemas = jest.fn()
const mockInsertRows = jest.fn()
const mockCountByColumnValues = jest.fn()
const mockReportTelemetryError = jest.fn()

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => mockReportTelemetryError(...args),
}))

jest.mock('@open-mercato/shared/lib/perfSeed', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/perfSeed')
  return {
    ...actual,
    withPerfSeedLock: (...args: unknown[]) => mockWithPerfSeedLock(...args),
    inspectTableSchemas: (...args: unknown[]) => mockInspectTableSchemas(...args),
    insertRows: (...args: unknown[]) => mockInsertRows(...args),
    countByColumnValues: (...args: unknown[]) => mockCountByColumnValues(...args),
  }
})

jest.mock('../setup', () => {
  const actual = jest.requireActual('../setup')
  return {
    ...actual,
    validateLedgerPerfSeedScope: (...args: unknown[]) => mockValidateScope(...args),
    ensureLedgerPerfSetup: (...args: unknown[]) => mockEnsureSetup(...args),
    readNextSequenceStart: (...args: unknown[]) => mockReadNextSequenceStart(...args),
  }
})

jest.mock('../links', () => ({
  loadLedgerLinkedRefs: (...args: unknown[]) => mockLoadLinkedRefs(...args),
}))

jest.mock('../verify', () => ({
  captureLedgerTableCounts: (...args: unknown[]) => mockCaptureCounts(...args),
  verifyLedgerSeed: (...args: unknown[]) => mockVerifySeed(...args),
}))

import { ledgerNamespace } from '../generator'
import { LEDGER_PERF_PROFILES, resolveCostCenterCount, resolveExtraAccountCount } from '../profile'
import { runPerfSeed } from '../run'
import { buildPlaceholderRefs } from '../setup'
import { ALL_LEDGER_SEED_TABLES, emptyManifestCounts } from '../types'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const ANCHOR_ISO = '2026-11-26'

function makeSchema(): TableSchemaInfo {
  const columns = new Map<string, Set<string>>()
  for (const table of ALL_LEDGER_SEED_TABLES) {
    columns.set(table, new Set(['id', 'tenant_id', 'organization_id']))
  }
  return {
    columns,
    jsonbColumns: new Map([
      ['journal_entry_lines', new Set(['contractor_snapshot'])],
      ['ledger_idempotency_receipts', new Set(['response_body'])],
    ]),
    softDeleteTables: new Set(['fiscal_periods', 'ledger_account_types', 'ledger_accounts']),
  }
}

function makeFakeContainer() {
  const db = {
    transaction: () => ({
      execute: async <T,>(fn: (trx: PerfSeedDb) => Promise<T>) => fn(db as unknown as PerfSeedDb),
    }),
  }
  const em = {
    fork: () => em,
    getKysely: () => db,
    transactional: async <T,>(fn: (tem: typeof em) => Promise<T>) => fn(em),
  }
  const container = {
    hasRegistration: () => false,
    resolve: () => em,
    dispose: jest.fn(async () => {}),
  }
  return { container: container as unknown as AppContainer, dispose: container.dispose }
}

describe('ledger perfSeed run orchestration', () => {
  const originalToggle = process.env.TENANT_DATA_ENCRYPTION

  beforeEach(() => {
    jest.clearAllMocks()
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    mockValidateScope.mockResolvedValue(null)
    mockReadNextSequenceStart.mockResolvedValue(1)
    mockInspectTableSchemas.mockResolvedValue(makeSchema())
    mockCaptureCounts.mockResolvedValue(emptyManifestCounts())
    mockCountByColumnValues.mockResolvedValue(0)
    mockInsertRows.mockResolvedValue(0)
    mockLoadLinkedRefs.mockResolvedValue({ mode: 'synthetic', invoices: [], orders: [], pools: [] })
    mockWithPerfSeedLock.mockImplementation(async (_db, _input, fn: () => Promise<number>) => fn())
    mockVerifySeed.mockResolvedValue({
      ok: true,
      failures: [],
      checked: { counts: 12, rows: 30, balanceChecked: true },
    })

    mockEnsureSetup.mockImplementation(async (input: {
      namespace: string
      profile: (typeof LEDGER_PERF_PROFILES)['perf-v1']
      anchor: Date
      owners: string[]
      extraAccountCount: number
      costCenterCount: number
      startingSequenceNumber: number
      linked: { mode: 'synthetic' | 'linked'; invoices: unknown[]; orders: unknown[]; pools: unknown[] }
    }) => {
      const refs = buildPlaceholderRefs({
        namespace: input.namespace,
        profile: input.profile,
        anchor: input.anchor,
        owners: input.owners,
        extraAccountCount: input.extraAccountCount,
        costCenterCount: input.costCenterCount,
        linked: input.linked as never,
      })
      refs.startingSequenceNumber = input.startingSequenceNumber
      return {
        refs,
        setupCounts: {
          fiscalPeriods: refs.periods.length,
          accountGroups: refs.groups.length,
          accountTypes: refs.accountTypes.length,
          accounts: refs.accounts.length,
          journalEntrySequences: 1,
          scopeStates: 1,
        },
      }
    })
  })

  afterEach(() => {
    if (originalToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = originalToggle
  })

  it('supports --dry-run without opening a DB container', async () => {
    const createContainer = jest.fn()
    const lines: string[] = []
    const errors: string[] = []

    const exit = await runPerfSeed(
      ['--tenant', TENANT_ID, '--org', ORG_ID, '--tier', 'XS', '--scale', '0.1', '--anchor', ANCHOR_ISO, '--dry-run'],
      {
        createContainer,
        writeLine: (line) => lines.push(line),
        writeError: (line) => errors.push(line),
      },
    )

    expect(exit).toBe(SEED_PERF_EXIT.ok)
    expect(createContainer).not.toHaveBeenCalled()
    expect(errors).toEqual([])
    expect(lines.some((line) => line.includes('dry run:'))).toBe(true)
    expect(lines.some((line) => line.includes('journalEntries: 20'))).toBe(true)
  })

  it('refuses cross-tenant org/owner via scope validation before acquiring lock or writing', async () => {
    mockValidateScope.mockResolvedValueOnce('The organization must be active and belong to the selected tenant.')
    const { container } = makeFakeContainer()
    const errors: string[] = []

    const exit = await runPerfSeed(
      ['--tenant', TENANT_ID, '--org', ORG_ID, '--tier', 'XS', '--scale', '0.05', '--anchor', ANCHOR_ISO],
      {
        createContainer: async () => container,
        writeLine: () => {},
        writeError: (line) => errors.push(line),
      },
    )

    expect(exit).toBe(SEED_PERF_EXIT.usage)
    expect(mockWithPerfSeedLock).not.toHaveBeenCalled()
    expect(mockInsertRows).not.toHaveBeenCalled()
    expect(errors.some((line) => line.includes('active and belong to the selected tenant'))).toBe(true)
  })

  it('maps advisory lock contention (null) to SEED_PERF_EXIT.resumable', async () => {
    mockWithPerfSeedLock.mockResolvedValueOnce(null)
    const { container } = makeFakeContainer()
    const errors: string[] = []

    const exit = await runPerfSeed(
      ['--tenant', TENANT_ID, '--org', ORG_ID, '--tier', 'XS', '--scale', '0.05', '--anchor', ANCHOR_ISO],
      {
        createContainer: async () => container,
        writeLine: () => {},
        writeError: (line) => errors.push(line),
      },
    )

    expect(exit).toBe(SEED_PERF_EXIT.resumable)
    expect(errors.some((line) => line.includes('Another seed run'))).toBe(true)
  })

  it('enforces non-empty guard and fresh-run collision guard with includeDeleted: true', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ledger-run-guard-'))
    try {
      const { container } = makeFakeContainer()
      mockCaptureCounts.mockResolvedValueOnce({ ...emptyManifestCounts(), journalEntries: 5 })
      const errors1: string[] = []
      const exit1 = await runPerfSeed(
        ['--tenant', TENANT_ID, '--org', ORG_ID, '--tier', 'XS', '--scale', '0.05', '--anchor', ANCHOR_ISO, '--out-dir', tmpDir],
        {
          createContainer: async () => container,
          writeLine: () => {},
          writeError: (line) => errors1.push(line),
        },
      )
      expect(exit1).toBe(SEED_PERF_EXIT.usage)
      expect(errors1.some((line) => line.includes('--allow-non-empty'))).toBe(true)

      // With --allow-non-empty, fresh collision guard triggers and passes includeDeleted: true
      mockCaptureCounts.mockResolvedValueOnce({ ...emptyManifestCounts(), journalEntries: 5 })
      mockCountByColumnValues.mockResolvedValueOnce(1)
      const errors2: string[] = []
      const exit2 = await runPerfSeed(
        [
          '--tenant', TENANT_ID, '--org', ORG_ID, '--tier', 'XS', '--scale', '0.05',
          '--anchor', ANCHOR_ISO, '--allow-non-empty', '--out-dir', tmpDir,
        ],
        {
          createContainer: async () => container,
          writeLine: () => {},
          writeError: (line) => errors2.push(line),
        },
      )
      expect(exit2).toBe(SEED_PERF_EXIT.usage)
      expect(mockCountByColumnValues).toHaveBeenCalledWith(
        expect.anything(),
        'journal_entries',
        'id',
        { tenantId: TENANT_ID, organizationId: ORG_ID },
        expect.any(Array),
        expect.objectContaining({ includeDeleted: true }),
      )
      expect(errors2.some((line) => line.includes('already have rows'))).toBe(true)
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('checkpoints after each committed batch, resumes cleanly, preserves startingSequenceNumber, and rejects checksum drift', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ledger-run-resume-'))
    try {
      const { container } = makeFakeContainer()
      const baseArgs = [
        '--tenant', TENANT_ID,
        '--org', ORG_ID,
        '--tier', 'XS',
        '--scale', '0.05',
        '--batch', '4',
        '--anchor', ANCHOR_ISO,
        '--out-dir', tmpDir,
      ]

      // Fail on the 2nd journal_entries batch insert (after batch 1 committed + checkpointed!)
      let entryInsertCalls = 0
      mockInsertRows.mockImplementation(async (_trx, table: string, rows: unknown[], opts?: { onConflict?: { columns?: string[] } }) => {
        expect(opts?.onConflict?.columns).toEqual(['id'])
        if (table === 'journal_entries') {
          entryInsertCalls += 1
          if (entryInsertCalls === 2) {
            throw new Error('SIMULATED_CRASH_BATCH_2')
          }
        }
        return rows.length
      })

      const err1: string[] = []
      const firstExit = await runPerfSeed(baseArgs, {
        createContainer: async () => container,
        writeLine: () => {},
        writeError: (line) => err1.push(line),
      })
      expect(firstExit).toBe(SEED_PERF_EXIT.resumable)
      expect(mockReportTelemetryError).toHaveBeenCalledTimes(1)
      expect(err1.some((line) => line.includes('SIMULATED_CRASH_BATCH_2'))).toBe(true)

      const checkpointAfterCrash = JSON.parse(await readFile(path.join(tmpDir, STATE_FILE_NAME), 'utf8'))
      expect(checkpointAfterCrash.progress.nextEntryIndex).toBe(4)
      expect(checkpointAfterCrash.identity.startingSequenceNumber).toBe(1)

      // Resume with DB now having higher max sequence (should keep startingSequenceNumber = 1 from checkpoint!)
      mockReadNextSequenceStart.mockResolvedValue(99)
      mockInsertRows.mockImplementation(async (_trx, _table: string, rows: unknown[], opts?: { onConflict?: { columns?: string[] } }) => {
        expect(opts?.onConflict?.columns).toEqual(['id'])
        return rows.length
      })

      const lines2: string[] = []
      const err2: string[] = []
      const resumeExit = await runPerfSeed([...baseArgs, '--resume'], {
        createContainer: async () => container,
        writeLine: (line) => lines2.push(line),
        writeError: (line) => err2.push(line),
      })
      expect(err2).toEqual([])
      expect(resumeExit).toBe(SEED_PERF_EXIT.ok)
      expect(lines2.some((line) => line.includes('resuming at entries=4/10'))).toBe(true)
      expect(lines2.some((line) => line.includes('verification passed'))).toBe(true)

      const manifest = JSON.parse(await readFile(path.join(tmpDir, MANIFEST_FILE_NAME), 'utf8'))
      const catalog = JSON.parse(await readFile(path.join(tmpDir, CATALOG_FILE_NAME), 'utf8'))
      expect(manifest.counts.journalEntries).toBe(10)
      expect(catalog.journalEntries.sequenceRange).toEqual({ first: 1, last: 10 })

      // Resume with changed inputs (encryption toggled) -> refused with SEED_PERF_EXIT.usage
      process.env.TENANT_DATA_ENCRYPTION = 'yes'
      // Provide fake service so we hit checksum check rather than missing service
      const encContainer = {
        hasRegistration: (key: string) => key === 'tenantEncryptionService',
        resolve: (key: string) =>
          key === 'tenantEncryptionService'
            ? { getEncryptedFieldNames: async () => [], encryptEntityPayload: async (_e: string, p: unknown) => p }
            : (container as unknown as { resolve: (k: string) => unknown }).resolve(key),
        dispose: async () => {},
      } as unknown as AppContainer

      const err3: string[] = []
      const driftExit = await runPerfSeed([...baseArgs, '--resume'], {
        createContainer: async () => encContainer,
        writeLine: () => {},
        writeError: (line) => err3.push(line),
      })
      expect(driftExit).toBe(SEED_PERF_EXIT.usage)
      expect(err3.some((line) => line.includes('Checkpoint inputs changed'))).toBe(true)
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('namespace helper produces stable placeholder refs for test sanity', () => {
    const profile = LEDGER_PERF_PROFILES['perf-v1']
    const ns = ledgerNamespace({ profile, seed: 42, scope: { tenantId: TENANT_ID, organizationId: ORG_ID } })
    const refs = buildPlaceholderRefs({
      namespace: ns,
      profile,
      anchor: parseAnchorDate(ANCHOR_ISO),
      owners: [],
      extraAccountCount: resolveExtraAccountCount(profile, 'XS', 0.1),
      costCenterCount: resolveCostCenterCount(profile, 'XS', 0.1),
    })
    expect(refs.groups).toHaveLength(9)
    expect(refs.periods).toHaveLength(24)
  })

  it('registers seed-perf in ledger cli.ts with databaseAccess tenant-or-maintenance and sets process.exitCode', async () => {
    const cliModule = await import('../../../cli')
    const seedPerfCmd = cliModule.default.find((entry) => entry.command === 'seed-perf')
    expect(seedPerfCmd).toBeDefined()
    expect(seedPerfCmd?.databaseAccess).toBe('tenant-or-maintenance')

    const stdoutChunks: string[] = []
    const stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      stdoutChunks.push(String(chunk))
      return true
    })
    const prevExitCode = process.exitCode
    try {
      process.exitCode = undefined
      await seedPerfCmd!.run([
        '--tenant', TENANT_ID,
        '--org', ORG_ID,
        '--tier', 'XS',
        '--scale', '0.1',
        '--anchor', ANCHOR_ISO,
        '--dry-run',
      ])
      expect(process.exitCode).toBe(SEED_PERF_EXIT.ok)
      expect(stdoutChunks.join('')).toContain('journalEntries: 20')
    } finally {
      stdoutSpy.mockRestore()
      process.exitCode = prevExitCode
    }
  })
})
