import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const WEB_SEARCH_SETTINGS = '/api/agent_orchestrator/web-search/settings'
export const WEB_SEARCH_PREVIEW = '/api/agent_orchestrator/web-search/preview'

export type WebSearchSettings = {
  guardrails: { allowPrivateHosts: string[]; maxFetchBytes: number }
  policy: { adapters: Array<{ id: string; enabled: boolean }>; lastResort: string | null }
  installed: Array<{ id: string; configured: boolean; options: Record<string, unknown> }>
}

export async function readWebSearchSettings(request: APIRequestContext, token: string): Promise<WebSearchSettings> {
  const response = await apiRequest(request, 'GET', WEB_SEARCH_SETTINGS, { token })
  expect(response.status()).toBe(200)
  return (await readJsonSafe<WebSearchSettings>(response)) as WebSearchSettings
}

export async function configureWebSearchProviders(
  request: APIRequestContext,
  token: string,
  origin: string,
  legacy = false,
) {
  const settings = await readWebSearchSettings(request, token)
  expect(settings.installed.map((entry) => entry.id)).toEqual(expect.arrayContaining(['tavily', 'firecrawl']))
  const saved = await apiRequest(request, 'PUT', WEB_SEARCH_SETTINGS, {
    token,
    data: {
      adapters: settings.installed.map((entry, order) => ({ id: entry.id, enabled: false, order, weight: 1 })),
      lastResort: null,
      minResults: 1,
      guardrails: { maxFetchBytes: 128 * 1024 },
      adapterOptions: {
        tavily: { apiKey: `fixture-${randomUUID()}`, baseUrl: `${origin}/tavily`, includeContent: true },
        firecrawl: { apiKey: `fixture-${randomUUID()}`, baseUrl: `${origin}/${legacy ? 'legacy' : 'firecrawl'}` },
      },
    },
  })
  expect(saved.status(), 'Save isolated provider configuration through the product API').toBe(200)
}

export async function startWebSearchProviders() {
  let mode: 'large' | 'oversized' | 'empty' = 'large'
  const requests: string[] = []
  const content = 'x'.repeat(22 * 1024)
  const tavily = JSON.stringify({
    results: Array.from({ length: 10 }, (_, index) => ({
      url: `https://fixture-${index}.example.test/tavily`,
      title: `Tavily fixture ${index}`,
      content: `Tavily snippet ${index}`,
      raw_content: content,
      score: 0.9,
    })),
  })
  const firecrawlResults = Array.from({ length: 10 }, (_, index) => ({
    url: `https://fixture-${index}.example.test/firecrawl`,
    title: `Firecrawl fixture ${index}`,
    description: `Firecrawl snippet ${index}`,
    markdown: content,
  }))
  const firecrawl = JSON.stringify({ success: true, data: { web: firecrawlResults } })
  const legacy = JSON.stringify({ success: true, data: firecrawlResults })
  const oversized = JSON.stringify({ padding: 'x'.repeat(4 * 1024 * 1024 + 4096) })
  const server = createServer((request, response) => {
    const path = request.url ?? ''
    requests.push(path)
    response.setHeader('content-type', 'application/json')
    if (path === '/legacy/v2/search') {
      response.writeHead(404).end('{}')
      return
    }
    if (!['/tavily/search', '/firecrawl/v2/search', '/legacy/v1/search'].includes(path)) {
      response.writeHead(404).end('{}')
      return
    }
    request.resume()
    if (mode === 'oversized') {
      response.end(oversized)
    } else if (mode === 'empty') {
      response.end(path === '/tavily/search' ? '{"results":[]}' : '{"success":true,"data":[]}')
    } else {
      response.end(path === '/tavily/search' ? tavily : path === '/legacy/v1/search' ? legacy : firecrawl)
    }
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    origin,
    requests,
    payloadBytes: { tavily: Buffer.byteLength(tavily), firecrawl: Buffer.byteLength(firecrawl) },
    setMode(next: typeof mode) { mode = next },
    async close() {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    },
  }
}

export async function createWebSearchTenant(request: APIRequestContext, superadminToken: string) {
  const stamp = randomUUID()
  let tenantId: string | null = null
  let organizationId: string | null = null
  let roleId: string | null = null
  let userId: string | null = null
  const email = `qa-web-search-preview-${stamp}@test.invalid`
  const password = `Qa1!${stamp}`
  const cleanup = async () => {
    await deleteUserIfExists(request, superadminToken, userId)
    await deleteRoleIfExists(request, superadminToken, roleId)
    await deleteOrganizationIfExists(request, superadminToken, organizationId)
    if (tenantId) {
      await withClient((client) => client.query(
        'delete from module_configs where tenant_id = $1 and module_id = $2 and name = $3',
        [tenantId, 'agent_orchestrator', 'web_search'],
      ))
      const deleted = await apiRequest(request, 'DELETE', `/api/directory/tenants?id=${encodeURIComponent(tenantId)}`, {
        token: superadminToken,
      })
      expect(deleted.ok(), 'DELETE preview tenant fixture should succeed').toBeTruthy()
    }
  }
  try {
    const tenant = await apiRequest(request, 'POST', '/api/directory/tenants', {
      token: superadminToken,
      data: { name: `QA Web Search Preview ${stamp}` },
    })
    expect(tenant.status()).toBe(201)
    tenantId = expectId((await readJsonSafe<{ id?: string }>(tenant))?.id, 'Preview tenant ID')
    organizationId = await createOrganizationFixture(request, superadminToken, {
      name: `QA Web Search Preview ${stamp}`, tenantId,
    })
    roleId = await createRoleFixture(request, superadminToken, { name: `qa-ws-preview-${stamp}`, tenantId })
    await setRoleAclFeatures(request, superadminToken, {
      roleId,
      features: ['agent_orchestrator.agents.view', 'agent_orchestrator.agents.manage'],
      organizations: [organizationId],
    })
    userId = await createUserFixture(request, superadminToken, { email, password, organizationId, roles: [roleId] })
    const token = await getAuthToken(request, email, password)
    return { token, email, password, cleanup }
  } catch (error) {
    await cleanup()
    throw error
  }
}
