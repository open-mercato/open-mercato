import { createHash } from 'node:crypto'
import { buildCatalog, buildManifest } from '../catalog'
import { buildBatch, parseAnchorDate, resolveThreadCount } from '../generator'
import {
  MESSAGE_PRIORITIES,
  MESSAGE_STATUSES,
  PERF_PROFILES,
  REGISTERED_MESSAGE_TYPES,
  THREAD_BUCKETS,
} from '../profile'
import { batchCounts } from '../run'
import type { GeneratorContext } from '../types'

const SCOPE = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}

const OWNERS = [
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4',
]

function makeCtx(): GeneratorContext {
  const profile = PERF_PROFILES['perf-v1']
  return {
    profile,
    tier: 'XS',
    seed: 42,
    anchor: parseAnchorDate('2026-11-26'),
    scope: SCOPE,
    threadCount: resolveThreadCount(profile, 'XS', 0.1),
    refs: { owners: OWNERS },
    hashToken: (raw) => createHash('sha256').update(raw).digest('hex'),
  }
}

describe('messages perfSeed catalog and manifest', () => {
  it('builds a deterministic catalog with all message buckets, slices, and exact search term counts', () => {
    const ctx = makeCtx()
    const batch = buildBatch(ctx, 0, ctx.threadCount)
    const catalog = buildCatalog(ctx)
    expect(catalog).toEqual(buildCatalog(ctx))

    expect(catalog.version).toBe(1)
    expect(catalog.suite).toBe('messages')
    expect(catalog.tenantId).toBe(SCOPE.tenantId)
    expect(catalog.organizationId).toBe(SCOPE.organizationId)

    for (const bucket of THREAD_BUCKETS) {
      expect(catalog.threads.byBucket[bucket].length).toBeGreaterThan(0)
    }
    expect(catalog.threads.hot.length).toBeGreaterThan(0)
    expect(catalog.threads.recent.length).toBeGreaterThan(0)

    for (const type of REGISTERED_MESSAGE_TYPES) {
      expect(catalog.messages.byType[type].length).toBeGreaterThan(0)
    }
    for (const status of MESSAGE_STATUSES) {
      expect(catalog.messages.byStatus[status].length).toBeGreaterThan(0)
    }
    for (const priority of MESSAGE_PRIORITIES) {
      expect(catalog.messages.byPriority[priority].length).toBeGreaterThan(0)
    }
    expect(catalog.messages.byVisibility.internal.length).toBeGreaterThan(0)
    expect(catalog.messages.byVisibility.public.length).toBeGreaterThan(0)
    expect(catalog.messages.withObjects.length).toBeGreaterThan(0)
    expect(catalog.messages.withActions.length).toBeGreaterThan(0)
    expect(catalog.messages.confirmed.length).toBeGreaterThan(0)
    expect(catalog.messages.withAccessTokens.length).toBeGreaterThan(0)
    expect(catalog.messages.withChannelInboxStates.length).toBeGreaterThan(0)
    expect(catalog.messages.withExternalParticipants.length).toBeGreaterThan(0)
    expect(catalog.externalEmailPrefixes.length).toBeGreaterThan(0)

    // Verify searchTerms (unique, common, prefix, noMatch) match actual generated message subjects
    expect(catalog.searchTerms.unique.length).toBeGreaterThan(0)
    expect(catalog.searchTerms.common.length).toBeGreaterThan(0)
    expect(catalog.searchTerms.prefix.length).toBeGreaterThan(0)
    expect(catalog.searchTerms.noMatch.length).toBeGreaterThan(0)

    const subjects = batch.rows.messages.map((row) => String(row.subject).toLowerCase())
    for (const entry of catalog.searchTerms.unique) {
      const actual = subjects.filter((subject) => subject.includes(entry.term.toLowerCase())).length
      expect(actual).toBe(entry.expected)
    }
    for (const entry of catalog.searchTerms.common) {
      const actual = subjects.filter((subject) => subject.includes(entry.term.toLowerCase())).length
      expect(actual).toBe(entry.expected)
    }
    for (const entry of catalog.searchTerms.prefix) {
      const actual = subjects.filter((subject) => subject.includes(entry.term.toLowerCase())).length
      expect(actual).toBe(entry.expected)
    }
    for (const entry of catalog.searchTerms.noMatch) {
      const actual = subjects.filter((subject) => subject.includes(entry.term.toLowerCase())).length
      expect(actual).toBe(0)
      expect(entry.expected).toBe(0)
    }
  })

  it('keeps the requested manifest scale when thread counts were rounded', () => {
    const ctx = { ...makeCtx(), scale: 0.101 }
    const batch = buildBatch(ctx, 0, ctx.threadCount)
    const manifest = buildManifest(ctx, batchCounts(batch), {
      startedAt: '2026-11-26T00:00:00.000Z',
      finishedAt: new Date('2026-11-26T00:00:01.000Z'),
    })
    expect(manifest.scale).toBe(0.101)
  })

  it('builds manifest with stable checksum and accurate timing', () => {
    const ctx = makeCtx()
    const batch = buildBatch(ctx, 0, ctx.threadCount)
    const counts = batchCounts(batch)
    const manifestA = buildManifest(ctx, counts, {
      startedAt: '2026-11-26T10:00:00.000Z',
      finishedAt: new Date('2026-11-26T10:00:05.000Z'),
    })
    const manifestB = buildManifest(ctx, counts, {
      startedAt: '2026-11-26T11:00:00.000Z',
      finishedAt: new Date('2026-11-26T11:00:10.000Z'),
    })

    expect(manifestA.suite).toBe('messages')
    expect(manifestA.counts).toEqual(counts)
    expect(manifestA.durationMs).toBe(5000)
    expect(manifestA.checksum).toMatch(/^[0-9a-f]{64}$/)
    expect(manifestA.checksum).toBe(manifestB.checksum)
  })
})
