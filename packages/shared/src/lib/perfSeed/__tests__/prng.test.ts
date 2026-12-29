import {
  createRng,
  createSeedNamespace,
  hashSeed,
  seedRecordId,
  uuidV5,
  zipfWeights,
} from '../prng'

const UUID_V5_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

describe('perfSeed prng', () => {
  it('produces identical sequences for the same seed and diverges for different seeds', () => {
    const a = createRng('sales|perf-v1|42')
    const b = createRng('sales|perf-v1|42')
    const c = createRng('sales|perf-v1|43')

    const seqA = Array.from({ length: 16 }, () => a.next())
    const seqB = Array.from({ length: 16 }, () => b.next())
    const seqC = Array.from({ length: 16 }, () => c.next())

    expect(seqA).toEqual(seqB)
    expect(seqA).not.toEqual(seqC)
    for (const value of seqA) {
      expect(value).toBeGreaterThanOrEqual(0)
      expect(value).toBeLessThan(1)
    }
  })

  it('supports numeric seeds deterministically and hashes strings to non-zero uint32', () => {
    const a = createRng(42)
    const b = createRng(42)
    expect(Array.from({ length: 8 }, () => a.next())).toEqual(Array.from({ length: 8 }, () => b.next()))
    expect(hashSeed('seed-a')).toBeGreaterThan(0)
    expect(hashSeed('seed-a')).toBe(hashSeed('seed-a'))
    expect(hashSeed('seed-a')).not.toBe(hashSeed('seed-b'))
  })

  it('bounds int, between, chance, pick, and weighted outputs accurately', () => {
    const rng = createRng('bounds-test')
    expect(rng.int(5, 5)).toBe(5)
    expect(rng.int(10, 3)).toBe(10)

    for (let i = 0; i < 100; i += 1) {
      const n = rng.int(2, 7)
      expect(Number.isInteger(n)).toBe(true)
      expect(n).toBeGreaterThanOrEqual(2)
      expect(n).toBeLessThanOrEqual(7)

      const f = rng.between(10, 20)
      expect(f).toBeGreaterThanOrEqual(10)
      expect(f).toBeLessThan(20)
    }

    expect(rng.chance(0)).toBe(false)
    expect(rng.chance(1)).toBe(true)
    expect(['a', 'b', 'c']).toContain(rng.pick(['a', 'b', 'c']))
    expect(() => rng.pick([])).toThrow(/empty array/)

    const hits = [0, 0, 0]
    for (let i = 0; i < 1000; i += 1) {
      hits[rng.weighted([1, 2, 7])] += 1
    }
    expect(hits[2]).toBeGreaterThan(hits[1])
    expect(hits[1]).toBeGreaterThan(hits[0])
    expect(() => rng.weighted([])).toThrow(/empty array/)
    expect(() => rng.weighted([0, 0])).toThrow(/positive total weight/)
    expect(() => rng.weighted([-1, 5])).toThrow(/non-negative finite weights/)
  })

  it('produces zipf-skewed ranks and weights', () => {
    const rng = createRng('zipf-test')
    expect(rng.zipf(0)).toBe(0)
    expect(rng.zipf(1)).toBe(0)

    let lowHalf = 0
    let highHalf = 0
    for (let i = 0; i < 1000; i += 1) {
      const rank = rng.zipf(100, 1.5)
      expect(rank).toBeGreaterThanOrEqual(0)
      expect(rank).toBeLessThan(100)
      if (rank < 50) lowHalf += 1
      else highHalf += 1
    }
    expect(lowHalf).toBeGreaterThan(highHalf)

    const weights = zipfWeights(4, 1)
    expect(weights).toEqual([1, 0.5, 1 / 3, 0.25])
    expect(zipfWeights(0)).toEqual([])
  })

  it('selects distinct indices with deterministic fallback when picker collides', () => {
    const rng = createRng('distinct-test')
    expect(rng.distinctIndices(5, 0, () => 0)).toEqual([])
    expect(rng.distinctIndices(0, 3, () => 0)).toEqual([])

    const fallback = rng.distinctIndices(4, 3, () => 2)
    expect(fallback).toHaveLength(3)
    expect(new Set(fallback).size).toBe(3)
    expect(fallback).toEqual([2, 0, 1])

    const clamped = rng.distinctIndices(3, 5, () => 999)
    expect(clamped).toEqual([0, 1, 2])
  })

  it('generates deterministic RFC 4122 v5 UUIDs via uuidV5 and seedRecordId', () => {
    const ns = createSeedNamespace({
      suite: 'sales',
      profile: 'perf-v1',
      seed: 42,
      scope: {
        tenantId: '11111111-1111-4111-8111-111111111111',
        organizationId: '22222222-2222-4222-8222-222222222222',
      },
    })
    const direct = uuidV5(ns, 'order:0')
    const composite = seedRecordId(ns, 'order', 0)
    const other = seedRecordId(ns, 'order', 1)

    expect(direct).toMatch(UUID_V5_REGEX)
    expect(composite).toBe(direct)
    expect(other).toMatch(UUID_V5_REGEX)
    expect(other).not.toBe(direct)
  })
})
