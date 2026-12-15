import { readTracesUrlFilters } from '../components/tracesUrlFilters'

describe('readTracesUrlFilters', () => {
  it('reads the facet, agent, source, and includeReviewed deep-link params', () => {
    const params = new URLSearchParams({
      agent: 'support.policy_research',
      facet: 'needs-review',
      source: 'eval',
      includeReviewed: 'true',
    })
    expect(readTracesUrlFilters(params)).toEqual({
      facet: 'needs-review',
      agent: 'support.policy_research',
      source: 'eval',
      includeReviewed: true,
    })
  })

  it('accepts all, runtime, and eval source values and boolean includeReviewed values', () => {
    expect(readTracesUrlFilters(new URLSearchParams({ source: 'all' })).source).toBe('all')
    expect(readTracesUrlFilters(new URLSearchParams({ source: 'runtime' })).source).toBe('runtime')
    expect(readTracesUrlFilters(new URLSearchParams({ source: 'eval' })).source).toBe('eval')
    expect(readTracesUrlFilters(new URLSearchParams({ includeReviewed: 'false' })).includeReviewed).toBe(false)
    expect(readTracesUrlFilters(new URLSearchParams({ includeReviewed: '1' })).includeReviewed).toBe(true)
  })

  it('ignores unknown facets/sources, blank or oversized agents, invalid booleans, and missing params', () => {
    expect(
      readTracesUrlFilters(
        new URLSearchParams({ facet: 'everything', agent: '  ', source: 'replay', includeReviewed: 'maybe' }),
      ),
    ).toEqual({
      facet: null,
      agent: null,
      source: null,
      includeReviewed: null,
    })
    expect(readTracesUrlFilters(new URLSearchParams({ agent: 'x'.repeat(201) }))).toEqual({
      facet: null,
      agent: null,
      source: null,
      includeReviewed: null,
    })
    expect(readTracesUrlFilters(null)).toEqual({
      facet: null,
      agent: null,
      source: null,
      includeReviewed: null,
    })
  })
})
