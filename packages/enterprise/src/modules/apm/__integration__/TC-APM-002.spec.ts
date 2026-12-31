import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'

/**
 * TC-APM-002: Enterprise APM API authorization, Cache-Control, validation, and probe contracts
 */
test.describe('TC-APM-002: Enterprise APM API contracts and authorization', () => {
  test.describe.configure({ timeout: 90_000 })

  test('enforces live installation superadmin access and Cache-Control: private, no-store', async ({
    request,
  }) => {
    const anonOverview = await request.get('/api/apm/overview')
    expect(anonOverview.status()).toBe(401)
    expect(anonOverview.headers()['cache-control']).toContain('no-store')

    const anonProbe = await request.get('/api/apm/probe')
    expect(anonProbe.status()).toBe(401)
    expect(anonProbe.headers()['cache-control']).toContain('no-store')

    const adminToken = await getAuthToken(request, 'admin')
    const adminOverview = await apiRequest(request, 'GET', '/api/apm/overview', {
      token: adminToken,
    })
    expect(adminOverview.status()).toBe(403)
    expect(adminOverview.headers()['cache-control']).toContain('no-store')

    const adminProbe = await apiRequest(request, 'GET', '/api/apm/probe', {
      token: adminToken,
    })
    expect(adminProbe.status()).toBe(403)
    expect(adminProbe.headers()['cache-control']).toContain('no-store')
  })

  test('returns validated overview and probe envelopes for superadmin and rejects invalid ranges', async ({
    request,
  }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')

    const invalidRange = await apiRequest(request, 'GET', '/api/apm/overview?range=999d', {
      token: superadminToken,
    })
    expect(invalidRange.status()).toBe(400)
    expect(invalidRange.headers()['cache-control']).toBe('private, no-store')

    const overviewRes = await apiRequest(request, 'GET', '/api/apm/overview?range=24h', {
      token: superadminToken,
    })
    expect([200, 503]).toContain(overviewRes.status())
    expect(overviewRes.headers()['cache-control']).toBe('private, no-store')
    if (overviewRes.status() === 200) {
      const body = (await overviewRes.json()) as {
        configured: boolean
        collectionEnabled: boolean
        health: { status: string; windowSlices: string[] }
      }
      expect(typeof body.configured).toBe('boolean')
      expect(typeof body.collectionEnabled).toBe('boolean')
      expect(body.health.windowSlices).toHaveLength(24)
    }

    const probeRes = await apiRequest(request, 'GET', '/api/apm/probe', {
      token: superadminToken,
    })
    expect(probeRes.status()).toBe(200)
    expect(probeRes.headers()['cache-control']).toBe('private, no-store')
    const probe = (await probeRes.json()) as {
      configured: boolean
      ok: boolean
      isolationState: string
    }
    expect(typeof probe.configured).toBe('boolean')
    expect(typeof probe.ok).toBe('boolean')
    expect(typeof probe.isolationState).toBe('string')
  })
})
