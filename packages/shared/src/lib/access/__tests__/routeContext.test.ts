import { bindRouteFeatureContext, getRouteFeatureContext } from '../routeContext'

describe('route feature context', () => {
  it('returns null for an unbound request', () => {
    expect(getRouteFeatureContext({})).toBeNull()
    expect(getRouteFeatureContext(null)).toBeNull()
    expect(getRouteFeatureContext('request')).toBeNull()
  })

  it('reads back the bound context for the same request only', () => {
    const request = {}
    bindRouteFeatureContext(request, { requireFeatures: ['example.view'], effectiveOrganizationId: 'org-1' })

    expect(getRouteFeatureContext(request)).toEqual({ requireFeatures: ['example.view'], effectiveOrganizationId: 'org-1' })
    expect(getRouteFeatureContext({})).toBeNull()
  })

  it('replaces an earlier binding and keeps the adjusted flag only when set', () => {
    const request = {}
    bindRouteFeatureContext(request, { requireFeatures: [], effectiveOrganizationId: null })
    bindRouteFeatureContext(request, { requireFeatures: ['example.view'], effectiveOrganizationId: 'org-2', organizationAdjusted: true })

    expect(getRouteFeatureContext(request)).toEqual({
      requireFeatures: ['example.view'],
      effectiveOrganizationId: 'org-2',
      organizationAdjusted: true,
    })
  })

  it('copies the feature list so later caller mutations do not leak in', () => {
    const request = {}
    const features = ['example.view']
    bindRouteFeatureContext(request, { requireFeatures: features, effectiveOrganizationId: null })
    features.push('example.manage')

    expect(getRouteFeatureContext(request)?.requireFeatures).toEqual(['example.view'])
  })
})
