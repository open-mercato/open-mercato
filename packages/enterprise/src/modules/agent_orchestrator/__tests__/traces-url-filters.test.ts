import {
  buildTracesIncludeReviewedQuery,
  buildTracesTopLevelOnlyQuery,
  isTracesTopLevelOnlyBypassed,
  readTracesUrlFilters,
  resolveTracesTopLevelOnly,
} from '../components/tracesUrlFilters'

const SAMPLE_PARENT_ID = '11111111-1111-4111-8111-111111111110'

describe('readTracesUrlFilters', () => {
  it('reads the facet, agent, parentRunId, source, includeReviewed, and topLevelOnly deep-link params', () => {
    const params = new URLSearchParams({
      agent: 'support.policy_research',
      parentRunId: SAMPLE_PARENT_ID,
      facet: 'needs-review',
      source: 'eval',
      includeReviewed: 'true',
      topLevelOnly: 'false',
    })
    expect(readTracesUrlFilters(params)).toEqual({
      facet: 'needs-review',
      agent: 'support.policy_research',
      parentRunId: SAMPLE_PARENT_ID,
      source: 'eval',
      includeReviewed: true,
      topLevelOnly: false,
    })
  })

  it('accepts all, runtime, and eval source values and boolean includeReviewed/topLevelOnly values', () => {
    expect(readTracesUrlFilters(new URLSearchParams({ source: 'all' })).source).toBe('all')
    expect(readTracesUrlFilters(new URLSearchParams({ source: 'runtime' })).source).toBe('runtime')
    expect(readTracesUrlFilters(new URLSearchParams({ source: 'eval' })).source).toBe('eval')
    expect(readTracesUrlFilters(new URLSearchParams({ includeReviewed: 'false' })).includeReviewed).toBe(false)
    expect(readTracesUrlFilters(new URLSearchParams({ includeReviewed: '1' })).includeReviewed).toBe(true)
    expect(readTracesUrlFilters(new URLSearchParams({ topLevelOnly: 'false' })).topLevelOnly).toBe(false)
    expect(readTracesUrlFilters(new URLSearchParams({ topLevelOnly: '1' })).topLevelOnly).toBe(true)
  })

  it('ignores unknown facets/sources, blank or oversized agents, non-UUID parentRunId, invalid booleans, and missing params', () => {
    expect(
      readTracesUrlFilters(
        new URLSearchParams({
          facet: 'everything',
          agent: '  ',
          parentRunId: 'not-a-uuid',
          source: 'replay',
          includeReviewed: 'maybe',
          topLevelOnly: 'nope',
        }),
      ),
    ).toEqual({
      facet: null,
      agent: null,
      parentRunId: null,
      source: null,
      includeReviewed: null,
      topLevelOnly: null,
    })
    expect(readTracesUrlFilters(new URLSearchParams({ agent: 'x'.repeat(201) }))).toEqual({
      facet: null,
      agent: null,
      parentRunId: null,
      source: null,
      includeReviewed: null,
      topLevelOnly: null,
    })
    expect(readTracesUrlFilters(null)).toEqual({
      facet: null,
      agent: null,
      parentRunId: null,
      source: null,
      includeReviewed: null,
      topLevelOnly: null,
    })
  })
})

describe('buildTracesIncludeReviewedQuery', () => {
  it('sets includeReviewed=true and keeps the other deep-link params', () => {
    const params = new URLSearchParams({ agent: 'support.policy_check', facet: 'needs-review' })
    const query = new URLSearchParams(buildTracesIncludeReviewedQuery(params, true))
    expect(query.get('includeReviewed')).toBe('true')
    expect(query.get('agent')).toBe('support.policy_check')
    expect(query.get('facet')).toBe('needs-review')
    expect(readTracesUrlFilters(query).includeReviewed).toBe(true)
  })

  it('removes includeReviewed when the toggle is turned off', () => {
    const params = new URLSearchParams({ facet: 'not-applicable', includeReviewed: 'true' })
    expect(buildTracesIncludeReviewedQuery(params, false)).toBe('facet=not-applicable')
  })

  it('handles missing params', () => {
    expect(buildTracesIncludeReviewedQuery(null, true)).toBe('includeReviewed=true')
    expect(buildTracesIncludeReviewedQuery(undefined, false)).toBe('')
  })
})

describe('buildTracesTopLevelOnlyQuery', () => {
  it('sets topLevelOnly=false when turned off and keeps existing params', () => {
    const params = new URLSearchParams({ agent: 'support.policy_check', facet: 'all' })
    const query = new URLSearchParams(buildTracesTopLevelOnlyQuery(params, false))
    expect(query.get('topLevelOnly')).toBe('false')
    expect(query.get('agent')).toBe('support.policy_check')
    expect(query.get('facet')).toBe('all')
    expect(readTracesUrlFilters(query).topLevelOnly).toBe(false)
  })

  it('removes topLevelOnly when re-enabled (default is true)', () => {
    const params = new URLSearchParams({ facet: 'all', topLevelOnly: 'false' })
    expect(buildTracesTopLevelOnlyQuery(params, true)).toBe('facet=all')
  })

  it('handles missing params', () => {
    expect(buildTracesTopLevelOnlyQuery(null, false)).toBe('topLevelOnly=false')
    expect(buildTracesTopLevelOnlyQuery(undefined, true)).toBe('')
  })
})

describe('topLevelOnly bypass guardrails', () => {
  it('keeps topLevelOnly active by default on non-error facets without narrowing filters', () => {
    for (const facet of ['all', 'needs-review', 'not-applicable'] as const) {
      const scope = { facet, agentFilter: null, parentRunId: null, idPrefix: null }
      expect(isTracesTopLevelOnlyBypassed(scope)).toBe(false)
      expect(resolveTracesTopLevelOnly({ preference: true, ...scope })).toBe(true)
      expect(resolveTracesTopLevelOnly({ preference: false, ...scope })).toBe(false)
    }
  })

  it('bypasses topLevelOnly on the errors facet or when filtering by agent, parentRunId, or idPrefix', () => {
    const cases = [
      { facet: 'errors' as const, agentFilter: null, parentRunId: null, idPrefix: null },
      { facet: 'all' as const, agentFilter: 'deals.activity_scan', parentRunId: null, idPrefix: null },
      { facet: 'all' as const, agentFilter: null, parentRunId: SAMPLE_PARENT_ID, idPrefix: null },
      { facet: 'all' as const, agentFilter: null, parentRunId: null, idPrefix: '1111' },
    ]
    for (const scope of cases) {
      expect(isTracesTopLevelOnlyBypassed(scope)).toBe(true)
      expect(resolveTracesTopLevelOnly({ preference: true, ...scope })).toBe(false)
    }
  })
})
