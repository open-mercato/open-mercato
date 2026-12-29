import {
  buildTracesIncludeReviewedQuery,
  buildTracesTopLevelOnlyQuery,
  readTracesUrlFilters,
} from '../components/tracesUrlFilters'

describe('readTracesUrlFilters', () => {
  it('reads the facet, agent, source, includeReviewed, and topLevelOnly deep-link params', () => {
    const params = new URLSearchParams({
      agent: 'support.policy_research',
      facet: 'needs-review',
      source: 'eval',
      includeReviewed: 'true',
      topLevelOnly: 'true',
    })
    expect(readTracesUrlFilters(params)).toEqual({
      facet: 'needs-review',
      agent: 'support.policy_research',
      source: 'eval',
      includeReviewed: true,
      topLevelOnly: true,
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

  it('ignores unknown facets/sources, blank or oversized agents, invalid booleans, and missing params', () => {
    expect(
      readTracesUrlFilters(
        new URLSearchParams({
          facet: 'everything',
          agent: '  ',
          source: 'replay',
          includeReviewed: 'maybe',
          topLevelOnly: 'nope',
        }),
      ),
    ).toEqual({
      facet: null,
      agent: null,
      source: null,
      includeReviewed: null,
      topLevelOnly: null,
    })
    expect(readTracesUrlFilters(new URLSearchParams({ agent: 'x'.repeat(201) }))).toEqual({
      facet: null,
      agent: null,
      source: null,
      includeReviewed: null,
      topLevelOnly: null,
    })
    expect(readTracesUrlFilters(null)).toEqual({
      facet: null,
      agent: null,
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
  it('sets topLevelOnly=true and keeps existing params', () => {
    const params = new URLSearchParams({ agent: 'support.policy_check', facet: 'errors' })
    const query = new URLSearchParams(buildTracesTopLevelOnlyQuery(params, true))
    expect(query.get('topLevelOnly')).toBe('true')
    expect(query.get('agent')).toBe('support.policy_check')
    expect(query.get('facet')).toBe('errors')
    expect(readTracesUrlFilters(query).topLevelOnly).toBe(true)
  })

  it('removes topLevelOnly when turned off', () => {
    const params = new URLSearchParams({ facet: 'all', topLevelOnly: 'true' })
    expect(buildTracesTopLevelOnlyQuery(params, false)).toBe('facet=all')
  })

  it('handles missing params', () => {
    expect(buildTracesTopLevelOnlyQuery(null, true)).toBe('topLevelOnly=true')
    expect(buildTracesTopLevelOnlyQuery(undefined, false)).toBe('')
  })
})
