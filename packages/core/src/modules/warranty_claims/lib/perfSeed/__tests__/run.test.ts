import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import {
  countByColumnValues,
  insertRows,
  inspectTableSchemas,
  SEED_PERF_EXIT,
  selectRowsByIds,
  withPerfSeedLock,
  type TableSchemaInfo,
} from '@open-mercato/shared/lib/perfSeed'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { runPerfSeed, type PerfSeedDeps } from '../run'
import warrantyClaimsCliCommands from '../../../cli'
import { LinkedUpstreamUsageError, loadLinkedUpstreamData } from '../links'
import { ensurePerfSetup, validatePerfSeedScope } from '../setup'
import { emptyManifestCounts } from '../types'
import { captureTableCounts, verifySeed } from '../verify'

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/perfSeed', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/perfSeed')
  return {
    ...actual,
    withPerfSeedLock: jest.fn(),
    inspectTableSchemas: jest.fn(),
    insertRows: jest.fn(),
    countByColumnValues: jest.fn(),
    selectRowsByIds: jest.fn(),
    resolvePerfEncryptionService: jest.fn(() => null),
  }
})

jest.mock('../links', () => {
  const actual = jest.requireActual('../links')
  return {
    ...actual,
    loadLinkedUpstreamData: jest.fn(actual.loadLinkedUpstreamData),
  }
})

jest.mock('../setup', () => {
  const actual = jest.requireActual('../setup')
  return {
    ...actual,
    validatePerfSeedScope: jest.fn(),
    ensurePerfSetup: jest.fn(),
  }
})

jest.mock('../verify', () => {
  const actual = jest.requireActual('../verify')
  return {
    ...actual,
    captureTableCounts: jest.fn(),
    verifySeed: jest.fn(),
  }
})

const SCOPE = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}

function makeSchema(): TableSchemaInfo {
  return {
    columns: new Map(),
    jsonbColumns: new Map(),
    softDeleteTables: new Set([
      'warranty_claims',
      'warranty_claim_lines',
      'warranty_claim_registrations',
      'warranty_claim_vendor_policies',
      'warranty_claim_troubleshooting_guides',
      'warranty_claim_settings',
    ]),
  }
}

let currencyServiceAvailable = true

function makeContainer(): AppContainer {
  const trxDb = {}
  const db = {
    transaction: () => ({
      execute: async (fn: (trx: unknown) => Promise<unknown>) => fn(trxDb),
    }),
  }
  const em = {
    fork: () => em,
    getKysely: () => db,
    transactional: async <T>(fn: (tem: unknown) => Promise<T>) => fn(em),
  }
  return {
    resolve: jest.fn((token: string) => {
      if (token === 'em') return em
      if (token === 'currencyPrecisionService' && currencyServiceAvailable) return {
        getCurrency: async ({ code }: { code: string }) => ({ code, decimalPlaces: code === 'JPY' ? 0 : 2, symbol: null }),
      }
      return null
    }),
    hasRegistration: jest.fn(() => false),
    dispose: jest.fn(async () => undefined),
  } as unknown as AppContainer
}

function makeDeps(outLines: string[], errLines: string[]): PerfSeedDeps {
  return {
    createContainer: async () => makeContainer(),
    writeLine: (line) => outLines.push(line),
    writeError: (line) => errLines.push(line),
    now: () => new Date('2026-11-26T12:00:00.000Z'),
  }
}

