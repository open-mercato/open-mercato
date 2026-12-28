import { runFilterFacet, runListQuerySchema } from '../data/validators'

describe('runFilterFacet', () => {
  it('accepts only the facets GET /runs actually filters on', () => {
    expect(runFilterFacet.options).toEqual(['low-confidence', 'eval-fail', 'needs-review', 'not-applicable'])
  })

  it('rejects the retired no-op "overridden" facet instead of silently ignoring it', () => {
    expect(runListQuerySchema.safeParse({ filter: 'overridden' }).success).toBe(false)
    expect(runListQuerySchema.safeParse({ filter: 'eval-fail' }).success).toBe(true)
  })
})
