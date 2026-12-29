import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { parseSeedPerfOptions, readOwnersFile } from '../options'
import {
  advanceOrderState,
  advanceQuoteState,
  computeLegacySalesInputsChecksum,
  computeSalesInputsChecksum,
  createInitialState,
  decideResume,
  isLegacySeedState,
  pendingBatchRanges,
  readSeedState,
  STATE_FILE_NAME,
  writeSeedState,
  type SeedIdentity,
} from '../state'
import { emptyManifestCounts } from '../types'
import { makeTestContext, TEST_SCOPE } from './fixtures'

const IDENTITY: SeedIdentity = {
  suite: 'sales',
  profile: 'perf-v1',
  tier: 'XS',
  seed: 42,
  anchor: '2026-12-21',
  scale: 1,
  tenantId: TEST_SCOPE.tenantId,
  organizationId: TEST_SCOPE.organizationId,
  orderCount: 500,
  quoteCount: 200,
  referenceMode: 'standalone',
}

const CHECKSUM = 'a'.repeat(64)

describe('sales perfSeed options & checkpoint state', () => {
  it('parses valid CLI options with defaults and camelCase aliases', () => {
    const now = new Date('2026-12-21T08:00:00.000Z')
    const parsed = parseSeedPerfOptions(
      ['--tenantId', TEST_SCOPE.tenantId, '--orgId', TEST_SCOPE.organizationId, '--tier', 'M', '--dryRun'],
      now,
      '/workspace',
    )
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.options.tenantId).toBe(TEST_SCOPE.tenantId)
    expect(parsed.options.organizationId).toBe(TEST_SCOPE.organizationId)
    expect(parsed.options.tier).toBe('M')
    expect(parsed.options.profile).toBe('perf-v1')
    expect(parsed.options.seed).toBe(42)
    expect(parsed.options.anchor).toBe('2026-12-21')
    expect(parsed.options.anchorProvided).toBe(false)
    expect(parsed.options.dryRun).toBe(true)
    expect(parsed.options.ownersFile).toBeNull()
    expect(parsed.options.outDir).toBe(path.resolve('/workspace', '.mercato', 'perf-seed', 'sales', 'M'))
  })

  it('rejects invalid flags, tiers, UUIDs, and numeric options', () => {
    const now = new Date('2026-12-21T08:00:00.000Z')
    expect(parseSeedPerfOptions(['--tenant', 'bad', '--org', TEST_SCOPE.organizationId, '--tier', 'XS'], now, '/w').ok).toBe(false)
    expect(parseSeedPerfOptions(['--tenant', TEST_SCOPE.tenantId, '--org', TEST_SCOPE.organizationId, '--tier', 'XXL'], now, '/w').ok).toBe(false)
    expect(parseSeedPerfOptions(['--tenant', TEST_SCOPE.tenantId, '--org', TEST_SCOPE.organizationId, '--tier', 'XS', '--seed', ''], now, '/w').ok).toBe(false)
    expect(parseSeedPerfOptions(['--tenant', TEST_SCOPE.tenantId, '--org', TEST_SCOPE.organizationId, '--tier', 'XS', '--resume', 'maybe'], now, '/w').ok).toBe(false)
  })

  it('reads and deduplicates owners file entries', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'sales-perf-owners-'))
    try {
      const ownersPath = path.join(dir, 'owners.json')
      const userId = '55555555-5555-4555-8555-555555555555'
      await writeFile(
        ownersPath,
        JSON.stringify({ owners: [{ userId: userId.toUpperCase() }, { userId, staffMemberId: null }] }),
        'utf8',
      )
      await expect(readOwnersFile(ownersPath)).resolves.toEqual([userId])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('rejects --customers-catalog and --catalog-catalog without --link-existing', () => {
    const now = new Date('2026-12-21T08:00:00.000Z')
    const base = ['--tenant', TEST_SCOPE.tenantId, '--org', TEST_SCOPE.organizationId, '--tier', 'XS']
    expect(parseSeedPerfOptions([...base, '--customers-catalog', 'customers.json'], now, '/w').ok).toBe(false)
    expect(parseSeedPerfOptions([...base, '--catalog-catalog', 'catalog.json'], now, '/w').ok).toBe(false)

    const linked = parseSeedPerfOptions(
      [...base, '--link-existing', '--customers-catalog', 'customers.json', '--catalog-catalog', 'catalog.json'],
      now,
      '/w',
    )
    expect(linked.ok).toBe(true)
    if (!linked.ok) return
    expect(linked.options.linkExisting).toBe(true)
    expect(linked.options.customersCatalog).toBe(path.resolve('/w', 'customers.json'))
    expect(linked.options.catalogCatalog).toBe(path.resolve('/w', 'catalog.json'))
  })

  it('decides fresh vs resume vs mismatch conflicts accurately', () => {
    const state = createInitialState(IDENTITY, emptyManifestCounts(), CHECKSUM, new Date('2026-12-21T09:00:00.000Z'))
    expect(decideResume(null, IDENTITY, false)).toEqual({ kind: 'fresh', notice: null })
    expect(decideResume(null, IDENTITY, true).kind).toBe('fresh')
    expect(decideResume(state, IDENTITY, false).kind).toBe('error')
    expect(decideResume(state, IDENTITY, true)).toEqual({ kind: 'resume', state })
    expect(decideResume(state, { ...IDENTITY, seed: 99 }, true).kind).toBe('error')
    expect(decideResume(state, { ...IDENTITY, referenceMode: 'linked' }, true).kind).toBe('error')
    expect(decideResume({ ...state, progress: { ...state.progress, orders: 999 } }, IDENTITY, true).kind).toBe('error')
  })

  it('advances order/quote checkpoints and round-trips seed-state.json atomically', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'sales-perf-state-'))
    try {
      let state = createInitialState(IDENTITY, emptyManifestCounts(), CHECKSUM, new Date('2026-12-21T09:00:00.000Z'))
      state = advanceOrderState(state, 100, { orders: 100, orderLines: 320 }, new Date('2026-12-21T09:01:00.000Z'))
      state = advanceQuoteState(state, 50, { quotes: 50, quoteLines: 140 }, new Date('2026-12-21T09:02:00.000Z'))
      await writeSeedState(dir, state)

      const loaded = await readSeedState(dir)
      expect(loaded).toEqual(state)
      expect(isLegacySeedState(loaded)).toBe(false)
      expect(Array.from(pendingBatchRanges(100, 250, 100))).toEqual([
        { start: 100, end: 200 },
        { start: 200, end: 250 },
      ])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('normalizes base-version standalone checkpoints, verifies legacy checksums, and rejects mixed/linked legacy payloads', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'sales-perf-legacy-state-'))
    try {
      const ctx = makeTestContext({ orderCount: 500, quoteCount: 200 })
      const legacyChecksum = computeLegacySalesInputsChecksum({ refs: ctx.refs, encryptionEnabled: false })
      const newChecksum = computeSalesInputsChecksum({
        refs: ctx.refs,
        encryptionEnabled: false,
        referenceMode: 'standalone',
        catalogInputs: { customers: false, catalog: false },
        linkedPools: null,
      })
      expect(legacyChecksum).not.toBe(newChecksum)

      const legacyPayload = {
        version: 1,
        identity: {
          suite: 'sales',
          profile: IDENTITY.profile,
          tier: IDENTITY.tier,
          seed: IDENTITY.seed,
          anchor: IDENTITY.anchor,
          scale: IDENTITY.scale,
          tenantId: IDENTITY.tenantId,
          organizationId: IDENTITY.organizationId,
          orderCount: IDENTITY.orderCount,
          quoteCount: IDENTITY.quoteCount,
        },
        nextOrderIndex: 120,
        nextQuoteIndex: 15,
        counts: { ...emptyManifestCounts(), orders: 120, quotes: 15 },
        baseline: emptyManifestCounts(),
        inputsChecksum: legacyChecksum,
        startedAt: '2026-12-21T09:00:00.000Z',
        updatedAt: '2026-12-21T09:05:00.000Z',
        insertFinishedAt: null,
      }
      await writeFile(path.join(dir, STATE_FILE_NAME), `${JSON.stringify(legacyPayload, null, 2)}\n`, 'utf8')

      const loaded = await readSeedState(dir)
      expect(loaded).not.toBeNull()
      expect(isLegacySeedState(loaded)).toBe(true)
      expect(loaded?.identity.referenceMode).toBe('standalone')
      expect(loaded?.progress).toEqual({ orders: 120, quotes: 15 })
      expect(loaded?.inputsChecksum).toBe(legacyChecksum)

      expect(decideResume(loaded, IDENTITY, true)).toEqual({ kind: 'resume', state: loaded })
      expect(decideResume(loaded, { ...IDENTITY, referenceMode: 'linked' }, true).kind).toBe('error')

      // Mixed checkpoint (both progress and nextOrderIndex) must be rejected
      await writeFile(
        path.join(dir, STATE_FILE_NAME),
        JSON.stringify({ ...legacyPayload, progress: { orders: 120, quotes: 15 } }),
        'utf8',
      )
      await expect(readSeedState(dir)).rejects.toThrow(/invalid seed checkpoint/i)

      // Legacy shape claiming referenceMode: 'linked' must be rejected
      await writeFile(
        path.join(dir, STATE_FILE_NAME),
        JSON.stringify({ ...legacyPayload, identity: { ...legacyPayload.identity, referenceMode: 'linked' } }),
        'utf8',
      )
      await expect(readSeedState(dir)).rejects.toThrow(/invalid seed checkpoint/i)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
