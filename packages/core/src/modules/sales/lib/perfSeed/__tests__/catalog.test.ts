import { buildCatalog, buildManifest, canonicalJson, manifestChecksum } from '../catalog'
import { emptyManifestCounts } from '../types'
import { makeTestContext } from './fixtures'

describe('sales perfSeed catalog & manifest', () => {
  it('computes deterministic canonical checksums regardless of key ordering', () => {
    const a = canonicalJson({ b: 1, a: { d: 2, c: 3 } })
    const b = canonicalJson({ a: { c: 3, d: 2 }, b: 1 })
    expect(a).toBe(b)

    const counts = { ...emptyManifestCounts(), orders: 100, quotes: 40 }
    const hashA = manifestChecksum({
      suite: 'sales',
      profile: 'perf-v1',
      tier: 'XS',
      seed: 42,
      anchor: '2026-12-21',
      scale: 1,
      counts,
    })
    const hashB = manifestChecksum({
      suite: 'sales',
      profile: 'perf-v1',
      tier: 'XS',
      seed: 42,
      anchor: '2026-12-21',
      scale: 1,
      counts,
    })
    expect(hashA).toBe(hashB)
    expect(hashA).toMatch(/^[0-9a-f]{64}$/)
  })

  it('builds deterministic manifest and catalog with unique order search terms and bounded pools', () => {
    const ctx = makeTestContext({ orderCount: 120, quoteCount: 48 })
    const catalogA = buildCatalog(ctx)
    const catalogB = buildCatalog(ctx)
    expect(catalogA).toEqual(catalogB)

    expect(catalogA.suite).toBe('sales')
    expect(catalogA.version).toBe(1)
    expect(catalogA.orders.hot).toHaveLength(50)
    expect(catalogA.quotes.hot).toHaveLength(20)
    expect(catalogA.searchTerms.unique).toHaveLength(50)
    expect(catalogA.searchTerms.unique[0]).toEqual({
      term: 'SO-PERF-0000001',
      orderId: catalogA.orders.hot[0],
      expected: 1,
    })
    expect(catalogA.searchTerms.noMatch.length).toBeGreaterThan(0)
    expect(catalogA.channels).toHaveLength(ctx.refs.channels.length)
    expect(catalogA.tags).toHaveLength(ctx.refs.tags.length)
    expect(catalogA.customers.ids.length).toBeGreaterThan(0)
    expect(catalogA.shipments.ids.length).toBeGreaterThan(0)
    expect(catalogA.invoices.ids.length).toBeGreaterThan(0)
    expect(catalogA.payments.ids.length).toBeGreaterThan(0)
    expect(catalogA.quotes.acceptanceTokens.length).toBeGreaterThan(0)

    const totalBucketedOrders =
      catalogA.orders.light.length
      + catalogA.orders.medium.length
      + catalogA.orders.heavy.length
      + catalogA.orders.extreme.length
    expect(totalBucketedOrders).toBe(120)

    const counts = { ...emptyManifestCounts(), orders: 120, quotes: 48 }
    const manifest = buildManifest(ctx, counts, {
      startedAt: '2026-12-21T10:00:00.000Z',
      finishedAt: new Date('2026-12-21T10:00:05.500Z'),
    })
    expect(manifest.suite).toBe('sales')
    expect(manifest.durationMs).toBe(5500)
    expect(manifest.counts.orders).toBe(120)
    expect(manifest.checksum).toMatch(/^[0-9a-f]{64}$/)
  })
})
