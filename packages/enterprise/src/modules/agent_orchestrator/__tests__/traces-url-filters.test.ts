import { readTracesUrlFilters } from '../components/tracesUrlFilters'

describe('readTracesUrlFilters', () => {
  it('reads the facet, agent, and source deep-link params', () => {
    const params = new URLSearchParams({
      agent: 'support.policy_research',
      facet: 'needs-review',
      source: 'eval',
    })
    expect(readTracesUrlFilters(params)).toEqual({
      facet: 'needs-review',
      agent: 'support.policy_research',
      source: 'eval',
    })
  })

  it('accepts all, runtime, and eval source values', () => {
    expect(readTracesUrlFilters(new URLSearchParams({ source: 'all' })).source).toBe('all')
    expect(readTracesUrlFilters(new URLSearchParams({ source: 'runtime' })).source).toBe('runtime')
    expect(readTracesUrlFilters(new URLSearchParams({ source: 'eval' })).source).toBe('eval')
  })

  it('ignores unknown facets/sources, blank or oversized agents, and missing params', () => {
    expect(readTracesUrlFilters(new URLSearchParams({ facet: 'everything', agent: '  ', source: 'replay' }))).toEqual({
      facet: null,
      agent: null,
      source: null,
    })
    expect(readTracesUrlFilters(new URLSearchParams({ agent: 'x'.repeat(201) }))).toEqual({
      facet: null,
      agent: null,
      source: null,
    })
    expect(readTracesUrlFilters(null)).toEqual({ facet: null, agent: null, source: null })
  })
})
