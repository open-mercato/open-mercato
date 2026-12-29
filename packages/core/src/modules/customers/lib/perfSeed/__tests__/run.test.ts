import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const insertRowsMock = jest.fn()
const inspectTableSchemasMock = jest.fn()
const selectRowsByIdsMock = jest.fn()
const captureTableCountsMock = jest.fn()
const verifySeedMock = jest.fn()
const ensurePerfPipelinesMock = jest.fn()
const ensurePerfTagsMock = jest.fn()
const loadSeedDictionariesMock = jest.fn()
const loadCustomFieldDefIndexMock = jest.fn()
const findWithDecryptionMock = jest.fn()
const findOneWithDecryptionMock = jest.fn()

jest.mock('../insert', () => {
  const actual = jest.requireActual('../insert')
  return {
    ...actual,
    insertRows: (...args: unknown[]) => insertRowsMock(...args),
    inspectTableSchemas: (...args: unknown[]) => inspectTableSchemasMock(...args),
    selectRowsByIds: (...args: unknown[]) => selectRowsByIdsMock(...args),
    withPerfSeedLock: async (_db: unknown, _scope: unknown, _outDir: string, run: () => Promise<number>) => run(),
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
    ensurePerfPipelines: (...args: unknown[]) => ensurePerfPipelinesMock(...args),
    ensurePerfTags: (...args: unknown[]) => ensurePerfTagsMock(...args),
    loadSeedDictionaries: (...args: unknown[]) => loadSeedDictionariesMock(...args),
    validatePerfSeedScope: async () => null,
  }
})

jest.mock('../encryption', () => {
  const actual = jest.requireActual('../encryption')
  return {
    ...actual,
    loadCustomFieldDefIndex: (...args: unknown[]) => loadCustomFieldDefIndexMock(...args),
  }
})

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
}))

import type { EntityManager } from '@mikro-orm/postgresql'
import { legacySeedRecordId, seedRecordId } from '../generator'
import { PERF_V1 } from '../profile'
import { runPerfSeed, SEED_PERF_EXIT } from '../run'
import { defaultSeedDictionaries, placeholderIds, placeholderPipelines } from '../setup'
import { readSeedState, STATE_FILE_NAME } from '../state'
import { emptyManifestCounts } from '../types'
import { TEST_ORG_ID, TEST_TENANT_ID } from './fixtures'

const FIXTURE_PIPELINES = placeholderPipelines(PERF_V1, 'run-test')
const FIXTURE_TAGS = placeholderIds('run-test', 'tag', PERF_V1.tagCount)
const FIXTURE_DICTIONARIES = defaultSeedDictionaries()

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

