import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { parseSeedPerfOptions } from '../options'
import { runPerfSeed, SEED_PERF_EXIT } from '../run'
import * as verifyModule from '../verify'
import {
  CUSTOMERS_SUITE,
  STATE_FILE_NAME,
  advanceState,
  computeInputsChecksum,
  createInitialState,
  decideResume,
  isLegacyCustomersSeedState,
  pendingBatchRanges,
  readSeedState,
  writeSeedState,
  type SeedIdentity,
} from '../state'
import { emptyManifestCounts } from '../types'
import { TEST_ORG_ID, TEST_TENANT_ID } from './fixtures'

jest.mock('../insert', () => ({
  ...jest.requireActual('../insert'),
  withPerfSeedLock: async (_db: unknown, _scope: unknown, _outDir: string, run: () => Promise<number>) => run(),
}))

jest.mock('../setup', () => ({
  ...jest.requireActual('../setup'),
  validatePerfSeedScope: async () => null,
}))

const identity: SeedIdentity = {
  suite: CUSTOMERS_SUITE,
  profile: 'perf-v1',
  tier: 'XS',
  seed: 42,
  anchor: '2026-11-26',
  scale: 1,
  tenantId: TEST_TENANT_ID,
  organizationId: TEST_ORG_ID,
  entityCount: 2000,
}

const TEST_INPUTS_CHECKSUM = computeInputsChecksum({ refs: { test: true }, encryptionEnabled: false })

describe('perf seed checkpoint and resume', () => {
  let outDir: string

  beforeEach(async () => {
    outDir = await mkdtemp(path.join(os.tmpdir(), 'perf-seed-'))
  })

  afterEach(async () => {
    await rm(outDir, { recursive: true, force: true })
  })

  it('starts fresh without a checkpoint and refuses to overwrite one without --resume', () => {
    expect(decideResume(null, identity, false)).toEqual({ kind: 'fresh', notice: null })
    expect(decideResume(null, identity, true).kind).toBe('fresh')
    const state = createInitialState(identity, emptyManifestCounts(), TEST_INPUTS_CHECKSUM, new Date('2026-11-26T10:00:00Z'))
    expect(decideResume(state, identity, false).kind).toBe('error')
  })

  it('rejects a checkpoint written for another run identity', () => {
    const state = createInitialState(identity, emptyManifestCounts(), TEST_INPUTS_CHECKSUM, new Date())
    const decision = decideResume(state, { ...identity, seed: 7 }, true)
    expect(decision).toEqual({ kind: 'error', message: expect.stringContaining('seed: checkpoint=42 requested=7') })
  })

  it('persists progress and resumes from the next unprocessed entity', async () => {
    let state = createInitialState(identity, emptyManifestCounts(), TEST_INPUTS_CHECKSUM, new Date('2026-11-26T10:00:00Z'))
    const ranges = pendingBatchRanges(state.progress.nextEntityIndex, identity.entityCount, 750)
    expect(ranges).toEqual([{ start: 0, end: 750 }, { start: 750, end: 1500 }, { start: 1500, end: 2000 }])
    state = advanceState(state, ranges[0].end, { customer_entities: 750, customer_interactions: 7000 }, new Date('2026-11-26T10:01:00Z'))
    await writeSeedState(outDir, state)

    const restored = await readSeedState(outDir)
    const decision = decideResume(restored, identity, true)
    if (decision.kind !== 'resume') throw new Error('expected resume decision')
    expect(decision.state.progress.nextEntityIndex).toBe(750)
    expect(decision.state.counts.customer_entities).toBe(750)
    expect(pendingBatchRanges(decision.state.progress.nextEntityIndex, identity.entityCount, 750)).toEqual([
      { start: 750, end: 1500 },
      { start: 1500, end: 2000 },
    ])
    const finished = advanceState(decision.state, 2000, { customer_entities: 1250 }, new Date())
    expect(finished.counts.customer_entities).toBe(2000)
    expect(finished.counts.customer_interactions).toBe(7000)
    expect(pendingBatchRanges(finished.progress.nextEntityIndex, identity.entityCount, 750)).toEqual([])
  })

  it('returns null when no checkpoint exists', async () => {
    expect(await readSeedState(outDir)).toBeNull()
  })

  it('rejects pre-migration legacy checkpoints (including those with inputsChecksum) with an explicit upgrade message', async () => {
    const legacyCheckpoint = {
      version: 1,
      identity: {
        profile: 'perf-v1',
        tier: 'XS',
        seed: 42,
        anchor: '2026-11-26',
        scale: 1,
        tenantId: TEST_TENANT_ID,
        organizationId: TEST_ORG_ID,
        entityCount: 2000,
      },
      nextEntityIndex: 750,
      counts: emptyManifestCounts(),
      baseline: emptyManifestCounts(),
      inputsChecksum: TEST_INPUTS_CHECKSUM,
      startedAt: '2026-11-26T10:00:00Z',
      updatedAt: '2026-11-26T10:01:00Z',
      insertFinishedAt: null,
    }
    expect(isLegacyCustomersSeedState(legacyCheckpoint)).toBe(true)
    expect(
      isLegacyCustomersSeedState(
        createInitialState(identity, emptyManifestCounts(), TEST_INPUTS_CHECKSUM, new Date('2026-11-26T10:00:00Z')),
      ),
    ).toBe(false)

    await writeFile(path.join(outDir, STATE_FILE_NAME), JSON.stringify(legacyCheckpoint, null, 2))
    await expect(readSeedState(outDir)).rejects.toThrow(/Pre-migration seed checkpoint.*legacy customers perfSeed format/)
  })
})

