import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { parseSeedPerfOptions } from '../options'
import { runPerfSeed, SEED_PERF_EXIT } from '../run'
import {
  advanceProductState,
  advanceServiceState,
  CATALOG_SEED_STATE_VERSION,
  computeInputsChecksum,
  createInitialState,
  decideResume,
  pendingBatchRanges,
  readSeedState,
  resolveResumeAnchor,
  STATE_FILE_NAME,
  writeSeedState,
  type SeedIdentity,
} from '../state'
import { emptyManifestCounts } from '../types'
import { TEST_ORG_ID, TEST_TENANT_ID } from './fixtures'

const identity: SeedIdentity = {
  suite: 'catalog',
  profile: 'perf-v2',
  tier: 'XS',
  seed: 42,
  anchor: '2026-11-26',
  scale: 1,
  tenantId: TEST_TENANT_ID,
  organizationId: TEST_ORG_ID,
  productCount: 500,
  serviceCount: 25,
}

const SAMPLE_CHECKSUM = computeInputsChecksum({
  refs: { categories: 136, tags: 50 },
  encryptionEnabled: false,
})

describe('catalog perf seed checkpoint and resume', () => {
  let outDir: string

  beforeEach(async () => {
    outDir = await mkdtemp(path.join(os.tmpdir(), 'catalog-perf-seed-'))
  })

  afterEach(async () => {
    await rm(outDir, { recursive: true, force: true })
  })

  it('starts fresh without a checkpoint and refuses to overwrite one without --resume', () => {
    expect(decideResume(null, identity, false)).toEqual({ kind: 'fresh', notice: null })
    expect(decideResume(null, identity, true).kind).toBe('fresh')
    const state = createInitialState(identity, emptyManifestCounts(), SAMPLE_CHECKSUM, new Date('2026-11-26T10:00:00Z'))
    expect(decideResume(state, identity, false).kind).toBe('error')
  })

  it('rejects a checkpoint written for another run identity or with out-of-range progress', () => {
    const state = createInitialState(identity, emptyManifestCounts(), SAMPLE_CHECKSUM, new Date())
    const decision = decideResume(state, { ...identity, seed: 7 }, true)
    expect(decision).toEqual({ kind: 'error', message: expect.stringContaining('seed: checkpoint=42 requested=7') })

    const overflow = decideResume(
      { ...state, progress: { nextProductIndex: 600, nextServiceIndex: 0 } },
      identity,
      true,
    )
    expect(overflow).toEqual({ kind: 'error', message: expect.stringContaining('nextProductIndex') })
  })

  it('persists progress with inputsChecksum, reuses saved anchor on resume, and resumes from the next unprocessed batch', async () => {
    let state = createInitialState(identity, emptyManifestCounts(), SAMPLE_CHECKSUM, new Date('2026-11-26T10:00:00Z'))
    const ranges = pendingBatchRanges(state.progress.nextProductIndex, identity.productCount, 200)
    expect(ranges).toEqual([
      { start: 0, end: 200 },
      { start: 200, end: 400 },
      { start: 400, end: 500 },
    ])
    state = advanceProductState(state, 200, { products: 200, variants: 740 }, new Date('2026-11-26T10:01:00Z'))
    await writeSeedState(outDir, state)

    const restored = await readSeedState(outDir)
    expect(restored?.version).toBe(CATALOG_SEED_STATE_VERSION)
    expect(resolveResumeAnchor(restored, { resume: true, anchor: '2026-12-01', anchorProvided: false })).toBe('2026-11-26')
    expect(resolveResumeAnchor(restored, { resume: true, anchor: '2026-12-01', anchorProvided: true })).toBe('2026-12-01')

    const decision = decideResume(restored, identity, true)
    if (decision.kind !== 'resume') throw new Error('expected resume decision')
    expect(decision.state.inputsChecksum).toBe(SAMPLE_CHECKSUM)
    expect(decision.state.progress.nextProductIndex).toBe(200)
    expect(decision.state.counts.products).toBe(200)
    expect(pendingBatchRanges(decision.state.progress.nextProductIndex, identity.productCount, 200)).toEqual([
      { start: 200, end: 400 },
      { start: 400, end: 500 },
    ])

    const afterProducts = advanceProductState(decision.state, 500, { products: 300 }, new Date())
    const afterServices = advanceServiceState(afterProducts, 25, 25, new Date())
    expect(afterServices.counts.products).toBe(500)
    expect(afterServices.counts.variants).toBe(740)
    expect(afterServices.counts.services).toBe(25)
    expect(pendingBatchRanges(afterServices.progress.nextServiceIndex, identity.serviceCount, 200)).toEqual([])
  })

  it('returns null when no checkpoint exists', async () => {
    expect(await readSeedState(outDir)).toBeNull()
  })

  it('rejects legacy pre-migration v1 flat checkpoints with actionable perf-v2 retirement guidance', async () => {
    await writeFile(
      path.join(outDir, STATE_FILE_NAME),
      JSON.stringify({
        version: 1,
        identity: { ...identity, profile: 'perf-v1' },
        nextProductIndex: 200,
        nextServiceIndex: 0,
        counts: emptyManifestCounts(),
        baseline: emptyManifestCounts(),
        startedAt: '2026-11-26T10:00:00.000Z',
        updatedAt: '2026-11-26T10:01:00.000Z',
        insertFinishedAt: null,
      }),
    )
    await expect(readSeedState(outDir)).rejects.toThrow(/Legacy catalog seed-perf v1 checkpoint.*retired.*perf-v2/)
  })
})