describe('perf seed orchestration (run.ts) and pipeline default preservation', () => {
  const prevEnc = process.env.TENANT_DATA_ENCRYPTION
  const now = new Date('2026-12-19T12:00:00Z')

  beforeEach(() => {
    jest.clearAllMocks()
    process.env.TENANT_DATA_ENCRYPTION = 'false'
    captureTableCountsMock.mockResolvedValue(emptyManifestCounts())
    ensurePerfPipelinesMock.mockResolvedValue(FIXTURE_PIPELINES)
    ensurePerfTagsMock.mockResolvedValue(FIXTURE_TAGS)
    loadSeedDictionariesMock.mockResolvedValue(FIXTURE_DICTIONARIES)
    loadCustomFieldDefIndexMock.mockResolvedValue(new Map())
    inspectTableSchemasMock.mockResolvedValue({
      columns: new Map(),
      jsonbColumns: new Map(),
      softDeleteTables: new Set(),
    })
    insertRowsMock.mockResolvedValue(undefined)
    selectRowsByIdsMock.mockResolvedValue([])
    verifySeedMock.mockResolvedValue({ ok: true, failures: [], checked: { counts: 12, rows: 20 } })
  })

  afterAll(() => {
    if (prevEnc === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = prevEnc
  })

  it('inserts batches, persists checkpoints, writes manifest/catalog, verifies, and resumes after an interrupted batch', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'perf-seed-run-'))
    const ownersFile = path.join(tempDir, 'owners.json')
    const outDir = path.join(tempDir, 'out')
    await writeFile(ownersFile, JSON.stringify({ owners: [{ userId: TEST_TENANT_ID }] }))
    try {
      const baseArgs = [
        '--tenant', TEST_TENANT_ID,
        '--org', TEST_ORG_ID,
        '--tier', 'XS',
        '--scale', '0.005', // 10 entities
        '--batch', '4',
        '--anchor', '2026-11-26',
        '--owners-file', ownersFile,
        '--out-dir', outDir,
      ]

      // First run: fail when inserting customer_entities for the 2nd batch (entities 4..8)
      let entityBatchCalls = 0
      insertRowsMock.mockImplementation(async (_db: unknown, table: string) => {
        if (table === 'customer_entities') {
          entityBatchCalls += 1
          if (entityBatchCalls === 2) throw new Error('simulated transient DB disconnect')
        }
      })

      const firstErrors: string[] = []
      const first = makeFakeContainer()
      const firstCode = await runPerfSeed(baseArgs, {
        createContainer: async () => first.container as unknown as never,
        seedDictionaries: async () => undefined,
        ensureCustomFieldDefinitions: async () => undefined,
        writeLine: () => undefined,
        writeError: (line) => firstErrors.push(line),
        now: () => now,
        cwd: tempDir,
      })

      expect(firstCode).toBe(SEED_PERF_EXIT.resumable)
      expect(firstErrors.some((line) => line.includes('--resume'))).toBe(true)
      expect(first.dispose).toHaveBeenCalledTimes(1)
      const partialState = await readSeedState(outDir)
      expect(partialState?.progress.nextEntityIndex).toBe(4)
      expect(partialState?.insertFinishedAt).toBeNull()

      await writeFile(ownersFile, JSON.stringify({ owners: [{ userId: TEST_ORG_ID }] }))
      insertRowsMock.mockClear()
      const rejections: string[] = []
      const rejected = makeFakeContainer()
      expect(await runPerfSeed([...baseArgs, '--resume'], {
        createContainer: async () => rejected.container as unknown as never,
        seedDictionaries: async () => undefined,
        ensureCustomFieldDefinitions: async () => undefined,
        writeLine: () => undefined,
        writeError: (line) => rejections.push(line),
        now: () => now,
        cwd: tempDir,
      })).toBe(SEED_PERF_EXIT.usage)
      expect(rejections).toEqual([expect.stringContaining('Checkpoint inputs changed')])
      expect(rejections[0]).toContain('owners')
      expect(insertRowsMock).not.toHaveBeenCalled()
      expect(await readSeedState(outDir)).toEqual(partialState)
      await writeFile(ownersFile, JSON.stringify({ owners: [{ userId: TEST_TENANT_ID }] }))

      // Second run with --resume: finishes remaining batches (4..8 and 8..10), writes manifest/catalog, verifies
      insertRowsMock.mockClear()
      insertRowsMock.mockResolvedValue(undefined)
      const second = makeFakeContainer()
      const argsWithoutAnchor = baseArgs.filter((argument, index) => argument !== '--anchor' && baseArgs[index - 1] !== '--anchor')
      const secondCode = await runPerfSeed([...argsWithoutAnchor, '--resume'], {
        createContainer: async () => second.container as unknown as never,
        seedDictionaries: async () => undefined,
        ensureCustomFieldDefinitions: async () => undefined,
        writeLine: () => undefined,
        writeError: () => undefined,
        now: () => now,
        cwd: tempDir,
      })

      expect(secondCode).toBe(SEED_PERF_EXIT.ok)
      const resumedEntityBatches = insertRowsMock.mock.calls.filter((call) => call[1] === 'customer_entities')
      expect(resumedEntityBatches).toHaveLength(2)
      expect(verifySeedMock).toHaveBeenCalledTimes(1)
      expect(second.dispose).toHaveBeenCalledTimes(1)

      const finalState = await readSeedState(outDir)
      expect(finalState?.progress.nextEntityIndex).toBe(10)
      expect(finalState?.insertFinishedAt).not.toBeNull()

      const manifest = JSON.parse(await readFile(path.join(outDir, 'manifest.json'), 'utf8'))
      const catalog = JSON.parse(await readFile(path.join(outDir, 'catalog.json'), 'utf8'))
      expect(manifest.tier).toBe('XS')
      expect(manifest.counts.customer_entities).toBe(10)
      expect(Array.isArray(catalog.people.light)).toBe(true)
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('returns usage exit code on corrupted seed-state.json and verifyFailed on verification errors', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'perf-seed-err-'))
    const ownersFile = path.join(tempDir, 'owners.json')
    const outDir = path.join(tempDir, 'out')
    await writeFile(ownersFile, JSON.stringify({ owners: [{ userId: TEST_TENANT_ID }] }))
    try {
      const baseArgs = [
        '--tenant', TEST_TENANT_ID,
        '--org', TEST_ORG_ID,
        '--tier', 'XS',
        '--scale', '0.002',
        '--owners-file', ownersFile,
        '--out-dir', outDir,
      ]

      // Corrupted seed-state.json -> SEED_PERF_EXIT.usage (2) without creating container
      const { mkdir } = await import('node:fs/promises')
      await mkdir(outDir, { recursive: true })
      await writeFile(path.join(outDir, STATE_FILE_NAME), '{truncated-json')
      const corruptErrors: string[] = []
      const createContainerSpy = jest.fn()
      const corruptCode = await runPerfSeed(baseArgs, {
        createContainer: createContainerSpy,
        seedDictionaries: async () => undefined,
        ensureCustomFieldDefinitions: async () => undefined,
        writeLine: () => undefined,
        writeError: (line) => corruptErrors.push(line),
        now: () => now,
        cwd: tempDir,
      })
      expect(corruptCode).toBe(SEED_PERF_EXIT.usage)
      expect(corruptErrors.some((line) => line.includes('[seed-perf] cannot read seed state'))).toBe(true)
      expect(createContainerSpy).not.toHaveBeenCalled()

      // Clean state, failing verification -> SEED_PERF_EXIT.verifyFailed (3)
      await rm(path.join(outDir, STATE_FILE_NAME))
      verifySeedMock.mockResolvedValueOnce({ ok: false, failures: ['count mismatch'], checked: { counts: 12, rows: 4 } })
      const verifyErrors: string[] = []
      const fake = makeFakeContainer()
      const failCode = await runPerfSeed(baseArgs, {
        createContainer: async () => fake.container as unknown as never,
        seedDictionaries: async () => undefined,
        ensureCustomFieldDefinitions: async () => undefined,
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

  it('rejects pre-migration checkpoints before opening the database and detects legacy IDs on --allow-non-empty', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'perf-seed-upgrade-'))
    const ownersFile = path.join(tempDir, 'owners.json')
    const legacyOutDir = path.join(tempDir, 'legacy-out')
    const freshOutDir = path.join(tempDir, 'fresh-out')
    await writeFile(ownersFile, JSON.stringify({ owners: [{ userId: TEST_TENANT_ID }] }))
    try {
      const { mkdir } = await import('node:fs/promises')
      await mkdir(legacyOutDir, { recursive: true })
      await writeFile(
        path.join(legacyOutDir, STATE_FILE_NAME),
        JSON.stringify({
          version: 1,
          identity: {
            profile: 'perf-v1',
            tier: 'XS',
            seed: 42,
            anchor: '2026-11-26',
            scale: 0.005,
            tenantId: TEST_TENANT_ID,
            organizationId: TEST_ORG_ID,
            entityCount: 10,
          },
          nextEntityIndex: 4,
          counts: { ...emptyManifestCounts(), customer_entities: 4 },
          baseline: emptyManifestCounts(),
          inputsChecksum: 'a'.repeat(64),
          startedAt: '2026-11-26T10:00:00Z',
          updatedAt: '2026-11-26T10:01:00Z',
          insertFinishedAt: null,
        }),
      )

      const legacyErrors: string[] = []
      const createContainerSpy = jest.fn()
      const legacyCode = await runPerfSeed(
        [
          '--tenant', TEST_TENANT_ID,
          '--org', TEST_ORG_ID,
          '--tier', 'XS',
          '--scale', '0.005',
          '--anchor', '2026-11-26',
          '--owners-file', ownersFile,
          '--out-dir', legacyOutDir,
          '--resume',
        ],
        {
          createContainer: createContainerSpy,
          seedDictionaries: async () => undefined,
          ensureCustomFieldDefinitions: async () => undefined,
          writeLine: () => undefined,
          writeError: (line) => legacyErrors.push(line),
          now: () => now,
          cwd: tempDir,
        },
      )
      expect(legacyCode).toBe(SEED_PERF_EXIT.usage)
      expect(legacyErrors.some((line) => line.includes('Pre-migration seed checkpoint'))).toBe(true)
      expect(createContainerSpy).not.toHaveBeenCalled()

      // Fresh run with --allow-non-empty checks both current UUIDv5 and legacy SHA-1 entity-0 IDs
      const scope = { tenantId: TEST_TENANT_ID, organizationId: TEST_ORG_ID }
      const expectedCurrentId = seedRecordId({ profile: PERF_V1, seed: 42, scope }, 'entity', 0)
      const expectedLegacyId = legacySeedRecordId({ profile: PERF_V1, seed: 42, scope }, 'entity', 0)
      captureTableCountsMock.mockResolvedValueOnce({ ...emptyManifestCounts(), customer_entities: 10 })
      selectRowsByIdsMock.mockResolvedValueOnce([{ id: expectedLegacyId }])

      const collisionErrors: string[] = []
      const fake = makeFakeContainer()
      const collisionCode = await runPerfSeed(
        [
          '--tenant', TEST_TENANT_ID,
          '--org', TEST_ORG_ID,
          '--tier', 'XS',
          '--scale', '0.005',
          '--anchor', '2026-11-26',
          '--owners-file', ownersFile,
          '--out-dir', freshOutDir,
          '--allow-non-empty',
        ],
        {
          createContainer: async () => fake.container as unknown as never,
          seedDictionaries: async () => undefined,
          ensureCustomFieldDefinitions: async () => undefined,
          writeLine: () => undefined,
          writeError: (line) => collisionErrors.push(line),
          now: () => now,
          cwd: tempDir,
        },
      )
      expect(collisionCode).toBe(SEED_PERF_EXIT.usage)
      expect(selectRowsByIdsMock).toHaveBeenCalledWith(
        expect.anything(),
        'customer_entities',
        scope,
        [expectedCurrentId, expectedLegacyId],
      )
      expect(collisionErrors.some((line) => line.includes('This profile and seed already have rows in the selected scope'))).toBe(true)
      expect(insertRowsMock).not.toHaveBeenCalled()
      expect(fake.dispose).toHaveBeenCalledTimes(1)
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('preserves an existing default pipeline in ensurePerfPipelines instead of clobbering it', async () => {
    const actualSetup = jest.requireActual('../setup') as typeof import('../setup')
    const existingDefault = { id: 'existing-default', name: 'Customer Custom Default', isDefault: true }
    const perfPipe1 = { id: 'perf-pipe-1', name: 'Perf New Business', isDefault: false }
    const perfPipe2 = { id: 'perf-pipe-2', name: 'Perf Renewals', isDefault: false }
    const stagesByPipeline = new Map<string, Array<{ id: string; label: string; order: number }>>([
      ['perf-pipe-1', PERF_V1.pipelines[0].stages.map((s, idx) => ({ id: `s1-${idx}`, label: s.name, order: idx }))],
      ['perf-pipe-2', PERF_V1.pipelines[1].stages.map((s, idx) => ({ id: `s2-${idx}`, label: s.name, order: idx }))],
    ])

    findOneWithDecryptionMock.mockImplementation(async (_em: unknown, _cls: unknown, where: Record<string, unknown>) => {
      if (where.name === 'Perf New Business') return perfPipe1
      if (where.name === 'Perf Renewals') return perfPipe2
      return null
    })
    findWithDecryptionMock.mockImplementation(async (_em: unknown, _cls: unknown, where: Record<string, unknown>) => {
      if ('pipelineId' in where) return stagesByPipeline.get(String(where.pipelineId)) ?? []
      return [existingDefault, perfPipe1, perfPipe2]
    })

    const flush = jest.fn(async () => undefined)
    const em = {
      create: jest.fn((_cls: unknown, data: Record<string, unknown>) => ({ id: `new-${String(data.label ?? data.name)}`, ...data })),
      persist: jest.fn(),
      flush,
    } as unknown as EntityManager

    const refs = await actualSetup.ensurePerfPipelines(em, { tenantId: TEST_TENANT_ID, organizationId: TEST_ORG_ID }, PERF_V1)
    expect(refs.map((ref) => ref.id)).toEqual(['perf-pipe-1', 'perf-pipe-2'])
    expect(existingDefault.isDefault).toBe(true)
    expect(perfPipe1.isDefault).toBe(false)
    expect(perfPipe2.isDefault).toBe(false)
    expect(em.create).not.toHaveBeenCalled()
    expect(flush).not.toHaveBeenCalled()
  })
})
