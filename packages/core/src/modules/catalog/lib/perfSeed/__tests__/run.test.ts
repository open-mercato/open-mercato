import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const insertRowsMock = jest.fn()
const inspectTableSchemasMock = jest.fn()
const withPerfSeedLockMock = jest.fn()
const countByColumnValuesMock = jest.fn()
const captureTableCountsMock = jest.fn()
const verifySeedMock = jest.fn()
const ensurePerfOptionSchemasMock = jest.fn()
const ensurePerfCategoriesMock = jest.fn()
const ensurePerfTagsMock = jest.fn()
const ensurePerfPriceKindsMock = jest.fn()
const validatePerfSeedScopeMock = jest.fn()

jest.mock('@open-mercato/shared/lib/perfSeed', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/perfSeed')
  return {
    ...actual,
    insertRows: (...args: unknown[]) => insertRowsMock(...args),
    inspectTableSchemas: (...args: unknown[]) => inspectTableSchemasMock(...args),
    withPerfSeedLock: (...args: unknown[]) => withPerfSeedLockMock(...args),
    countByColumnValues: (...args: unknown[]) => countByColumnValuesMock(...args),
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

jest.mock('../setup', () => {
  const actual = jest.requireActual('../setup')
  return {
    ...actual,
    ensurePerfOptionSchemas: (...args: unknown[]) => ensurePerfOptionSchemasMock(...args),
    ensurePerfCategories: (...args: unknown[]) => ensurePerfCategoriesMock(...args),
    ensurePerfTags: (...args: unknown[]) => ensurePerfTagsMock(...args),
    ensurePerfPriceKinds: (...args: unknown[]) => ensurePerfPriceKindsMock(...args),
    validatePerfSeedScope: (...args: unknown[]) => validatePerfSeedScopeMock(...args),
  }
})

import type { TableSchemaInfo } from '@open-mercato/shared/lib/perfSeed'
import catalogCli from '../../../cli'
import { idNamespace } from '../generator'
import { parseSeedPerfOptions } from '../options'
import { PERF_V2 } from '../profile'
import { runPerfSeed, SEED_PERF_EXIT } from '../run'
import { buildPlaceholderRefs } from '../setup'
import { CATALOG_SEED_STATE_VERSION, readSeedState, STATE_FILE_NAME } from '../state'
import { emptyManifestCounts } from '../types'
import { TEST_ORG_ID, TEST_TENANT_ID } from './fixtures'

const FIXTURE_REFS = buildPlaceholderRefs(
  idNamespace({ profile: PERF_V2, seed: 42, scope: { tenantId: TEST_TENANT_ID, organizationId: TEST_ORG_ID } }),
  PERF_V2,
)

const EMPTY_SCHEMA: TableSchemaInfo = {
  columns: new Map(),
  jsonbColumns: new Map(),
  softDeleteTables: new Set(),
}

function makeFakeContainer(dispose = jest.fn(async () => undefined)) {
  const fakeDb = {
    transaction: () => ({
      execute: async (fn: (trx: unknown) => Promise<void>) => fn(fakeDb),
    }),
  }
  const fakeEm = {
    fork: () => fakeEm,
    getKysely: () => fakeDb,
    transactional: async (fn: (em: unknown) => Promise<void>) => fn(fakeEm),
  }
  return {
    dispose,
    container: {
      resolve: (token: string) => (token === 'em' ? fakeEm : null),
      hasRegistration: () => false,
      dispose,
    },
  }
}

describe('catalog perf seed orchestration (run.ts) and CLI declaration', () => {
  const prevEnc = process.env.TENANT_DATA_ENCRYPTION
  const now = new Date('2026-12-19T12:00:00Z')

  beforeEach(() => {
    jest.clearAllMocks()
    process.env.TENANT_DATA_ENCRYPTION = 'false'
    withPerfSeedLockMock.mockImplementation(async (_db: unknown, _input: unknown, fn: () => Promise<unknown>) => fn())
    inspectTableSchemasMock.mockResolvedValue(EMPTY_SCHEMA)
    countByColumnValuesMock.mockResolvedValue(0)
    captureTableCountsMock.mockResolvedValue(emptyManifestCounts())
    ensurePerfOptionSchemasMock.mockResolvedValue(FIXTURE_REFS.optionSchemas)
    ensurePerfCategoriesMock.mockResolvedValue({
      categories: FIXTURE_REFS.categories,
      rootCategoryIds: FIXTURE_REFS.rootCategoryIds,
      leafCategoryIds: FIXTURE_REFS.leafCategoryIds,
    })
    ensurePerfTagsMock.mockResolvedValue(FIXTURE_REFS.tags)
    ensurePerfPriceKindsMock.mockResolvedValue(FIXTURE_REFS.priceKinds)
    validatePerfSeedScopeMock.mockResolvedValue(null)
    insertRowsMock.mockResolvedValue(undefined)
    verifySeedMock.mockResolvedValue({ ok: true, failures: [], checked: { counts: 13, rows: 30 } })
  })

  afterAll(() => {
    if (prevEnc === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = prevEnc
  })

  it('registers seed-perf on catalog cli with databaseAccess=tenant-or-maintenance', () => {
    const command = catalogCli.find((entry) => entry.command === 'seed-perf')
    expect(command).toBeDefined()
    expect(command?.databaseAccess).toBe('tenant-or-maintenance')
  })

  it('inserts batches under advisory lock, checkpoints on failure (exit 4), resumes without --anchor, writes manifest/catalog, and verifies (exit 0)', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'catalog-perf-run-'))
    const outDir = path.join(tempDir, 'out')
    try {
      const baseArgs = [
        '--tenant', TEST_TENANT_ID,
        '--org', TEST_ORG_ID,
        '--tier', 'XS',
        '--profile', 'perf-v2',
        '--owners-file', path.join(tempDir, 'unused-owners.json'),
        '--scale', '0.02', // 10 products, 1 service
        '--batch', '4',
        '--out-dir', outDir,
      ]

      let productBatchCalls = 0
      insertRowsMock.mockImplementation(async (_db: unknown, table: string) => {
        if (table === 'catalog_products') {
          productBatchCalls += 1
          if (productBatchCalls === 2) throw new Error('simulated transient DB disconnect')
        }
      })

      const firstErrors: string[] = []
      const first = makeFakeContainer()
      const firstCode = await runPerfSeed([...baseArgs, '--anchor', '2026-11-26'], {
        createContainer: async () => first.container as unknown as never,
        seedUnits: async () => undefined,
        writeLine: () => undefined,
        writeError: (line) => firstErrors.push(line),
        now: () => now,
        cwd: tempDir,
      })

      expect(firstCode).toBe(SEED_PERF_EXIT.resumable)
      expect(withPerfSeedLockMock).toHaveBeenCalledWith(
        expect.anything(),
        {
          moduleName: 'catalog',
          scope: { tenantId: TEST_TENANT_ID, organizationId: TEST_ORG_ID },
          outDir,
        },
        expect.any(Function),
      )
      expect(firstErrors.some((line) => line.includes('--resume'))).toBe(true)
      expect(first.dispose).toHaveBeenCalledTimes(1)
      const partialState = await readSeedState(outDir)
      expect(partialState?.version).toBe(CATALOG_SEED_STATE_VERSION)
      expect(partialState?.identity.profile).toBe('perf-v2')
      expect(partialState?.progress.nextProductIndex).toBe(4)
      expect(partialState?.progress.nextServiceIndex).toBe(0)
      expect(partialState?.inputsChecksum).toMatch(/^[0-9a-f]{64}$/)
      expect(partialState?.insertFinishedAt).toBeNull()

      // Resume on a later date without passing --anchor: must reuse saved anchor (2026-11-26)
      insertRowsMock.mockClear()
      insertRowsMock.mockResolvedValue(undefined)
      const second = makeFakeContainer()
      const laterNow = new Date('2026-12-20T12:00:00Z')
      const secondCode = await runPerfSeed([...baseArgs, '--resume'], {
        createContainer: async () => second.container as unknown as never,
        seedUnits: async () => undefined,
        writeLine: () => undefined,
        writeError: () => undefined,
        now: () => laterNow,
        cwd: tempDir,
      })

      expect(secondCode).toBe(SEED_PERF_EXIT.ok)
      const resumedProductBatches = insertRowsMock.mock.calls.filter((call) => call[1] === 'catalog_products')
      const resumedServiceBatches = insertRowsMock.mock.calls.filter((call) => call[1] === 'catalog_services')
      expect(resumedProductBatches).toHaveLength(2)
      expect(resumedServiceBatches).toHaveLength(1)
      expect(verifySeedMock).toHaveBeenCalledTimes(1)
      expect(second.dispose).toHaveBeenCalledTimes(1)

      const finalState = await readSeedState(outDir)
      expect(finalState?.progress.nextProductIndex).toBe(10)
      expect(finalState?.progress.nextServiceIndex).toBe(1)
      expect(finalState?.insertFinishedAt).not.toBeNull()

      const manifest = JSON.parse(await readFile(path.join(outDir, 'manifest.json'), 'utf8'))
      const catalog = JSON.parse(await readFile(path.join(outDir, 'catalog.json'), 'utf8'))
      expect(manifest.suite).toBe('catalog')
      expect(manifest.profile).toBe('perf-v2')
      expect(manifest.tier).toBe('XS')
      expect(manifest.anchor).toBe('2026-11-26')
      expect(manifest.counts.products).toBe(10)
      expect(manifest.counts.services).toBe(1)
      expect(manifest.counts.categories).toBe(136)
      expect(manifest.counts.tags).toBe(50)
      expect(manifest.counts.optionSchemas).toBe(10)
      expect(catalog.suite).toBe('catalog')
      expect(catalog.anchor).toBe('2026-11-26')
      expect(catalog.searchTerms.unique.length).toBeGreaterThan(0)
      expect(catalog.searchTerms.noMatch[0]).toBe('zzznomatchperf0001')
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('exits with code 4 on advisory lock contention without seeding', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'catalog-perf-lock-'))
    const outDir = path.join(tempDir, 'out')
    try {
      withPerfSeedLockMock.mockResolvedValueOnce(null)
      const seedUnits = jest.fn(async () => undefined)
      const errors: string[] = []
      const fake = makeFakeContainer()

      const code = await runPerfSeed(
        ['--tenant', TEST_TENANT_ID, '--org', TEST_ORG_ID, '--tier', 'XS', '--scale', '0.02', '--out-dir', outDir],
        {
          createContainer: async () => fake.container as unknown as never,
          seedUnits,
          writeLine: () => undefined,
          writeError: (line) => errors.push(line),
          now: () => now,
          cwd: tempDir,
        },
      )

      expect(code).toBe(SEED_PERF_EXIT.resumable)
      expect(errors.some((line) => line.includes('already active'))).toBe(true)
      expect(seedUnits).not.toHaveBeenCalled()
      expect(insertRowsMock).not.toHaveBeenCalled()
      expect(fake.dispose).toHaveBeenCalledTimes(1)
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('rejects --resume with exit 2 when inputsChecksum changes between runs', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'catalog-perf-checksum-'))
    const outDir = path.join(tempDir, 'out')
    try {
      const baseArgs = [
        '--tenant', TEST_TENANT_ID,
        '--org', TEST_ORG_ID,
        '--tier', 'XS',
        '--scale', '0.02',
        '--batch', '4',
        '--anchor', '2026-11-26',
        '--out-dir', outDir,
      ]

      let calls = 0
      insertRowsMock.mockImplementation(async (_db: unknown, table: string) => {
        if (table === 'catalog_products') {
          calls += 1
          if (calls === 2) throw new Error('stop after first batch')
        }
      })

      const first = makeFakeContainer()
      expect(
        await runPerfSeed(baseArgs, {
          createContainer: async () => first.container as unknown as never,
          seedUnits: async () => undefined,
          writeLine: () => undefined,
          writeError: () => undefined,
          now: () => now,
          cwd: tempDir,
        }),
      ).toBe(SEED_PERF_EXIT.resumable)

      // Simulate changed DB refs on resume
      ensurePerfTagsMock.mockResolvedValueOnce(
        FIXTURE_REFS.tags.map((tag, idx) => (idx === 0 ? { ...tag, id: '99999999-9999-4999-8999-999999999999' } : tag)),
      )
      insertRowsMock.mockClear()
      const errors: string[] = []
      const second = makeFakeContainer()
      const code = await runPerfSeed([...baseArgs, '--resume'], {
        createContainer: async () => second.container as unknown as never,
        seedUnits: async () => undefined,
        writeLine: () => undefined,
        writeError: (line) => errors.push(line),
        now: () => now,
        cwd: tempDir,
      })

      expect(code).toBe(SEED_PERF_EXIT.usage)
      expect(errors.some((line) => line.includes('Checkpoint inputs changed'))).toBe(true)
      expect(insertRowsMock).not.toHaveBeenCalled()
      expect(second.dispose).toHaveBeenCalledTimes(1)
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('enforces non-empty tenant guard and fresh collision guard on fresh runs', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'catalog-perf-guards-'))
    const outDir = path.join(tempDir, 'out')
    try {
      const seedUnits = jest.fn(async () => undefined)

      // Non-empty tenant without --allow-non-empty -> exit 2
      captureTableCountsMock.mockResolvedValueOnce({ ...emptyManifestCounts(), products: 3 })
      const nonEmptyErrors: string[] = []
      const first = makeFakeContainer()
      const nonEmptyCode = await runPerfSeed(
        ['--tenant', TEST_TENANT_ID, '--org', TEST_ORG_ID, '--tier', 'XS', '--out-dir', outDir],
        {
          createContainer: async () => first.container as unknown as never,
          seedUnits,
          writeLine: () => undefined,
          writeError: (line) => nonEmptyErrors.push(line),
          now: () => now,
          cwd: tempDir,
        },
      )
      expect(nonEmptyCode).toBe(SEED_PERF_EXIT.usage)
      expect(nonEmptyErrors.some((line) => line.includes('--allow-non-empty'))).toBe(true)
      expect(seedUnits).not.toHaveBeenCalled()
      expect(first.dispose).toHaveBeenCalledTimes(1)

      // --allow-non-empty with colliding deterministic product ID -> exit 2
      captureTableCountsMock.mockResolvedValueOnce({ ...emptyManifestCounts(), products: 3 })
      countByColumnValuesMock.mockResolvedValueOnce(1)
      const collisionErrors: string[] = []
      const second = makeFakeContainer()
      const collisionCode = await runPerfSeed(
        ['--tenant', TEST_TENANT_ID, '--org', TEST_ORG_ID, '--tier', 'XS', '--allow-non-empty', '--out-dir', outDir],
        {
          createContainer: async () => second.container as unknown as never,
          seedUnits,
          writeLine: () => undefined,
          writeError: (line) => collisionErrors.push(line),
          now: () => now,
          cwd: tempDir,
        },
      )
      expect(collisionCode).toBe(SEED_PERF_EXIT.usage)
      expect(collisionErrors.some((line) => line.includes('SKU-000001'))).toBe(true)
      for (const [column, value] of [['id', expect.any(String)], ['sku', 'SKU-000001']]) {
        expect(countByColumnValuesMock).toHaveBeenCalledWith(
          expect.anything(),
          'catalog_products',
          column,
          { tenantId: TEST_TENANT_ID, organizationId: TEST_ORG_ID },
          [value],
          { includeDeleted: true },
        )
      }

      // Different --seed against an existing or soft-deleted SKU-000001 (id probe misses) -> exit 2
      countByColumnValuesMock.mockResolvedValueOnce(0).mockResolvedValueOnce(1)
      const skuErrors: string[] = []
      const third = makeFakeContainer()
      const skuCode = await runPerfSeed(
        ['--tenant', TEST_TENANT_ID, '--org', TEST_ORG_ID, '--tier', 'XS', '--seed', '43', '--out-dir', outDir],
        {
          createContainer: async () => third.container as unknown as never,
          seedUnits,
          writeLine: () => undefined,
          writeError: (line) => skuErrors.push(line),
          now: () => now,
          cwd: tempDir,
        },
      )
      expect(skuCode).toBe(SEED_PERF_EXIT.usage)
      expect(skuErrors.some((line) => line.includes('SKU-000001'))).toBe(true)
      await expect(access(path.join(outDir, STATE_FILE_NAME))).rejects.toThrow()
      expect(seedUnits).not.toHaveBeenCalled()
      expect(second.dispose).toHaveBeenCalledTimes(1)
      expect(third.dispose).toHaveBeenCalledTimes(1)
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('refuses wrong tenant/org scope before writing rows or checkpoint state', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'catalog-perf-scope-'))
    const outDir = path.join(tempDir, 'out')
    try {
      validatePerfSeedScopeMock.mockResolvedValueOnce('The organization must be active and belong to the selected tenant.')
      const seedUnits = jest.fn(async () => undefined)
      const errors: string[] = []
      const fake = makeFakeContainer()

      const code = await runPerfSeed(
        ['--tenant', TEST_TENANT_ID, '--org', TEST_ORG_ID, '--tier', 'XS', '--scale', '0.02', '--out-dir', outDir],
        {
          createContainer: async () => fake.container as unknown as never,
          seedUnits,
          writeLine: () => undefined,
          writeError: (line) => errors.push(line),
          now: () => now,
          cwd: tempDir,
        },
      )

      expect(code).toBe(SEED_PERF_EXIT.usage)
      expect(errors.some((line) => line.includes('The organization must be active and belong to the selected tenant.'))).toBe(true)
      expect(seedUnits).not.toHaveBeenCalled()
      expect(insertRowsMock).not.toHaveBeenCalled()
      await expect(access(path.join(outDir, STATE_FILE_NAME))).rejects.toThrow()
      expect(fake.dispose).toHaveBeenCalledTimes(1)
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('rejects a legacy base-version v1 checkpoint on --resume before opening a DB container', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'catalog-perf-legacy-v1-'))
    const outDir = path.join(tempDir, 'out')
    try {
      await mkdir(outDir, { recursive: true })
      await writeFile(
        path.join(outDir, STATE_FILE_NAME),
        JSON.stringify({
          version: 1,
          identity: {
            suite: 'catalog',
            profile: 'perf-v1',
            tier: 'XS',
            seed: 42,
            anchor: '2026-11-26',
            scale: 0.02,
            tenantId: TEST_TENANT_ID,
            organizationId: TEST_ORG_ID,
            productCount: 10,
            serviceCount: 1,
          },
          nextProductIndex: 4,
          nextServiceIndex: 0,
          counts: emptyManifestCounts(),
          baseline: emptyManifestCounts(),
          startedAt: '2026-11-26T10:00:00.000Z',
          updatedAt: '2026-11-26T10:01:00.000Z',
          insertFinishedAt: null,
        }),
      )
      const errors: string[] = []
      const createContainerSpy = jest.fn()
      const code = await runPerfSeed(
        ['--tenant', TEST_TENANT_ID, '--org', TEST_ORG_ID, '--tier', 'XS', '--scale', '0.02', '--resume', '--out-dir', outDir],
        {
          createContainer: createContainerSpy,
          seedUnits: async () => undefined,
          writeLine: () => undefined,
          writeError: (line) => errors.push(line),
          now: () => now,
          cwd: tempDir,
        },
      )
      expect(code).toBe(SEED_PERF_EXIT.usage)
      expect(errors.some((line) => line.includes('Legacy catalog seed-perf v1 checkpoint') && line.includes('perf-v2'))).toBe(true)
      expect(createContainerSpy).not.toHaveBeenCalled()
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('returns exit 2 on corrupted seed-state.json and exit 3 on verification failure', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'catalog-perf-err-'))
    const outDir = path.join(tempDir, 'out')
    try {
      const baseArgs = [
        '--tenant', TEST_TENANT_ID,
        '--org', TEST_ORG_ID,
        '--tier', 'XS',
        '--scale', '0.01',
        '--out-dir', outDir,
      ]

      await mkdir(outDir, { recursive: true })
      await writeFile(path.join(outDir, STATE_FILE_NAME), '{truncated-json')
      const corruptErrors: string[] = []
      const createContainerSpy = jest.fn()
      const corruptCode = await runPerfSeed(baseArgs, {
        createContainer: createContainerSpy,
        seedUnits: async () => undefined,
        writeLine: () => undefined,
        writeError: (line) => corruptErrors.push(line),
        now: () => now,
        cwd: tempDir,
      })
      expect(corruptCode).toBe(SEED_PERF_EXIT.usage)
      expect(corruptErrors.some((line) => line.includes('[catalog:seed-perf] cannot read seed state'))).toBe(true)
      expect(createContainerSpy).not.toHaveBeenCalled()

      await rm(path.join(outDir, STATE_FILE_NAME))
      verifySeedMock.mockResolvedValueOnce({ ok: false, failures: ['count mismatch'], checked: { counts: 13, rows: 5 } })
      const verifyErrors: string[] = []
      const fake = makeFakeContainer()
      const failCode = await runPerfSeed(baseArgs, {
        createContainer: async () => fake.container as unknown as never,
        seedUnits: async () => undefined,
        writeLine: () => undefined,
        writeError: (line) => verifyErrors.push(line),
        now: () => now,
        cwd: tempDir,
      })
      expect(failCode).toBe(SEED_PERF_EXIT.verifyFailed)
      expect(verifyErrors.some((line) => line.includes('verification failed'))).toBe(true)
      expect(fake.dispose).toHaveBeenCalledTimes(1)
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('rejects missing values on value-taking CLI options instead of coercing them to true', () => {
    const required = ['--tenant', TEST_TENANT_ID, '--org', TEST_ORG_ID, '--tier', 'XS']

    const missingOutDirBeforeFlag = parseSeedPerfOptions([...required, '--out-dir', '--dry-run'], now, '/tmp')
    expect(missingOutDirBeforeFlag.ok).toBe(false)

    const missingOutDirAtEnd = parseSeedPerfOptions([...required, '--out-dir'], now, '/tmp')
    expect(missingOutDirAtEnd.ok).toBe(false)

    const missingOwnersFile = parseSeedPerfOptions([...required, '--owners-file', '--resume'], now, '/tmp')
    expect(missingOwnersFile.ok).toBe(false)

    const missingBatch = parseSeedPerfOptions([...required, '--batch', '--dry-run'], now, '/tmp')
    expect(missingBatch.ok).toBe(false)

    const validWithFlags = parseSeedPerfOptions([...required, '--dry-run', '--resume', '--allow-non-empty'], now, '/tmp')
    expect(validWithFlags.ok).toBe(true)
    if (validWithFlags.ok) {
      expect(validWithFlags.options.dryRun).toBe(true)
      expect(validWithFlags.options.resume).toBe(true)
      expect(validWithFlags.options.allowNonEmpty).toBe(true)
    }
  })
})
