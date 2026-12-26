import { redactCrudCacheStatsKeys, type CrudCacheStats } from '../cache-stats'

describe('redactCrudCacheStatsKeys (#13963)', () => {
  const stats: CrudCacheStats = {
    generatedAt: '2026-12-24T00:00:00.000Z',
    totalKeys: 3,
    segments: [
      {
        segment: 'people',
        resource: 'customers.person',
        method: 'GET',
        path: '/api/customers/people',
        keyCount: 2,
        keys: [
          'crud|customers.person|GET|/api/customers/people|tenant:t|selectedOrg:a|scope:a|user:u|query:search=kowalska',
          'crud|customers.person|GET|/api/customers/people|tenant:t|selectedOrg:b|scope:b|user:v|query:page=1',
        ],
      },
      {
        segment: 'widget-data',
        resource: 'dashboards.widgets',
        method: 'POST',
        path: '/api/dashboards/widgets/data',
        keyCount: 1,
        keys: ['widget-data:a:u:kowalska'],
      },
    ],
  }

  it('empties every segment key list and keeps counts and metadata', () => {
    const redacted = redactCrudCacheStatsKeys(stats)
    expect(JSON.stringify(redacted)).not.toContain('kowalska')
    expect(redacted.totalKeys).toBe(3)
    expect(redacted.generatedAt).toBe(stats.generatedAt)
    expect(redacted.segments).toEqual([
      { segment: 'people', resource: 'customers.person', method: 'GET', path: '/api/customers/people', keyCount: 2, keys: [] },
      { segment: 'widget-data', resource: 'dashboards.widgets', method: 'POST', path: '/api/dashboards/widgets/data', keyCount: 1, keys: [] },
    ])
  })

  it('does not mutate the input snapshot', () => {
    redactCrudCacheStatsKeys(stats)
    expect(stats.segments[0].keys).toHaveLength(2)
    expect(stats.segments[1].keys).toHaveLength(1)
  })
})
