import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import {
  advanceSeedState,
  buildManifestBase,
  canonicalJson,
  CATALOG_FILE_NAME,
  checkFreshCollisionGuard,
  checkInputsChecksumGuard,
  checkNonEmptyGuard,
  computeInputsChecksum,
  computeSha256Hex,
  createInitialSeedState,
  createSeedStateSchema,
  decideResume,
  MANIFEST_FILE_NAME,
  markInsertFinished,
  pendingBatchRanges,
  readJsonFile,
  readSeedState,
  resolveResumeAnchor,
  seedIdentityBaseSchema,
  STATE_FILE_NAME,
  writeCatalog,
  writeJsonAtomic,
  writeManifest,
  writeSeedState,
} from '../state'
import type { SeedIdentityBase, SeedStateFile } from '../types'

const SCOPE = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}

type TestIdentity = SeedIdentityBase & { orderCount: number }
type TestProgress = { nextOrderIndex: number }
type TestCounts = { orders: number; lines: number }
type TestState = SeedStateFile<TestIdentity, TestProgress, TestCounts>

const BASE_IDENTITY: TestIdentity = {
  suite: 'sales',
  profile: 'perf-v1',
  tier: 'XS',
  seed: 42,
  anchor: '2026-12-23',
  scale: 1,
  tenantId: SCOPE.tenantId,
  organizationId: SCOPE.organizationId,
  orderCount: 100,
}

