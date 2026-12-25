import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { readRetentionDays } from '@open-mercato/shared/lib/retention/windows'

/**
 * TC-DBUSAGE-001: Installation-wide Database Usage API authorization, overview, detail & refresh
 */
test.describe('TC-DBUSAGE-001: Database Usage API contracts and authorization', () => {
  test.describe.configure({ timeout: 90_000 })

  test('enforces installation superadmin authorization and Cache-Control: private, no-store', async ({ request }) => {
    const anonOverview = await request.get('/api/database_usage/overview')
    expect(anonOverview.status()).toBe(401)
    expect(anonOverview.headers()['cache-control']).toContain('no-store')

    const adminToken = await getAuthToken(request, 'admin')
    const adminOverview = await apiRequest(request, 'GET', '/api/database_usage/overview', {
      token: adminToken,
    })
    expect(adminOverview.status()).toBe(403)
    expect(adminOverview.headers()['cache-control']).toContain('no-store')

    const adminRefresh = await apiRequest(request, 'POST', '/api/database_usage/refresh', {
      token: adminToken,
      data: {},
    })
    expect(adminRefresh.status()).toBe(403)
    expect(adminRefresh.headers()['cache-control']).toContain('no-store')
  })

  test('returns ranked overview, validated entity details with retention policies, and rejects invalid IDs', async ({
    request,
  }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')

    const overviewRes = await apiRequest(
      request,
      'GET',
      '/api/database_usage/overview?metric=size&page=1&pageSize=100',
      { token: superadminToken },
    )
    expect(overviewRes.status()).toBe(200)
    expect(overviewRes.headers()['cache-control']).toBe('private, no-store')

    const overview = (await overviewRes.json()) as {
      databaseBytes: string
      trackedBytes: string
      items: Array<{ id: string; entityName: string; moduleId: string }>
      treemap: { tiles: Array<{ id: string }> }
    }
    expect(BigInt(overview.databaseBytes)).toBeGreaterThan(0n)
    expect(BigInt(overview.trackedBytes)).toBeGreaterThan(0n)
    expect(overview.items.length).toBeGreaterThan(0)
    expect(overview.treemap.tiles.length).toBeLessThanOrEqual(60)

    // Invalid / SQL-injection-like IDs must return 404
    const badIdRes = await apiRequest(
      request,
      'GET',
      '/api/database_usage/entities/public.users;SELECT',
      { token: superadminToken },
    )
    expect(badIdRes.status()).toBe(404)
    expect(badIdRes.headers()['cache-control']).toBe('private, no-store')

    // Valid entity detail for audit_logs.AccessLog should surface active write-triggered retention policy
    const accessLog = overview.items.find((item) => item.entityName === 'audit_logs.AccessLog')
    if (accessLog) {
      const detailRes = await apiRequest(
        request,
        'GET',
        `/api/database_usage/entities/${encodeURIComponent(accessLog.id)}`,
        { token: superadminToken },
      )
      expect(detailRes.status()).toBe(200)
      expect(detailRes.headers()['cache-control']).toBe('private, no-store')
      const detail = (await detailRes.json()) as {
        entity: { id: string }
        retention: { status: string; triggerKind: string }
      }
      expect(detail.entity.id).toBe(accessLog.id)
      expect(detail.retention.status).toBe('active')
      expect(detail.retention.triggerKind).toBe('write_triggered')
    }

    // ActionLog surfaces scheduled-worker operational retention (distinct from AccessLog's write_triggered)
    const actionLog = overview.items.find((item) => item.entityName === 'audit_logs.ActionLog')
    if (actionLog) {
      const actionRes = await apiRequest(
        request,
        'GET',
        `/api/database_usage/entities/${encodeURIComponent(actionLog.id)}`,
        { token: superadminToken },
      )
      expect(actionRes.status()).toBe(200)
      const actionDetail = (await actionRes.json()) as {
        retention: { status: string; triggerKind: string }
      }
      const expectedActionLogDays = readRetentionDays('OM_AUDIT_LOGS_ACTION_LOGS_RETENTION_DAYS', 365)
      if (expectedActionLogDays === null) {
        expect(actionDetail.retention.status).toBe('disabled')
        expect(actionDetail.retention.triggerKind).toBe('none')
      } else {
        expect(actionDetail.retention.status).toBe('active')
        expect(actionDetail.retention.triggerKind).toBe('scheduled_worker')
      }
    }

    // auth.Session stays unsupported (manual-only)
    const authSession = overview.items.find((item) => item.entityName === 'auth.Session')
    if (authSession) {
      const sessionRes = await apiRequest(
        request,
        'GET',
        `/api/database_usage/entities/${encodeURIComponent(authSession.id)}`,
        { token: superadminToken },
      )
      expect(sessionRes.status()).toBe(200)
      const sessionDetail = (await sessionRes.json()) as {
        retention: { status: string }
      }
      expect(sessionDetail.retention.status).toBe('unsupported')
    }

    // Reject non-empty POST /refresh body
    const invalidRefresh = await apiRequest(request, 'POST', '/api/database_usage/refresh', {
      token: superadminToken,
      data: { unexpected: true },
    })
    expect(invalidRefresh.status()).toBe(400)
    expect(invalidRefresh.headers()['cache-control']).toBe('private, no-store')

    // Refresh succeeds or returns 429 cooldown with Retry-After
    const refreshRes = await apiRequest(request, 'POST', '/api/database_usage/refresh', {
      token: superadminToken,
      data: {},
    })
    expect([200, 429]).toContain(refreshRes.status())
    expect(refreshRes.headers()['cache-control']).toBe('private, no-store')
    if (refreshRes.status() === 200) {
      const secondRefresh = await apiRequest(request, 'POST', '/api/database_usage/refresh', {
        token: superadminToken,
        data: {},
      })
      expect(secondRefresh.status()).toBe(429)
      expect(Number(secondRefresh.headers()['retry-after'])).toBeGreaterThan(0)
    }
  })
})