describe('warranty_claims perfSeed run orchestration', () => {
  const originalEnv = process.env.TENANT_DATA_ENCRYPTION

  beforeEach(() => {
    jest.clearAllMocks()
    currencyServiceAvailable = true
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    ;(validatePerfSeedScope as jest.Mock).mockResolvedValue(null)
    ;(inspectTableSchemas as jest.Mock).mockResolvedValue(makeSchema())
    ;(captureTableCounts as jest.Mock).mockResolvedValue(emptyManifestCounts())
    ;(selectRowsByIds as jest.Mock).mockResolvedValue([])
    ;(countByColumnValues as jest.Mock).mockResolvedValue(0)
    ;(insertRows as jest.Mock).mockResolvedValue(1)
    ;(withPerfSeedLock as jest.Mock).mockImplementation(async (_db: unknown, _input: unknown, fn: () => Promise<number>) => fn())
    ;(ensurePerfSetup as jest.Mock).mockResolvedValue({
      refs: {
        owners: [],
        dictionaries: {
          faultCodes: ['defective'],
          reasonCodes: ['warranty-defect'],
          rejectionReasonCodes: ['out-of-warranty'],
        },
        settingsId: '55555555-5555-4555-8555-555555555555',
        sequenceIds: {
          warranty: '66666666-6666-4666-8666-666666666661',
          return: '66666666-6666-4666-8666-666666666662',
          core_return: '66666666-6666-4666-8666-666666666663',
          vendor_recovery: '66666666-6666-4666-8666-666666666664',
        },
        linkedMode: 'synthetic',
        linkedFingerprint: 'synthetic',
      },
      createdSettings: 1,
      createdSequences: 4,
    })
    ;(verifySeed as jest.Mock).mockResolvedValue({
      ok: true,
      failures: [],
      checked: { counts: 10, rows: 12 },
    })
  })

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.TENANT_DATA_ENCRYPTION
    } else {
      process.env.TENANT_DATA_ENCRYPTION = originalEnv
    }
  })

  it('supports --dry-run without creating a DI container', async () => {
    const out: string[] = []
    const err: string[] = []
    const createContainer = jest.fn()
    const exit = await runPerfSeed(
      ['--tenant', SCOPE.tenantId, '--org', SCOPE.organizationId, '--tier', 'XS', '--scale', '0.1', '--dry-run'],
      { createContainer, writeLine: (l) => out.push(l), writeError: (l) => err.push(l) },
    )
    expect(exit).toBe(SEED_PERF_EXIT.ok)
    expect(createContainer).not.toHaveBeenCalled()
    expect(out.some((line) => line.includes('dry run:'))).toBe(true)
    expect(out.some((line) => line.includes('claims:'))).toBe(true)
  })

  it('registers seed-perf in cli.ts with tenant-or-maintenance access and sets process.exitCode', async () => {
    const command = warrantyClaimsCliCommands.find((entry) => entry.command === 'seed-perf')
    expect(command).toBeDefined()
    expect(command?.databaseAccess).toBe('tenant-or-maintenance')

    const prevExitCode = process.exitCode
    const stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true)
    try {
      await command!.run([
        '--tenant', SCOPE.tenantId,
        '--org', SCOPE.organizationId,
        '--tier', 'XS',
        '--scale', '0.1',
        '--dry-run',
      ])
      expect(process.exitCode).toBe(SEED_PERF_EXIT.ok)
      expect(stdoutSpy).toHaveBeenCalledWith(expect.stringContaining('dry run:'))
    } finally {
      stdoutSpy.mockRestore()
      process.exitCode = prevExitCode
    }
  })

  it('rejects invalid scope, maps lock contention to resumable, and enforces non-empty + includeDeleted collision guards', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'wc-perf-guards-'))
    try {
      // 1. Scope validation failure
      ;(validatePerfSeedScope as jest.Mock).mockResolvedValueOnce('The organization must be active and belong to the selected tenant.')
      const out1: string[] = []
      const err1: string[] = []
      const scopeExit = await runPerfSeed(
        ['--tenant', SCOPE.tenantId, '--org', SCOPE.organizationId, '--tier', 'XS', '--scale', '0.01', '--out-dir', tmpDir],
        makeDeps(out1, err1),
      )
      expect(scopeExit).toBe(SEED_PERF_EXIT.usage)
      expect(err1.join('\n')).toContain('organization must be active')

      // 2. Advisory lock contention -> SEED_PERF_EXIT.resumable
      ;(withPerfSeedLock as jest.Mock).mockResolvedValueOnce(null)
      const out2: string[] = []
      const err2: string[] = []
      const lockExit = await runPerfSeed(
        ['--tenant', SCOPE.tenantId, '--org', SCOPE.organizationId, '--tier', 'XS', '--scale', '0.01', '--out-dir', tmpDir],
        makeDeps(out2, err2),
      )
      expect(lockExit).toBe(SEED_PERF_EXIT.resumable)
      expect(err2.join('\n')).toContain('Another seed run')

      // 3. Non-empty guard without --allow-non-empty
      ;(captureTableCounts as jest.Mock).mockResolvedValueOnce({ ...emptyManifestCounts(), claims: 5 })
      const out3: string[] = []
      const err3: string[] = []
      const nonEmptyExit = await runPerfSeed(
        ['--tenant', SCOPE.tenantId, '--org', SCOPE.organizationId, '--tier', 'XS', '--scale', '0.01', '--out-dir', tmpDir],
        makeDeps(out3, err3),
      )
      expect(nonEmptyExit).toBe(SEED_PERF_EXIT.usage)
      expect(err3.join('\n')).toContain('--allow-non-empty')

      // 4. Fresh collision guard checks with includeDeleted: true even when --allow-non-empty is passed
      ;(selectRowsByIds as jest.Mock).mockResolvedValueOnce([{ id: 'existing-soft-deleted' }])
      const out4: string[] = []
      const err4: string[] = []
      const collisionExit = await runPerfSeed(
        ['--tenant', SCOPE.tenantId, '--org', SCOPE.organizationId, '--tier', 'XS', '--scale', '0.01', '--allow-non-empty', '--out-dir', tmpDir],
        makeDeps(out4, err4),
      )
      expect(collisionExit).toBe(SEED_PERF_EXIT.usage)
      expect(selectRowsByIds).toHaveBeenCalledWith(
        expect.anything(),
        'warranty_claims',
        SCOPE,
        expect.any(Array),
        expect.objectContaining({ includeDeleted: true }),
      )
      expect(countByColumnValues).toHaveBeenCalledWith(
        expect.anything(),
        'warranty_claims',
        'claim_number',
        SCOPE,
        expect.any(Array),
        expect.objectContaining({ includeDeleted: true }),
      )
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('checkpoints after each committed batch, resumes cleanly after interruption, and passes explicit PK onConflict', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'wc-perf-resume-'))
    try {
      // Fail on the 2nd claim batch insert (after refs + regs + 1st claim batch succeed)
      let claimInsertCalls = 0
      ;(insertRows as jest.Mock).mockImplementation(async (_trx: unknown, table: string, _rows: unknown[], opts: unknown) => {
        expect(opts).toEqual({ onConflict: { columns: ['id'] } })
        if (table === 'warranty_claims') {
          claimInsertCalls += 1
          if (claimInsertCalls === 2) {
            throw new Error('simulated transient DB outage')
          }
        }
        return 1
      })

      const baseArgs = [
        '--tenant', SCOPE.tenantId,
        '--org', SCOPE.organizationId,
        '--tier', 'XS',
        '--scale', '0.01', // 4 primary claims
        '--batch', '2',    // 2 claim batches: [0,2), [2,4)
        '--anchor', '2026-11-26',
        '--out-dir', tmpDir,
      ]

      const out1: string[] = []
      const err1: string[] = []
      const firstExit = await runPerfSeed(baseArgs, makeDeps(out1, err1))
      expect(firstExit).toBe(SEED_PERF_EXIT.resumable)
      expect(err1.join('\n')).toContain('simulated transient DB outage')

      const savedState = JSON.parse(await readFile(path.join(tmpDir, 'seed-state.json'), 'utf8')) as {
        progress: { referenceSeeded: number; nextRegistrationIndex: number; nextClaimIndex: number }
      }
      expect(savedState.progress.referenceSeeded).toBe(1)
      expect(savedState.progress.nextRegistrationIndex).toBe(3)
      expect(savedState.progress.nextClaimIndex).toBe(2)

      // Resume completes remaining batch [2,4) without re-inserting refs or regs
      ;(insertRows as jest.Mock).mockImplementation(async (_trx: unknown, _table: string, _rows: unknown[], opts: unknown) => {
        expect(opts).toEqual({ onConflict: { columns: ['id'] } })
        return 1
      })
      ;(insertRows as jest.Mock).mockClear()

      const out2: string[] = []
      const err2: string[] = []
      const resumeExit = await runPerfSeed([...baseArgs, '--resume'], makeDeps(out2, err2))
      expect(resumeExit).toBe(SEED_PERF_EXIT.ok)
      expect(out2.join('\n')).toContain('resuming at refs=1/1 registrations=3/3 claims=2/4')
      expect(out2.join('\n')).toContain('verification passed')

      // Only the remaining claim batch tables were inserted on resume
      const insertedTables = (insertRows as jest.Mock).mock.calls.map((call) => call[1])
      expect(insertedTables).not.toContain('warranty_claim_vendor_policies')
      expect(insertedTables).not.toContain('warranty_claim_registrations')
      expect(insertedTables.filter((t) => t === 'warranty_claims')).toHaveLength(1)

      const manifest = JSON.parse(await readFile(path.join(tmpDir, 'manifest.json'), 'utf8')) as { suite: string }
      const catalog = JSON.parse(await readFile(path.join(tmpDir, 'catalog.json'), 'utf8')) as { suite: string }
      expect(manifest.suite).toBe('warranty_claims')
      expect(catalog.suite).toBe('warranty_claims')

      // Checksum drift on --resume (e.g. linked/dictionary/owner inputs changed) fails with usage exit code
      ;(ensurePerfSetup as jest.Mock).mockResolvedValueOnce({
        refs: {
          owners: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
          dictionaries: {
            faultCodes: ['defective'],
            reasonCodes: ['warranty-defect'],
            rejectionReasonCodes: ['out-of-warranty'],
          },
          settingsId: '55555555-5555-4555-8555-555555555555',
          sequenceIds: {
            warranty: '66666666-6666-4666-8666-666666666661',
            return: '66666666-6666-4666-8666-666666666662',
            core_return: '66666666-6666-4666-8666-666666666663',
            vendor_recovery: '66666666-6666-4666-8666-666666666664',
          },
          linkedMode: 'linked',
          linkedFingerprint: 'drifted-upstream-fingerprint',
        },
        createdSettings: 0,
        createdSequences: 0,
      })
      const out3: string[] = []
      const err3: string[] = []
      const driftExit = await runPerfSeed([...baseArgs, '--resume'], makeDeps(out3, err3))
      expect(driftExit).toBe(SEED_PERF_EXIT.usage)
      expect(err3.join('\n')).toContain('Checkpoint inputs changed')
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('refuses unresolved currencies before setup or inserts', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'wc-perf-currency-'))
    currencyServiceAvailable = false
    const errors: string[] = []
    try {
      const exit = await runPerfSeed([
        '--tenant', SCOPE.tenantId,
        '--org', SCOPE.organizationId,
        '--tier', 'XS',
        '--scale', '0.01',
        '--anchor', '2026-11-26',
        '--out-dir', tmpDir,
      ], makeDeps([], errors))
      expect(exit).toBe(SEED_PERF_EXIT.resumable)
      expect(ensurePerfSetup).not.toHaveBeenCalled()
      expect(insertRows).not.toHaveBeenCalled()
      expect(reportTelemetryError).toHaveBeenCalled()
      expect(errors.join(' ').toLowerCase()).toContain('currency')
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('classifies LinkedUpstreamUsageError as usage exit and unexpected KMS/DB errors as resumable with reportTelemetryError', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'wc-perf-link-err-'))
    try {
      const baseArgs = [
        '--tenant', SCOPE.tenantId,
        '--org', SCOPE.organizationId,
        '--tier', 'XS',
        '--scale', '0.01',
        '--anchor', '2026-11-26',
        '--link-existing',
        '--out-dir', tmpDir,
      ]

      ;(reportTelemetryError as jest.Mock).mockClear()
      ;(loadLinkedUpstreamData as jest.Mock).mockRejectedValueOnce(
        new LinkedUpstreamUsageError('--link-existing requires at least 1 active sales_orders row'),
      )
      const errUsage: string[] = []
      const usageExit = await runPerfSeed(baseArgs, makeDeps([], errUsage))
      expect(usageExit).toBe(SEED_PERF_EXIT.usage)
      expect(reportTelemetryError).not.toHaveBeenCalled()

      ;(reportTelemetryError as jest.Mock).mockClear()
      ;(loadLinkedUpstreamData as jest.Mock).mockRejectedValueOnce(
        new Error('KMS decrypt failed: key unavailable'),
      )
      const errKms: string[] = []
      const kmsExit = await runPerfSeed(baseArgs, makeDeps([], errKms))
      expect(kmsExit).toBe(SEED_PERF_EXIT.resumable)
      expect(reportTelemetryError).toHaveBeenCalledTimes(1)
      expect(errKms.join('\n')).toContain('KMS decrypt failed')
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })
})
