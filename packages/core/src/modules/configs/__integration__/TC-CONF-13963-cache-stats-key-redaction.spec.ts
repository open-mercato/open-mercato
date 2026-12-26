import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'

export const integrationMeta = { dependsOnModules: ['configs', 'customers'] }

/**
 * TC-CONF-13963: Cache statistics never expose raw cache keys
 * Source: issue #13963
 *
 * CRUD cache keys embed the cached request's query string (search terms typed by
 * users), the caller's user id and the organization scope. GET /api/configs/cache
 * (and the stats returned by the purge actions) must report per-segment counts
 * only, so a cache admin cannot read what people in other organizations searched for.
 */
type CacheSegment = { segment: string; keyCount: number; keys: string[] }
type CacheStats = { totalKeys?: number; segments?: CacheSegment[] }

function assertNoRawKeys(raw: string, stats: CacheStats, searchTerm: string): void {
  expect(raw, 'stats must not contain the search term').not.toContain(searchTerm)
  expect(raw, 'stats must not contain raw CRUD key query parts').not.toContain('query:')
  expect(raw, 'stats must not contain raw CRUD key user parts').not.toContain('user:')
  expect(Array.isArray(stats.segments)).toBe(true)
  for (const segment of stats.segments as CacheSegment[]) {
    expect(segment.keys, `segment ${segment.segment} must not list raw keys`).toEqual([])
  }
  const sum = (stats.segments as CacheSegment[]).reduce((acc, segment) => acc + segment.keyCount, 0)
  expect(stats.totalKeys, 'totalKeys must equal the sum of per-segment keyCount').toBe(sum)
}

test.describe('TC-CONF-13963: Cache statistics never expose raw cache keys', () => {
  test('a search term typed by an admin does not appear in cache statistics', async ({ request }) => {
    const searchTerm = `qa13963x${Date.now()}`
    const adminToken = await getAuthToken(request, 'admin')

    // Populate the CRUD list cache with a keyed search (read-only, creates no records).
    const search = await apiRequest(
      request,
      'GET',
      `/api/customers/people?search=${encodeURIComponent(searchTerm)}&page=1&pageSize=5`,
      { token: adminToken },
    )
    expect(search.status(), 'admin people search should succeed').toBe(200)

    const statsResponse = await apiRequest(request, 'GET', '/api/configs/cache', { token: adminToken })
    expect(statsResponse.status()).toBe(200)
    const raw = await statsResponse.text()
    assertNoRawKeys(raw, JSON.parse(raw) as CacheStats, searchTerm)

    const purgeResponse = await apiRequest(request, 'POST', '/api/configs/cache', {
      token: adminToken,
      data: { action: 'purgeSegment', segment: 'people' },
    })
    expect(purgeResponse.status()).toBe(200)
    const purgeRaw = await purgeResponse.text()
    const purgeBody = JSON.parse(purgeRaw) as { stats?: CacheStats }
    assertNoRawKeys(purgeRaw, purgeBody.stats ?? {}, searchTerm)
  })

  test('a user without configs.cache.view still cannot read cache statistics', async ({ request }) => {
    const token = await getAuthToken(request, 'employee')
    const response = await apiRequest(request, 'GET', '/api/configs/cache', { token })
    expect(response.ok()).toBe(false)
    expect([401, 403]).toContain(response.status())
  })
})
