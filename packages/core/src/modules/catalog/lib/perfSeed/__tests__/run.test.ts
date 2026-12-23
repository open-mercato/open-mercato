import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const insertRowsMock = jest.fn()
const loadTableColumnsMock = jest.fn()
const captureTableCountsMock = jest.fn()
const verifySeedMock = jest.fn()
const ensurePerfOptionSchemasMock = jest.fn()
const ensurePerfCategoriesMock = jest.fn()
const ensurePerfTagsMock = jest.fn()
const ensurePerfPriceKindsMock = jest.fn()

jest.mock('../insert', () => {
  const actual = jest.requireActual('../insert')
  return {
    ...actual,
    insertRows: (...args: unknown[]) => insertRowsMock(...args),
    loadTableColumns: (...args: unknown[]) => loadTableColumnsMock(...args),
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
  }
})

import catalogCli from '../../../cli'
import { idNamespace } from '../generator'
import { parseSeedPerfOptions } from '../options'
import { PERF_V1 } from '../profile'
import { runPerfSeed, SEED_PERF_EXIT } from '../run'
import { buildPlaceholderRefs } from '../setup'
import { readSeedState, STATE_FILE_NAME } from '../state'
import { emptyManifestCounts } from '../types'
import { TEST_ORG_ID, TEST_TENANT_ID } from './fixtures'

const FIXTURE_REFS = buildPlaceholderRefs(
  idNamespace({ profile: PERF_V1, seed: 42, scope: { tenantId: TEST_TENANT_ID, organizationId: TEST_ORG_ID } }),
  PERF_V1,
)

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
    captureTableCountsMock.mockResolvedValue(emptyManifestCounts())
    ensurePerfOptionSchemasMock.mockResolvedValue(FIXTURE_REFS.optionSchemas)
    ensurePerfCategoriesMock.mockResolvedValue({
      categories: FIXTURE_REFS.categories,
      rootCategoryIds: FIXTURE_REFS.rootCategoryIds,
      leafCategoryIds: FIXTURE_REFS.leafCategoryIds,
    })
    ensurePerfTagsMock.mockResolvedValue(FIXTURE_REFS.tags)
    ensurePerfPriceKindsMock.mockResolvedValue(FIXTURE_REFS.priceKinds)
    loadTableColumnsMock.mockResolvedValue(new Map())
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

  it('inserts batches, checkpoints on failure (exit 4), resumes, writes manifest/catalog, and verifies (exit 0)', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'catalog-perf-run-'))
    const outDir = path.join(tempDir, 'out')
    try {
      const baseArgs = [
        '--tenant', TEST_TENANT_ID,
        '--org', TEST_ORG_ID,
        '--tier', 'XS',
        '--profile', 'perf-v1',
        '--owners-file', path.join(tempDir, 'unused-owners.json'),
        '--scale', '0.02', // 10 products, 1 service
        '--batch', '4',
        '--anchor', '2026-11-26',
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
      const firstCode = await runPerfSeed(baseArgs, {
        createContainer: async () => first.container as unknown as never,
        seedUnits: async () => undefined,
        writeLine: () => undefined,
        writeError: (line) => firstErrors.push(line),
        now: () => now,
        cwd: tempDir,
      })

      expect(firstCode).toBe(SEED_PERF_EXIT.resumable)
      expect(firstErrors.some((line) => line.includes('--resume'))).toBe(true)
      expect(first.dispose).toHaveBeenCalledTimes(1)
      const partialState = await readSeedState(outDir)
      expect(partialState?.nextProductIndex).toBe(4)
      expect(partialState?.nextServiceIndex).toBe(0)
      expect(partialState?.insertFinishedAt).toBeNull()

      insertRowsMock.mockClear()
      insertRowsMock.mockResolvedValue(undefined)
      const second = makeFakeContainer()
      const secondCode = await runPerfSeed([...baseArgs, '--resume'], {
        createContainer: async () => second.container as unknown as never,
        seedUnits: async () => undefined,
        writeLine: () => undefined,
        writeError: () => undefined,
        now: () => now,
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
      expect(finalState?.nextProductIndex).toBe(10)
      expect(finalState?.nextServiceIndex).toBe(1)
      expect(finalState?.insertFinishedAt).not.toBeNull()

      const manifest = JSON.parse(await readFile(path.join(outDir, 'manifest.json'), 'utf8'))
      const catalog = JSON.parse(await readFile(path.join(outDir, 'catalog.json'), 'utf8'))
      expect(manifest.suite).toBe('catalog')
      expect(manifest.tier).toBe('XS')
      expect(manifest.counts.products).toBe(10)
      expect(manifest.counts.services).toBe(1)
      expect(manifest.counts.categories).toBe(136)
      expect(manifest.counts.tags).toBe(50)
      expect(manifest.counts.optionSchemas).toBe(10)
      expect(catalog.suite).toBe('catalog')
      expect(catalog.searchTerms.unique.length).toBeGreaterThan(0)
      expect(catalog.searchTerms.noMatch[0]).toBe('zzznomatchperf0001')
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
