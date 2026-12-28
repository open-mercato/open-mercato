import { deduplicateResults, mergeAndRankResults, normalizeScores } from '../lib/merger'
import type { ResultMergeConfig, SearchResult, SearchStrategyId } from '../types'

const DEFAULT_CONFIG: ResultMergeConfig = {
  duplicateHandling: 'highest_score',
}

function createResult(overrides: Partial<SearchResult> = {}): SearchResult {
  return {
    entityId: 'customers:company',
    recordId: 'record-1',
    score: 0.5,
    source: 'tokens',
    ...overrides,
  }
}

function createConfig(overrides: Partial<ResultMergeConfig> = {}): ResultMergeConfig {
  return {
    ...DEFAULT_CONFIG,
    ...overrides,
  }
}

function rrf(rank: number, weight = 1): number {
  return weight / (60 + rank + 1)
}

describe('merger', () => {
  describe('mergeAndRankResults', () => {
    it('returns an empty array when there are no results', () => {
      expect(mergeAndRankResults([], createConfig())).toEqual([])
    })

    it('combines RRF scores and enriches missing presenter data from another strategy', () => {
      const merged = mergeAndRankResults(
        [
          createResult({
            source: 'tokens',
            score: 0.3,
            metadata: { origin: 'tokens' },
          }),
          createResult({
            source: 'fulltext',
            score: 0.9,
            presenter: { title: 'Acme Corp', subtitle: 'Company' },
            url: '/backend/customers/record-1',
            links: [{ href: '/backend/customers/record-1/edit', label: 'Edit' }],
          }),
        ],
        createConfig({
          strategyWeights: {
            tokens: 0.8,
            fulltext: 1.2,
          } as Record<SearchStrategyId, number>,
        }),
      )

      expect(merged).toHaveLength(1)
      expect(merged[0]).toMatchObject({
        source: 'tokens',
        presenter: { title: 'Acme Corp', subtitle: 'Company' },
        url: '/backend/customers/record-1',
        links: [{ href: '/backend/customers/record-1/edit', label: 'Edit' }],
      })
      expect(merged[0].score).toBeCloseTo(rrf(0, 0.8) + rrf(0, 1.2))
      expect(merged[0].metadata).toEqual(
        expect.objectContaining({
          origin: 'tokens',
          _sources: ['tokens', 'fulltext'],
          _rrfScore: expect.any(Number),
        }),
      )
      expect(merged[0].metadata?._rrfScore).toBeCloseTo(rrf(0, 0.8) + rrf(0, 1.2))
    })

    it('prefers the duplicate with the stronger contribution when both results have presenters', () => {
      const merged = mergeAndRankResults(
        [
          createResult({
            source: 'tokens',
            score: 0.95,
            presenter: { title: 'Token Result' },
            url: '/tokens/record-1',
          }),
          createResult({
            source: 'fulltext',
            score: 0.2,
            presenter: { title: 'Fulltext Result' },
            url: '/fulltext/record-1',
          }),
        ],
        createConfig({
          strategyWeights: {
            tokens: 0.8,
            fulltext: 1.2,
          } as Record<SearchStrategyId, number>,
        }),
      )

      expect(merged).toHaveLength(1)
      expect(merged[0]).toMatchObject({
        source: 'fulltext',
        presenter: { title: 'Fulltext Result' },
        url: '/fulltext/record-1',
      })
      expect(merged[0].score).toBeCloseTo(rrf(0, 0.8) + rrf(0, 1.2))
    })

    it('keeps the presented result when a later duplicate lacks presenter data', () => {
      const merged = mergeAndRankResults(
        [
          createResult({
            source: 'fulltext',
            presenter: { title: 'Fulltext Result' },
            url: '/fulltext/record-1',
          }),
          createResult({
            source: 'tokens',
            score: 0.9,
            url: '/tokens/record-1',
          }),
        ],
        createConfig({
          strategyWeights: {
            fulltext: 1.2,
            tokens: 0.8,
          } as Record<SearchStrategyId, number>,
        }),
      )

      expect(merged).toHaveLength(1)
      expect(merged[0]).toMatchObject({
        source: 'fulltext',
        presenter: { title: 'Fulltext Result' },
        url: '/fulltext/record-1',
      })
    })

    it('keeps the duplicate with the stronger contribution when neither result has presenter data', () => {
      const merged = mergeAndRankResults(
        [
          createResult({
            source: 'tokens',
            url: '/tokens/record-1',
          }),
          createResult({
            source: 'fulltext',
            url: '/fulltext/record-1',
          }),
        ],
        createConfig({
          strategyWeights: {
            tokens: 0.8,
            fulltext: 1.2,
          } as Record<SearchStrategyId, number>,
        }),
      )

      expect(merged).toHaveLength(1)
      expect(merged[0]).toMatchObject({
        source: 'fulltext',
        url: '/fulltext/record-1',
      })
    })

    it('filters out results below the configured minimum score threshold', () => {
      const merged = mergeAndRankResults(
        [
          createResult({
            source: 'fulltext',
            recordId: 'record-1',
          }),
          createResult({
            source: 'tokens',
            recordId: 'record-2',
          }),
        ],
        createConfig({
          minScore: 0.015,
          strategyWeights: {
            fulltext: 1.2,
            tokens: 0.8,
          } as Record<SearchStrategyId, number>,
        }),
      )

      expect(merged).toHaveLength(1)
      expect(merged[0]?.recordId).toBe('record-1')
      expect(merged[0]?.score).toBeCloseTo(rrf(0, 1.2))
    })

    it('does not coalesce the same entity/record from different organizations', () => {
      const merged = mergeAndRankResults(
        [
          createResult({
            source: 'tokens',
            recordId: 'record-1',
            organizationId: 'org-a',
            presenter: { title: 'Org A Record' },
          }),
          createResult({
            source: 'fulltext',
            recordId: 'record-1',
            organizationId: 'org-b',
            presenter: { title: 'Org B Record' },
          }),
        ],
        createConfig(),
      )

      expect(merged).toHaveLength(2)
      expect(merged.map((result) => result.organizationId).sort()).toEqual(['org-a', 'org-b'])
    })

    it('still merges the same entity/record within a single organization', () => {
      const merged = mergeAndRankResults(
        [
          createResult({ source: 'tokens', recordId: 'record-1', organizationId: 'org-a' }),
          createResult({ source: 'fulltext', recordId: 'record-1', organizationId: 'org-a' }),
        ],
        createConfig(),
      )

      expect(merged).toHaveLength(1)
      expect(merged[0]?.organizationId).toBe('org-a')
      expect(merged[0]?.metadata?._sources).toEqual(['tokens', 'fulltext'])
    })
  })

  describe('deduplicateResults', () => {
    it('keeps the highest-scored duplicate and sorts all remaining results by score', () => {
      const deduplicated = deduplicateResults([
        createResult({
          source: 'tokens',
          recordId: 'record-1',
          score: 0.4,
        }),
        createResult({
          source: 'fulltext',
          recordId: 'record-1',
          score: 0.9,
          presenter: { title: 'Preferred Result' },
        }),
        createResult({
          source: 'vector',
          recordId: 'record-2',
          score: 0.7,
        }),
      ])

      expect(deduplicated).toHaveLength(2)
      expect(deduplicated.map((result) => [result.recordId, result.score])).toEqual([
        ['record-1', 0.9],
        ['record-2', 0.7],
      ])
      expect(deduplicated[0]?.presenter?.title).toBe('Preferred Result')
    })

    it('keeps the same entity/record from different organizations as distinct entries', () => {
      const deduplicated = deduplicateResults([
        createResult({ recordId: 'record-1', organizationId: 'org-a', score: 0.4 }),
        createResult({ recordId: 'record-1', organizationId: 'org-b', score: 0.9 }),
      ])

      expect(deduplicated).toHaveLength(2)
      expect(deduplicated.map((result) => [result.organizationId, result.score])).toEqual([
        ['org-b', 0.9],
        ['org-a', 0.4],
      ])
    })
  })

  describe('normalizeScores', () => {
    it('returns an empty array for empty input', () => {
      expect(normalizeScores([])).toEqual([])
    })

    it('normalizes scores to the 0-1 range', () => {
      const normalized = normalizeScores([
        createResult({ recordId: 'record-1', score: 10 }),
        createResult({ recordId: 'record-2', score: 15 }),
        createResult({ recordId: 'record-3', score: 20 }),
      ])

      expect(normalized.map((result) => [result.recordId, result.score])).toEqual([
        ['record-1', 0],
        ['record-2', 0.5],
        ['record-3', 1],
      ])
    })

    it('normalizes equal scores to 1.0', () => {
      const normalized = normalizeScores([
        createResult({ recordId: 'record-1', score: 7 }),
        createResult({ recordId: 'record-2', score: 7 }),
      ])

      expect(normalized.map((result) => result.score)).toEqual([1, 1])
    })
  })
})

describe('mergeAndRankResults partialMatch (#11484)', () => {
  const base = { entityId: 'customers:customer_person_profile' as never, score: 1 }

  it('keeps the flag only when every strategy that found the record matched partially', () => {
    const merged = mergeAndRankResults(
      [
        { ...base, recordId: 'partial-only', source: 'tokens', partialMatch: true },
        { ...base, recordId: 'confirmed', source: 'tokens', partialMatch: true },
        { ...base, recordId: 'confirmed', source: 'fulltext' },
        { ...base, recordId: 'full', source: 'fulltext' },
      ],
      DEFAULT_CONFIG,
    )
    const byId = new Map(merged.map((result) => [result.recordId, result]))

    expect(byId.get('partial-only')?.partialMatch).toBe(true)
    expect(byId.get('confirmed')?.partialMatch).toBeUndefined()
    expect(byId.get('full')?.partialMatch).toBeUndefined()
  })
})