describe('catalog perf seed CLI options', () => {
  const now = new Date('2026-11-26T12:00:00Z')

  it('applies catalog contract defaults and accepts --owners-file without requiring it', () => {
    const withOwners = parseSeedPerfOptions(
      ['--tenant', TEST_TENANT_ID, '--org', TEST_ORG_ID, '--tier', 'S', '--owners-file', 'owners.json'],
      now,
      '/work',
    )
    if (!withOwners.ok) throw new Error(withOwners.message)
    expect(withOwners.options).toMatchObject({
      profile: 'perf-v2',
      seed: 42,
      anchor: '2026-11-26',
      anchorProvided: false,
      batch: 1000,
      resume: false,
      dryRun: false,
      scale: 1,
      allowNonEmpty: false,
      ownersFile: '/work/owners.json',
      outDir: '/work/.mercato/perf-seed/catalog/S',
    })

    const withoutOwners = parseSeedPerfOptions(['--tenant', TEST_TENANT_ID, '--org', TEST_ORG_ID, '--tier', 'M'], now, '/work')
    expect(withoutOwners.ok).toBe(true)
    if (withoutOwners.ok) expect(withoutOwners.options.ownersFile).toBeNull()

    const withAllow = parseSeedPerfOptions(
      ['--tenant', TEST_TENANT_ID, '--org', TEST_ORG_ID, '--tier', 'L', '--allow-non-empty'],
      now,
      '/work',
    )
    expect(withAllow.ok).toBe(true)
    if (withAllow.ok) expect(withAllow.options.allowNonEmpty).toBe(true)
  })

  it('rejects retired perf-v1 profile and invalid tiers, profiles, calendar dates, and unrecognized boolean flag values', () => {
    const retired = parseSeedPerfOptions(['--tenant', TEST_TENANT_ID, '--org', TEST_ORG_ID, '--tier', 'S', '--profile', 'perf-v1'], now, '/work')
    expect(retired.ok).toBe(false)
    if (!retired.ok) expect(retired.message).toMatch(/perf-v1.*retired.*perf-v2/)

    expect(parseSeedPerfOptions(['--tenant', TEST_TENANT_ID, '--org', TEST_ORG_ID, '--tier', 'XL'], now, '/work').ok).toBe(false)
    expect(parseSeedPerfOptions(['--tenant', TEST_TENANT_ID, '--org', TEST_ORG_ID, '--tier', 'S', '--profile', 'perf-v9'], now, '/work').ok).toBe(false)
    expect(parseSeedPerfOptions(['--tenant', TEST_TENANT_ID, '--org', TEST_ORG_ID, '--tier', 'S', '--anchor', '2026-02-30'], now, '/work').ok).toBe(false)
    expect(parseSeedPerfOptions(['--tenant', TEST_TENANT_ID, '--org', TEST_ORG_ID, '--tier', 'S', '--resume', 'flase'], now, '/work').ok).toBe(false)
    const explicitFalse = parseSeedPerfOptions(['--tenant', TEST_TENANT_ID, '--org', TEST_ORG_ID, '--tier', 'S', '--resume', 'false'], now, '/work')
    expect(explicitFalse.ok).toBe(true)
    if (explicitFalse.ok) expect(explicitFalse.options.resume).toBe(false)
  })

  it('exits with usage code (2) on invalid input and runs a dry run without a database', async () => {
    const lines: string[] = []
    const deps = {
      createContainer: () => Promise.reject(new Error('[internal] container must not be created')),
      seedUnits: async () => undefined,
      writeLine: (line: string) => lines.push(line),
      writeError: (line: string) => lines.push(line),
      now: () => now,
      cwd: '/work',
    }
    expect(await runPerfSeed(['--tier', 'S'], deps)).toBe(SEED_PERF_EXIT.usage)
    const code = await runPerfSeed(
      ['--tenant', TEST_TENANT_ID, '--org', TEST_ORG_ID, '--tier', 'XS', '--scale', '0.1', '--owners-file', '/nonexistent/owners.json', '--dry-run'],
      deps,
    )
    expect(code).toBe(SEED_PERF_EXIT.ok)
    expect(lines).toContain('[catalog:seed-perf]   products: 50')
    expect(lines).toContain('[catalog:seed-perf]   categories: 136')
    expect(lines).toContain('[catalog:seed-perf]   tags: 50')
  })
})
