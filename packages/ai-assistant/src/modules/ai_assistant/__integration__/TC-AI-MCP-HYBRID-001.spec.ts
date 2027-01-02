import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken, retryApiKeyVerification, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'
import { apiRequestWithSelectedOrg, createOrganizationFixture, deleteOrganizationIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createScopedUser, DEAL_READ_TOOL, deleteScopedUser, uniqueStamp, type ScopedUserFixture } from './helpers/mcpFixtures'
import { deleteSessionKeysInDb, startMcpHttpServer, type McpHttpServerHandle } from './helpers/mcpHttpServer'

export const integrationMeta = { dependsOnModules: ['customers'] }

test('TC-AI-MCP-HYBRID-001: a provisioned key follows its owner, organization, rotation and role removal', async ({ request }) => {
  test.setTimeout(300_000)
  const admin = await getAuthToken(request, 'admin')
  const { tenantId } = getTokenContext(admin)
  const directory = await mkdtemp(join(tmpdir(), 'hybrid-mcp-'))
  const file = join(directory, 'mcp-api-key')
  const name = `it-hybrid-${uniqueStamp()}`
  let owner: ScopedUserFixture | null = null
  let otherOrg: string | null = null
  let companyId: string | null = null
  let server: McpHttpServerHandle | null = null

  async function provision(email: string, rotate = false) {
    await promisify(execFile)(process.execPath, [
      'scripts/mercato-cli.mjs', 'ai_assistant', 'mcp:ensure-api-key', '--email', email, '--file', file, '--name', name,
      ...(rotate ? ['--rotate'] : []),
    ], { cwd: resolveAppRoot(), env: { ...process.env, OM_DEV_HYBRID_MCP: '1' }, timeout: 60000 })
    return (await readFile(file, 'utf8')).trim()
  }

  try {
    owner = await createScopedUser(request, admin, {
      label: 'hybrid', features: ['ai_assistant.view', 'customers.deals.view', 'customers.companies.view'],
    })
    otherOrg = await createOrganizationFixture(request, admin, { name, tenantId })
    const created = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/companies', {
      token: admin, selectedOrgId: otherOrg, data: { displayName: name },
    })
    expect(created.status()).toBe(201)
    const company = await readJsonSafe<{ entityId?: string; id?: string }>(created)
    companyId = expectId(company?.entityId ?? company?.id, 'foreign company')
    const foreignId = companyId
    const path = `/api/customers/companies?id=${foreignId}`
    const visible = await apiRequestWithSelectedOrg(request, 'GET', path, { token: admin, selectedOrgId: otherOrg })
    expect(visible.status()).toBe(200)
    expect((await visible.text()).includes(foreignId)).toBe(true)
    const original = await provision(owner.email)
    const current = await provision(owner.email, true)
    expect(current !== original).toBe(true)
    const headers = { 'x-api-key': current }
    await withCredentialIsolatedRequest(async isolated => {
      const profile = await retryApiKeyVerification(() => isolated.get('/api/auth/profile', { headers }))
      expect(profile.status()).toBe(200)
      expect((await readJsonSafe<{ email: string }>(profile))?.email).toBe(owner?.email)
      const revoked = await retryApiKeyVerification(() => isolated.get('/api/auth/profile', { headers: { 'x-api-key': original } }))
      expect(revoked.status()).toBe(401)
      const foreign = await retryApiKeyVerification(() => isolated.get(path, { headers: { ...headers, Cookie: `om_selected_org=${otherOrg}` } }))
      expect(foreign.status()).toBe(422)
      expect((await readJsonSafe<{ code: string }>(foreign))?.code).toBe('organization_selection_invalid')
      expect((await foreign.text()).includes(foreignId)).toBe(false)
    })
    server = await startMcpHttpServer(current)
    const url = server.url
    await withCredentialIsolatedRequest(async isolated => {
      async function listTools() {
        const response = await retryApiKeyVerification(() => isolated.post(url, {
          headers: { ...headers, accept: 'application/json, text/event-stream' },
          data: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
        }))
        expect(response.status()).toBe(200)
        const body = await readJsonSafe<{ result?: { tools: { name: string }[] } }>(response)
        expect(Array.isArray(body?.result?.tools)).toBe(true)
        return body?.result?.tools.map(tool => tool.name)
      }

      const deals = '/api/customers/deals?pageSize=1'
      expect((await retryApiKeyVerification(() => isolated.get(deals, { headers }))).status()).toBe(200)
      expect(await listTools()).toContain(DEAL_READ_TOOL)
      const removed = await apiRequest(request, 'PUT', '/api/auth/users', {
        token: admin, data: { id: owner?.userId, roles: [] },
      })
      expect(removed.status()).toBe(200)
      expect((await retryApiKeyVerification(() => isolated.get(deals, { headers }))).status()).toBe(403)
      expect(await listTools()).not.toContain(DEAL_READ_TOOL)
    })
  } finally {
    await rm(directory, { recursive: true, force: true })
    await server?.stop()
    if (owner) await deleteSessionKeysInDb([owner.userId], tenantId)
    await deleteScopedUser(request, admin, owner)
    if (companyId && otherOrg) {
      await apiRequestWithSelectedOrg(request, 'DELETE', `/api/customers/companies?id=${companyId}`, {
        token: admin, selectedOrgId: otherOrg,
      })
    }
    await deleteOrganizationIfExists(request, admin, otherOrg)
  }
})
