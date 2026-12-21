import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['search'] }

type GlobalSearchSettings = {
  enabledStrategies?: string[]
  source?: 'tenant' | 'instance' | 'env'
  updatedAt?: string | null
}
type ConflictBody = {
  code?: string
  currentUpdatedAt?: string
  expectedUpdatedAt?: string
}

const ROUTE = '/api/search/settings/global-search'
const LOCK_HEADER = 'x-om-ext-optimistic-lock-expected-updated-at'
const DEFAULT_STRATEGIES = ['fulltext', 'vector', 'tokens']
const NOT_YET_SAVED_VERSION = new Date(0).toISOString()

async function readSettings(request: APIRequestContext, token: string): Promise<GlobalSearchSettings> {
  const response = await apiRequest(request, 'GET', ROUTE, { token })
  expect(response.ok(), 'GET global-search settings should succeed').toBeTruthy()
  return (await readJsonSafe<GlobalSearchSettings>(response)) ?? {}
}

function saveSettings(request: APIRequestContext, token: string, strategies: string[], expectedUpdatedAt?: string) {
  return apiRequest(request, 'POST', ROUTE, {
    token,
    data: { enabledStrategies: strategies },
    headers: expectedUpdatedAt ? { [LOCK_HEADER]: expectedUpdatedAt } : undefined,
  })
}

function sorted(values: string[] | undefined): string[] {
  return [...(values ?? [])].sort()
}

/**
 * TC-SEARCH-021: a Global Search strategy save based on stale data is rejected (#11622).
 *
 * Two admins open Settings → Search with the same stored version. The first save
 * wins; the second, sent with the now-stale version, gets 409
 * `optimistic_lock_conflict` and does not overwrite the first admin's change. A save
 * without the version header keeps last-write-wins. Self-contained: the tenant's
 * original strategies are restored in `finally`. A save sent with the not-yet-saved
 * version (what the page sends before the tenant row exists) also gets 409 once the
 * row exists.
 */
test.describe('TC-SEARCH-021: Global Search strategy settings reject stale saves', () => {
  test('second save with a stale version answers 409 and keeps the first save', async ({ request }) => {
    let token: string | null = null
    let original: string[] | null = null

    try {
      token = await getAuthToken(request, 'admin')
      const initial = await readSettings(request, token)
      original = initial.enabledStrategies && initial.enabledStrategies.length > 0
        ? initial.enabledStrategies
        : DEFAULT_STRATEGIES

      const seed = await saveSettings(request, token, ['fulltext', 'tokens'])
      expect(seed.status(), 'unversioned save keeps last-write-wins').toBe(200)

      const shared = await readSettings(request, token)
      expect(shared.source).toBe('tenant')
      expect(typeof shared.updatedAt, 'GET exposes the stored version').toBe('string')
      const sharedVersion = shared.updatedAt as string

      const staleFirstSave = await saveSettings(request, token, ['vector'], NOT_YET_SAVED_VERSION)
      expect(staleFirstSave.status(), 'a page loaded before the tenant row existed gets 409 once it exists').toBe(409)
      const unchanged = await readSettings(request, token)
      expect(sorted(unchanged.enabledStrategies)).toEqual(['fulltext', 'tokens'])
      expect(unchanged.updatedAt).toBe(sharedVersion)

      const adminB = await saveSettings(request, token, ['tokens'], sharedVersion)
      expect(adminB.status(), 'first save with the current version succeeds').toBe(200)
      const adminBBody = (await readJsonSafe<GlobalSearchSettings>(adminB)) ?? {}
      expect(typeof adminBBody.updatedAt).toBe('string')
      expect(adminBBody.updatedAt).not.toBe(sharedVersion)

      const adminA = await saveSettings(request, token, ['fulltext', 'tokens', 'vector'], sharedVersion)
      expect(adminA.status(), 'save with a stale version is rejected').toBe(409)
      const conflict = (await readJsonSafe<ConflictBody>(adminA)) ?? {}
      expect(conflict.code).toBe('optimistic_lock_conflict')
      expect(conflict.expectedUpdatedAt).toBe(sharedVersion)

      const after = await readSettings(request, token)
      expect(sorted(after.enabledStrategies), 'the first save is not overwritten').toEqual(['tokens'])
      expect(after.updatedAt).toBe(adminBBody.updatedAt)

      const retry = await saveSettings(request, token, ['tokens', 'vector'], after.updatedAt as string)
      expect(retry.status(), 'saving again with the refreshed version succeeds').toBe(200)
    } finally {
      if (token && original) {
        await saveSettings(request, token, original).catch(() => undefined)
      }
    }
  })
})
