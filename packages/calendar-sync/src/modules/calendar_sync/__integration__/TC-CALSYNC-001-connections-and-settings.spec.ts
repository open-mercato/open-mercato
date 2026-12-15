import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

export const integrationMeta = {
  dependsOnModules: ['calendar_sync', 'communication_channels'],
}

type SettingsResponse = {
  autoCreateEnabled: boolean
  autoCreateExcludedDomains: string[]
  autoCreateMaxAttendees: number
  updatedAt: string | null
}

test.describe('TC-CALSYNC-001 connections, setups, and org settings APIs', () => {
  test('enforces auth, domain validation, optimistic locking, and 404 guards across hub APIs', async ({
    request,
  }) => {
    // 401 when unauthenticated
    const unauthSettings = await request.get('/api/calendar_sync/settings')
    expect(unauthSettings.status()).toBe(401)

    const unauthConnections = await request.get('/api/calendar_sync/connections')
    expect(unauthConnections.status()).toBe(401)

    const token = await getAuthToken(request, 'admin')

    // Load original settings for restore in finally
    const initialRes = await apiRequest(request, 'GET', '/api/calendar_sync/settings', { token })
    expect(initialRes.status()).toBe(200)
    const initial = (await readJsonSafe<SettingsResponse>(initialRes))!
    expect(typeof initial.autoCreateEnabled).toBe('boolean')
    expect(Array.isArray(initial.autoCreateExcludedDomains)).toBe(true)

    try {
      // Invalid domain rejected with 400
      const invalidDomainRes = await apiRequest(request, 'PUT', '/api/calendar_sync/settings', {
        token,
        headers: initial.updatedAt ? { [OPTIMISTIC_LOCK_HEADER_NAME]: initial.updatedAt } : undefined,
        data: {
          autoCreateEnabled: true,
          autoCreateExcludedDomains: ['not a valid domain!!'],
          autoCreateMaxAttendees: 15,
        },
      })
      expect(invalidDomainRes.status()).toBe(400)

      // Valid round-trip update
      const updatedRes = await apiRequest(request, 'PUT', '/api/calendar_sync/settings', {
        token,
        headers: initial.updatedAt ? { [OPTIMISTIC_LOCK_HEADER_NAME]: initial.updatedAt } : undefined,
        data: {
          autoCreateEnabled: true,
          autoCreateExcludedDomains: ['internal.example.test'],
          autoCreateMaxAttendees: 20,
        },
      })
      expect(updatedRes.status()).toBe(200)

      const afterRes = await apiRequest(request, 'GET', '/api/calendar_sync/settings', { token })
      expect(afterRes.status()).toBe(200)
      const after = (await readJsonSafe<SettingsResponse>(afterRes))!
      expect(after.autoCreateEnabled).toBe(true)
      expect(after.autoCreateExcludedDomains).toContain('internal.example.test')
      expect(after.autoCreateMaxAttendees).toBe(20)
      expect(after.updatedAt).toBeTruthy()

      // Stale optimistic-lock header returns 409
      const staleRes = await apiRequest(request, 'PUT', '/api/calendar_sync/settings', {
        token,
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: '2000-01-01T00:00:00.000Z' },
        data: {
          autoCreateEnabled: false,
          autoCreateExcludedDomains: [],
          autoCreateMaxAttendees: 15,
        },
      })
      expect(staleRes.status()).toBe(409)

      // Connections & setups list endpoints return structured arrays
      const connListRes = await apiRequest(request, 'GET', '/api/calendar_sync/connections', { token })
      expect(connListRes.status()).toBe(200)
      const connList = await readJsonSafe<{ items?: unknown[] }>(connListRes)
      expect(Array.isArray(connList?.items)).toBe(true)

      const setupsListRes = await apiRequest(request, 'GET', '/api/calendar_sync/setups', { token })
      expect(setupsListRes.status()).toBe(200)
      const setupsList = await readJsonSafe<{ setups?: unknown[]; organizationRequiredConnections?: unknown[] }>(setupsListRes)
      expect(Array.isArray(setupsList?.setups)).toBe(true)
      expect(Array.isArray(setupsList?.organizationRequiredConnections)).toBe(true)

      // Foreign/non-existent IDs return 404
      const missingId = randomUUID()
      const missingConnUpdate = await apiRequest(request, 'PUT', '/api/calendar_sync/connections', {
        token,
        data: { id: missingId, shareEventDetails: false },
      })
      expect(missingConnUpdate.status()).toBe(404)

      const missingRun = await apiRequest(request, 'POST', '/api/calendar_sync/connections/run', {
        token,
        data: { id: missingId, mode: 'incremental' },
      })
      expect(missingRun.status()).toBe(404)

      const missingRetry = await apiRequest(request, 'POST', '/api/calendar_sync/setups/retry', {
        token,
        data: { channelId: missingId },
      })
      expect(missingRetry.status()).toBe(404)
    } finally {
      // Restore initial org settings
      const latestRes = await apiRequest(request, 'GET', '/api/calendar_sync/settings', { token })
      const latest = await readJsonSafe<SettingsResponse>(latestRes)
      await apiRequest(request, 'PUT', '/api/calendar_sync/settings', {
        token,
        headers: latest?.updatedAt ? { [OPTIMISTIC_LOCK_HEADER_NAME]: latest.updatedAt } : undefined,
        data: {
          autoCreateEnabled: initial.autoCreateEnabled,
          autoCreateExcludedDomains: initial.autoCreateExcludedDomains,
          autoCreateMaxAttendees: initial.autoCreateMaxAttendees,
        },
      })
    }
  })
})
