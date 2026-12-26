import { randomUUID } from 'node:crypto'
import { expect, request as playwrightRequest, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-AI-HEALTH-AND-LEGACY-REMOVAL-001:
 * Verifies that removed legacy chat/routing endpoints return 404, that
 * GET /api/ai_assistant/health returns the narrowed contract (status, healthy,
 * mcpUrl, mcpHealth, search) with no legacy keys, and that Settings → Connections
 * renders MCP Server and Meilisearch cards cleanly in both connected and
 * disconnected MCP states.
 */
test.describe('TC-AI-HEALTH-AND-LEGACY-REMOVAL-001: removed legacy routes, live health API, and Settings Connections UI', () => {
  test('removed legacy chat and route endpoints return 404', async ({ request }) => {
    const token = await getAuthToken(request, 'superadmin')

    const chatRes = await apiRequest(request, 'POST', '/api/ai_assistant/chat', {
      token,
      data: { message: 'hello' },
    })
    expect(chatRes.status()).toBe(404)

    const routeRes = await apiRequest(request, 'POST', '/api/ai_assistant/route', {
      token,
      data: { prompt: 'hello' },
    })
    expect(routeRes.status()).toBe(404)
  })

  test('live GET /api/ai_assistant/health returns exact contract keys and matches live MCP reachability', async ({
    request,
  }) => {
    const token = await getAuthToken(request, 'superadmin')

    const res = await apiRequest(request, 'GET', '/api/ai_assistant/health', { token })
    expect(res.status()).toBe(200)
    const body = (await res.json()) as {
      status: string
      healthy: boolean
      mcpUrl: string
      mcpHealth: { healthy: boolean; status?: string; tools?: number }
      search: { available: boolean; driver: string | null; url: string | null }
    }

    expect(Object.keys(body).sort()).toEqual(['healthy', 'mcpHealth', 'mcpUrl', 'search', 'status'])
    expect(body.status).toBe('ok')
    expect(body.healthy).toBe(true)
    expect(typeof body.mcpUrl).toBe('string')
    expect(typeof body.mcpHealth?.healthy).toBe('boolean')
    expect(typeof body.search?.available).toBe('boolean')

    // Probe the reported MCP server directly when reachable on loopback
    // (skip non-loopback Compose-internal hostnames such as http://mcp:3001)
    let mcpHostname: string | null = null
    try {
      mcpHostname = new URL(body.mcpUrl).hostname
    } catch {
      mcpHostname = null
    }
    if (
      mcpHostname === 'localhost' ||
      mcpHostname === '127.0.0.1' ||
      mcpHostname === '[::1]' ||
      mcpHostname === '::1'
    ) {
      let mcpDirectHealthy = false
      try {
        const probe = await request.get(`${body.mcpUrl.replace(/\/+$/, '')}/health`, { timeout: 3_000 })
        if (probe.ok()) {
          const probeJson = (await probe.json()) as { status?: string }
          mcpDirectHealthy = probeJson.status === 'ok'
        }
      } catch {
        mcpDirectHealthy = false
      }
      expect(body.mcpHealth.healthy).toBe(mcpDirectHealthy)
    }
  })

  test('GET /api/ai_assistant/health enforces 401 when unauthenticated and 403 without ai_assistant.view', async ({
    request,
    baseURL,
  }) => {
    const adminToken = await getAuthToken(request, 'superadmin')
    const { tenantId, organizationId } = getTokenScope(adminToken)
    const stamp = randomUUID()
    const email = `ai-health-no-view-${stamp}@example.com`
    const password = `Secret-${stamp}!`
    let roleId: string | null = null
    let userId: string | null = null
    const isolated = await playwrightRequest.newContext({ baseURL })

    try {
      const unauthRes = await isolated.get('/api/ai_assistant/health')
      expect(unauthRes.status(), 'unauthenticated GET /api/ai_assistant/health must return 401').toBe(401)

      roleId = await createRoleFixture(request, adminToken, {
        name: `AI Health No View ${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, adminToken, {
        roleId,
        features: [],
        organizations: organizationId ? [organizationId] : null,
      })
      userId = await createUserFixture(request, adminToken, {
        email,
        password,
        organizationId,
        roles: [roleId],
      })

      const minimalToken = await getAuthToken(isolated, email, password)
      const forbiddenRes = await apiRequest(isolated, 'GET', '/api/ai_assistant/health', {
        token: minimalToken,
      })
      expect(forbiddenRes.status(), 'user without ai_assistant.view must receive 403').toBe(403)
    } finally {
      await isolated.dispose()
      await deleteUserIfExists(request, adminToken, userId)
      await deleteRoleIfExists(request, adminToken, roleId)
    }
  })

  test('Settings → Connections renders only MCP Server and Meilisearch cards for connected and disconnected MCP', async ({
    page,
  }) => {
    await login(page, 'superadmin')

    // Connected MCP state
    await page.route('**/api/ai_assistant/health', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'ok',
          healthy: true,
          mcpUrl: 'http://localhost:3001',
          mcpHealth: { healthy: true, status: 'ok', tools: 18 },
          search: { available: true, driver: 'meilisearch', url: 'http://localhost:7700' },
        }),
      })
    })

    await page.goto('/backend/config/ai-assistant/settings', { waitUntil: 'domcontentloaded' })
    const root = page.locator('[data-ai-assistant-settings]')
    await expect(root).toBeVisible({ timeout: 15_000 })

    await expect(root.getByText('MCP Server', { exact: true })).toBeVisible()
    await expect(root.getByText('Meilisearch', { exact: true })).toBeVisible()
    await expect(root.getByText(/18\s+tools/i)).toBeVisible()
    await expect(root.getByText('Visibility', { exact: true })).toHaveCount(0)

    // Disconnected MCP state keeps page healthy and renders Disconnected status
    await page.unroute('**/api/ai_assistant/health')
    await page.route('**/api/ai_assistant/health', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'ok',
          healthy: true,
          mcpUrl: 'http://localhost:3001',
          mcpHealth: { healthy: false },
          search: { available: false, driver: null, url: null },
        }),
      })
    })

    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(root).toBeVisible({ timeout: 15_000 })
    await expect(root.getByText('MCP Server', { exact: true })).toBeVisible()
    await expect(root.getByText('Disconnected', { exact: true })).toBeVisible()
    await expect(root.getByText('Not available', { exact: true })).toBeVisible()
  })
})