describe('perfSeed state', () => {
  it('serializes canonicalJson deterministically regardless of key order and omits undefined keys', () => {
    const left = canonicalJson({ b: 2, a: { y: 1, x: 0, skipped: undefined }, list: [1, undefined, new Date('2026-01-01T00:00:00.000Z')] })
    const right = canonicalJson({ list: [1, null, '2026-01-01T00:00:00.000Z'], a: { x: 0, y: 1 }, b: 2 })
    expect(left).toBe(right)
    expect(canonicalJson(undefined)).toBe('null')
    expect(computeSha256Hex(undefined)).toMatch(/^[0-9a-f]{64}$/)
  })

  it('computes inputsChecksum incorporating refs, encryption flag, and optional extra fingerprints', () => {
    const base = computeInputsChecksum({ refs: { tags: ['a', 'b'] }, encryptionEnabled: true })
    const same = computeInputsChecksum({ refs: { tags: ['a', 'b'] }, encryptionEnabled: true })
    const toggledEnc = computeInputsChecksum({ refs: { tags: ['a', 'b'] }, encryptionEnabled: false })
    const withLinked = computeInputsChecksum({
      refs: { tags: ['a', 'b'] },
      encryptionEnabled: true,
      extra: { linkedFingerprint: 'abc123' },
    })
    const withDifferentLinked = computeInputsChecksum({
      refs: { tags: ['a', 'b'] },
      encryptionEnabled: true,
      extra: { linkedFingerprint: 'def456' },
    })

    expect(base).toMatch(/^[0-9a-f]{64}$/)
    expect(base).toBe(same)
    expect(base).not.toBe(toggledEnc)
    expect(base).not.toBe(withLinked)
    expect(withLinked).not.toBe(withDifferentLinked)
  })

  it('handles decideResume across fresh, collision, identity mismatch, progress overflow, and valid resume', () => {
    const checksum = computeInputsChecksum({ refs: { ok: true }, encryptionEnabled: false })
    const initial: TestState = createInitialSeedState({
      identity: BASE_IDENTITY,
      initialProgress: { nextOrderIndex: 0 },
      initialCounts: { orders: 0, lines: 0 },
      baseline: { orders: 0, lines: 0 },
      inputsChecksum: checksum,
      now: new Date('2026-12-23T10:00:00.000Z'),
    })

    expect(decideResume(null, BASE_IDENTITY, false)).toEqual({ kind: 'fresh', notice: null })
    expect(decideResume(null, BASE_IDENTITY, true)).toEqual({
      kind: 'fresh',
      notice: expect.stringMatching(/No checkpoint found/),
    })

    const noResume = decideResume(initial, BASE_IDENTITY, false)
    expect(noResume.kind).toBe('error')

    const mismatched = decideResume(initial, { ...BASE_IDENTITY, seed: 99 }, true)
    expect(mismatched.kind).toBe('error')
    if (mismatched.kind === 'error') expect(mismatched.message).toContain('seed: checkpoint=42 requested=99')

    const overflowed = decideResume(
      { ...initial, progress: { nextOrderIndex: 150 } },
      BASE_IDENTITY,
      true,
      { progressLimits: { nextOrderIndex: 100 } },
    )
    expect(overflowed.kind).toBe('error')
    if (overflowed.kind === 'error') expect(overflowed.message).toContain('exceeds the size of the dataset')

    const valid = decideResume(
      { ...initial, progress: { nextOrderIndex: 50 } },
      BASE_IDENTITY,
      true,
      { progressLimits: { nextOrderIndex: 100 } },
    )
    expect(valid.kind).toBe('resume')
    if (valid.kind === 'resume') expect(valid.state.progress.nextOrderIndex).toBe(50)
  })

  it('enforces run-mode, inputsChecksum, collision guards, and resume anchor reuse', () => {
    const checksum = computeInputsChecksum({ refs: {}, encryptionEnabled: false })
    const saved = createInitialSeedState({
      identity: { ...BASE_IDENTITY, anchor: '2026-11-01' },
      initialProgress: { nextOrderIndex: 10 },
      initialCounts: { orders: 10, lines: 30 },
      baseline: { orders: 0, lines: 0 },
      inputsChecksum: checksum,
      now: new Date('2026-12-23T10:00:00.000Z'),
    })

    expect(resolveResumeAnchor(saved, { resume: true, anchor: '2026-12-23', anchorProvided: false })).toBe('2026-11-01')
    expect(resolveResumeAnchor(saved, { resume: true, anchor: '2026-12-23', anchorProvided: true })).toBe('2026-12-23')
    expect(resolveResumeAnchor(saved, { resume: false, anchor: '2026-12-23', anchorProvided: false })).toBe('2026-12-23')

    expect(checkNonEmptyGuard({ decisionKind: 'fresh', existingCount: 5, allowNonEmpty: false, tableLabel: 'sales_orders' })).toEqual({
      ok: false,
      message: expect.stringContaining('sales_orders'),
    })
    expect(checkNonEmptyGuard({ decisionKind: 'fresh', existingCount: 5, allowNonEmpty: true })).toEqual({ ok: true })
    expect(checkNonEmptyGuard({ decisionKind: 'resume', existingCount: 5, allowNonEmpty: false })).toEqual({ ok: true })

    expect(checkInputsChecksumGuard({ decisionKind: 'resume', savedChecksum: 'a'.repeat(64), currentChecksum: 'b'.repeat(64), detail: 'linked customers' })).toEqual({
      ok: false,
      message: expect.stringContaining('linked customers'),
    })
    expect(checkInputsChecksumGuard({ decisionKind: 'resume', savedChecksum: undefined, currentChecksum: 'b'.repeat(64) })).toEqual({
      ok: false,
      message: expect.stringContaining('predates input verification'),
    })
    expect(checkInputsChecksumGuard({ decisionKind: 'fresh', savedChecksum: undefined, currentChecksum: 'b'.repeat(64) })).toEqual({ ok: true })

    expect(checkFreshCollisionGuard({ decisionKind: 'fresh', existingRowCount: 1, conflictingKeys: ['ORD-0001'] })).toEqual({
      ok: false,
      message: expect.stringContaining('ORD-0001'),
    })
    expect(checkFreshCollisionGuard({ decisionKind: 'resume', existingRowCount: 1 })).toEqual({ ok: true })
  })

  it('advances state, generates pendingBatchRanges, and builds manifest base with linkedReferences', () => {
    const checksum = computeInputsChecksum({ refs: {}, encryptionEnabled: false })
    const start = new Date('2026-12-23T10:00:00.000Z')
    let state = createInitialSeedState({
      identity: BASE_IDENTITY,
      initialProgress: { nextOrderIndex: 0 },
      initialCounts: { orders: 0, lines: 0 },
      baseline: { orders: 0, lines: 0 },
      inputsChecksum: checksum,
      now: start,
    })
    state = advanceSeedState(state, {
      progress: { nextOrderIndex: 25 },
      countDelta: { orders: 25, lines: 75 },
      now: new Date('2026-12-23T10:01:00.000Z'),
    })
    state = markInsertFinished(state, new Date('2026-12-23T10:02:00.000Z'))
    expect(state.counts).toEqual({ orders: 25, lines: 75 })
    expect(state.insertFinishedAt).toBe('2026-12-23T10:02:00.000Z')

    expect(pendingBatchRanges(0, 10, 4)).toEqual([
      { start: 0, end: 4 },
      { start: 4, end: 8 },
      { start: 8, end: 10 },
    ])
    expect(pendingBatchRanges(10, 10, 4)).toEqual([])
    expect(() => pendingBatchRanges(0, 10, 0)).toThrow(/positive integer/)

    const manifest = buildManifestBase({
      suite: 'sales',
      profile: 'perf-v1',
      tier: 'XS',
      seed: 42,
      anchor: '2026-12-23',
      scale: 1,
      scope: SCOPE,
      counts: state.counts,
      linkedReferences: {
        customers: { source: 'database', table: 'customer_entities', count: 50, fingerprint: 'f'.repeat(64) },
      },
      startedAt: start.toISOString(),
      finishedAt: new Date('2026-12-23T10:02:00.000Z'),
    })
    expect(manifest.durationMs).toBe(120_000)
    expect(manifest.checksum).toMatch(/^[0-9a-f]{64}$/)
    expect(manifest.linkedReferences?.customers.count).toBe(50)
  })

  it('writes and reads seed-state.json, manifest.json, and catalog.json atomically', async () => {
    const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'perf-seed-state-'))
    try {
      expect(await readSeedState(outDir)).toBeNull()

      const customSchema = createSeedStateSchema({
        identity: seedIdentityBaseSchema.extend({ orderCount: z.number().int().positive() }),
        progress: z.object({ nextOrderIndex: z.number().int().nonnegative() }),
        counts: z.object({ orders: z.number().int().nonnegative(), lines: z.number().int().nonnegative() }),
      })

      const state = createInitialSeedState({
        identity: BASE_IDENTITY,
        initialProgress: { nextOrderIndex: 10 },
        initialCounts: { orders: 10, lines: 20 },
        baseline: { orders: 0, lines: 0 },
        inputsChecksum: 'a'.repeat(64),
        now: new Date('2026-12-23T10:00:00.000Z'),
      })

      const statePath = await writeSeedState(outDir, state)
      expect(path.basename(statePath)).toBe(STATE_FILE_NAME)
      const loaded = await readSeedState(outDir, customSchema)
      expect(loaded).toEqual(state)

      const manifest = buildManifestBase({
        suite: 'sales',
        profile: 'perf-v1',
        tier: 'XS',
        seed: 42,
        anchor: '2026-12-23',
        scale: 1,
        scope: SCOPE,
        counts: state.counts,
        startedAt: state.startedAt,
        finishedAt: new Date('2026-12-23T10:00:05.000Z'),
      })
      const manifestPath = await writeManifest(outDir, manifest)
      const catalogPath = await writeCatalog(outDir, { version: 1, suite: 'sales', ids: ['a', 'b'] })
      expect(path.basename(manifestPath)).toBe(MANIFEST_FILE_NAME)
      expect(path.basename(catalogPath)).toBe(CATALOG_FILE_NAME)
      expect(await readJsonFile(manifestPath)).toEqual(manifest)
      expect(await readJsonFile(catalogPath)).toEqual({ version: 1, suite: 'sales', ids: ['a', 'b'] })

      const corruptedPath = path.join(outDir, STATE_FILE_NAME)
      await writeJsonAtomic(corruptedPath, { version: 2 })
      await expect(readSeedState(outDir)).rejects.toThrow(/invalid seed checkpoint/)

      await fs.writeFile(corruptedPath, '{broken', 'utf8')
      await expect(readSeedState(outDir)).rejects.toThrow(/invalid seed checkpoint/)
    } finally {
      await fs.rm(outDir, { recursive: true, force: true })
    }
  })
})