describe('perf seed CLI options', () => {
  const now = new Date('2026-11-26T12:00:00Z')

  it('applies contract defaults', () => {
    const result = parseSeedPerfOptions(['--tenant', TEST_TENANT_ID, '--org', TEST_ORG_ID, '--tier', 'S', '--owners-file', 'owners.json'], now, '/work')
    if (!result.ok) throw new Error(result.message)
    expect(result.options).toMatchObject({
      profile: 'perf-v1',
      seed: 42,
      anchor: '2026-11-26',
      batch: 1000,
      resume: false,
      dryRun: false,
      scale: 1,
      allowNonEmpty: false,
      ownersFile: '/work/owners.json',
      outDir: '/work/.mercato/perf-seed/S',
    })
    const withAllow = parseSeedPerfOptions(
      ['--tenant', TEST_TENANT_ID, '--org', TEST_ORG_ID, '--tier', 'S', '--owners-file', 'owners.json', '--allow-non-empty'],
      now,
      '/work',
    )
    if (!withAllow.ok) throw new Error(withAllow.message)
    expect(withAllow.options.allowNonEmpty).toBe(true)
  })

  it('requires owners unless running dry, validates the tier, and rejects unrecognized boolean flag values', () => {
    expect(parseSeedPerfOptions(['--tenant', TEST_TENANT_ID, '--org', TEST_ORG_ID, '--tier', 'S'], now, '/work').ok).toBe(false)
    expect(parseSeedPerfOptions(['--tenant', TEST_TENANT_ID, '--org', TEST_ORG_ID, '--tier', 'S', '--dry-run'], now, '/work').ok).toBe(true)
    expect(parseSeedPerfOptions(['--tenant', TEST_TENANT_ID, '--org', TEST_ORG_ID, '--tier', 'XL', '--dry-run'], now, '/work').ok).toBe(false)
    expect(parseSeedPerfOptions(['--tenant', TEST_TENANT_ID, '--org', TEST_ORG_ID, '--tier', 'S', '--dry-run', '--resume', 'flase'], now, '/work').ok).toBe(false)
    const explicitFalse = parseSeedPerfOptions(['--tenant', TEST_TENANT_ID, '--org', TEST_ORG_ID, '--tier', 'S', '--dry-run', '--resume', 'false'], now, '/work')
    expect(explicitFalse.ok).toBe(true)
    if (explicitFalse.ok) expect(explicitFalse.options.resume).toBe(false)
  })

  it('exits with the usage code on invalid input and runs a dry run without a database', async () => {
    const lines: string[] = []
    const deps = {
      createContainer: () => Promise.reject(new Error('[internal] container must not be created')),
      seedDictionaries: async () => undefined,
      ensureCustomFieldDefinitions: async () => undefined,
      writeLine: (line: string) => lines.push(line),
      writeError: (line: string) => lines.push(line),
      now: () => now,
      cwd: '/work',
    }
    expect(await runPerfSeed(['--tier', 'S'], deps)).toBe(SEED_PERF_EXIT.usage)
    const code = await runPerfSeed(['--tenant', TEST_TENANT_ID, '--org', TEST_ORG_ID, '--tier', 'XS', '--scale', '0.1', '--dry-run'], deps)
    expect(code).toBe(SEED_PERF_EXIT.ok)
    expect(lines).toContain('[seed-perf]   customer_entities: 200')
    expect(lines).toContain('[seed-perf]   customer_tags: 50')
  })

  it('refuses to seed a non-empty tenant without --allow-non-empty and disposes the container', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'perf-seed-guard-'))
    const ownersFile = path.join(tempDir, 'owners.json')
    await writeFile(ownersFile, JSON.stringify({ owners: [{ userId: TEST_TENANT_ID }] }))
    const captureSpy = jest.spyOn(verifyModule, 'captureTableCounts').mockResolvedValue({
      ...emptyManifestCounts(),
      customer_entities: 5,
    })
    const dispose = jest.fn(async () => undefined)
    const seedDictionaries = jest.fn(async () => undefined)
    const errors: string[] = []
    try {
      const fakeEm = {
        fork: () => fakeEm,
        getKysely: () => ({}),
        transactional: async () => undefined,
      }
      const fakeContainer = {
        resolve: (token: string) => (token === 'em' ? fakeEm : null),
        hasRegistration: () => false,
        dispose,
      }
      const code = await runPerfSeed(
        ['--tenant', TEST_TENANT_ID, '--org', TEST_ORG_ID, '--tier', 'XS', '--owners-file', ownersFile, '--out-dir', path.join(tempDir, 'out')],
        {
          createContainer: async () => fakeContainer as unknown as never,
          seedDictionaries,
          ensureCustomFieldDefinitions: async () => undefined,
          writeLine: () => undefined,
          writeError: (line) => errors.push(line),
          now: () => now,
          cwd: tempDir,
        },
      )
      expect(code).toBe(SEED_PERF_EXIT.usage)
      expect(errors.some((line) => line.includes('--allow-non-empty'))).toBe(true)
      expect(seedDictionaries).not.toHaveBeenCalled()
      expect(dispose).toHaveBeenCalledTimes(1)
    } finally {
      captureSpy.mockRestore()
      await rm(tempDir, { recursive: true, force: true })
    }
  })
})
