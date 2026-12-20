import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'
import { apiRequestWithSelectedOrg, createOrganizationFixture, createRoleFixture, createUserFixture, deleteOrganizationIfExists, deleteRoleIfExists, deleteUserIfExists, setRoleAclFeatures } from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { randomUUID } from 'node:crypto'

export const integrationMeta = { dependsOnModules: ['customers'] }

test('TC-AI-MCP-HYBRID-001: a provisioned key follows its owner, organization, rotation and role removal', async ({ request }) => {
  test.setTimeout(300_000)
  const admin = await getAuthToken(request, 'admin')
  const { tenantId, organizationId } = getTokenContext(admin)
  const directory = await mkdtemp(join(tmpdir(), 'hybrid-mcp-'))
  const file = join(directory, 'mcp-api-key')
  const name = `it-hybrid-${randomUUID()}`
  const email = `${name}@example.com`
  let userId: string | null = null
  let roleId: string | null = null
  let otherOrg: string | null = null
  let companyId: string | null = null
  let ownCompanyId: string | null = null

  async function provision(email: string, rotate = false) {
    await promisify(execFile)('yarn', [
      'mercato', 'ai_assistant', 'mcp:ensure-api-key', '--email', email, '--file', file, '--name', name,
      ...(rotate ? ['--rotate'] : []),
    ], { cwd: resolveAppRoot(), env: { ...process.env, OM_DEV_HYBRID_MCP: '1' }, timeout: 60000 })
    return (await readFile(file, 'utf8')).trim()
  }

  try {
    roleId = await createRoleFixture(request, admin, { name })
    await setRoleAclFeatures(request, admin, {
      roleId, features: ['ai_assistant.view', 'customers.deals.view', 'customers.companies.view'], organizations: null,
    })
    userId = await createUserFixture(request, admin, { email, password: randomUUID() + 'Az1!', organizationId, roles: [roleId] })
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
    const ownCreated = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/companies', {
      token: admin, selectedOrgId: organizationId, data: { displayName: `${name}-owner` },
    })
    expect(ownCreated.status()).toBe(201)
    const ownCompany = await readJsonSafe<{ entityId?: string; id?: string }>(ownCreated)
    ownCompanyId = expectId(ownCompany?.entityId ?? ownCompany?.id, 'owner company')
    const ownId = ownCompanyId
    const original = await provision(email)
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect(await provision(email) === original).toBe(true)
    const current = await provision(email, true)
    expect(current !== original).toBe(true)
    const bindings = await withClient(client => client.query<{ session_user_id: string }>(
      'select session_user_id from api_keys where tenant_id = $1 and name = $2 and deleted_at is null',
      [tenantId, name],
    ))
    expect(bindings.rows).toEqual([{ session_user_id: userId }])

    const deals = '/api/customers/deals?pageSize=1'
    const headers = { 'x-api-key': current }
    await withCredentialIsolatedRequest(async isolated => {
      expect((await isolated.get(deals, { headers })).status()).toBe(200)
      const revoked = await isolated.get(deals, { headers: { 'x-api-key': original } })
      expect(revoked.status()).toBe(401)
      const foreignSelection = { ...headers, Cookie: `om_selected_org=${otherOrg}` }
      const own = await isolated.get(`/api/customers/companies?id=${ownId}`, { headers: foreignSelection })
      expect(own.status()).toBe(200)
      const ownResult = await readJsonSafe<{ items: Array<{ id: string; organization_id: string; tenant_id: string }> }>(own)
      expect(ownResult?.items).toEqual([
        expect.objectContaining({ id: ownId, organization_id: organizationId, tenant_id: tenantId }),
      ])
      const foreign = await isolated.get(path, { headers: foreignSelection })
      expect(foreign.status()).toBe(200)
      const foreignResult = await readJsonSafe<{ items: Array<{ id: string }>; total: number }>(foreign)
      expect(foreignResult?.items).toEqual([])
      expect(foreignResult?.total).toBe(0)
      expect((await foreign.text()).includes(foreignId)).toBe(false)
      const removed = await apiRequest(request, 'PUT', '/api/auth/users', {
        token: admin, data: { id: userId, roles: [] },
      })
      expect(removed.status()).toBe(200)
      expect((await isolated.get(deals, { headers })).status()).toBe(403)
    })
  } finally {
    await rm(directory, { recursive: true, force: true })
    if (userId) await withClient(client => client.query(
      'delete from api_keys where session_user_id = $1 and tenant_id = $2 and name = $3', [userId, tenantId, name],
    ))
    await deleteUserIfExists(request, admin, userId)
    await deleteRoleIfExists(request, admin, roleId)
    if (companyId && otherOrg) {
      await apiRequestWithSelectedOrg(request, 'DELETE', `/api/customers/companies?id=${companyId}`, {
        token: admin, selectedOrgId: otherOrg,
      })
    }
    if (ownCompanyId) {
      await apiRequestWithSelectedOrg(request, 'DELETE', `/api/customers/companies?id=${ownCompanyId}`, {
        token: admin, selectedOrgId: organizationId,
      })
    }
    await deleteOrganizationIfExists(request, admin, otherOrg)
  }
})
