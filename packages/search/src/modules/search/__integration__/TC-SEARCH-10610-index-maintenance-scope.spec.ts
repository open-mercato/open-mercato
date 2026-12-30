import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenContext,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['search'] }

test('TC-SEARCH-10610: an organization-scoped maintenance role cannot recreate the tenant index and can see only authorized reindex progress', async ({ request }) => {
  const operator = await getAuthToken(request, 'superadmin')
  const roleName = `qa-index-maintenance-${randomUUID()}`
  const email = `${roleName}@example.test`
  const password = `QaIndexMaintenance!${randomUUID()}`
  let tenantId: string | null = null
  let organizationId: string | null = null
  let otherOrganizationId: string | null = null
  let roleId: string | null = null
  let userId: string | null = null
  try {
    const tenantResponse = await apiRequest(request, 'POST', '/api/directory/tenants', {
      token: operator,
      data: { name: roleName },
    })
    expect(tenantResponse.status()).toBe(201)
    tenantId = expectId((await readJsonSafe<{ id?: string }>(tenantResponse))?.id, 'Tenant fixture should include id')
    organizationId = await createOrganizationFixture(request, operator, {
      name: `${roleName}-authorized`, tenantId,
    })
    otherOrganizationId = await createOrganizationFixture(request, operator, {
      name: `${roleName}-other`, tenantId,
    })
    roleId = await createRoleFixture(request, operator, { name: roleName, tenantId })
    await setRoleAclFeatures(request, operator, {
      roleId,
      features: ['search.reindex'],
      organizations: [organizationId],
    })
    userId = await createUserFixture(request, operator, {
      email, password, name: roleName, roles: [roleId], organizationId,
    })
    const token = await withCredentialIsolatedRequest((actorRequest) => getAuthToken(actorRequest, email, password))
    const actorContext = getTokenContext(token)
    expect(actorContext.tenantId).toBe(tenantId)
    expect(actorContext.organizationId).toBe(organizationId)
    const headers = { Cookie: `om_selected_tenant=${tenantId}; om_selected_org=${organizationId}` }
    const result = await apiRequest(request, 'POST', '/api/search/reindex', {
      token,
      headers,
      data: { action: 'recreate' },
    })
    expect(result.status()).toBe(403)

    for (const jobOrganization of [otherOrganizationId, null, organizationId]) {
      const jobId = randomUUID()
      const currentJobs = () => withClient(async (client) => (await client.query(
        `select id, organization_id, started_at, heartbeat_at, processed_count, total_count, status
         from entity_index_jobs
         where tenant_id = $1 and entity_type = 'search:reindex:fulltext' and finished_at is null
         order by id`,
        [tenantId],
      )).rows)
      const fixtureStartedAt = new Date().toISOString()
      const before = await currentJobs()
      expect(before).toEqual([])
      await withClient((client) => client.query(
        `insert into entity_index_jobs
           (id, entity_type, tenant_id, organization_id, started_at, heartbeat_at,
            processed_count, total_count, status, partition_index, partition_count)
         values ($1, 'search:reindex:fulltext', $2, $3, $4, $4, 2, 5, 'reindex', null, null)`,
        [jobId, tenantId, jobOrganization, fixtureStartedAt],
      ))
      try {
        const fixture = await currentJobs()
        expect(fixture).toHaveLength(1)
        const conflict = await apiRequest(request, 'POST', '/api/search/reindex', {
          token,
          headers,
          data: { action: 'clear' },
        })
        expect(conflict.status()).toBe(409)
        const body = await readJsonSafe<{ error: string; lock?: { startedAt: string } }>(conflict)
        if (jobOrganization === organizationId) {
          expect(body).toEqual({ error: expect.any(String), lock: {
            type: 'fulltext', action: 'reindex', startedAt: expect.any(String),
            elapsedMinutes: expect.any(Number), processedCount: 2, totalCount: 5,
          } })
          expect(Date.parse(body?.lock?.startedAt ?? '')).toBe(Date.parse(fixtureStartedAt))
        } else {
          expect(body).toEqual({ error: expect.any(String) })
        }
        expect(await currentJobs()).toEqual(fixture)
      } finally {
        await withClient((client) => client.query(
          'delete from entity_index_jobs where id = $1 and tenant_id = $2',
          [jobId, tenantId],
        ))
      }
    }
  } finally {
    const headers = tenantId && organizationId
      ? { Cookie: `om_selected_tenant=${tenantId}; om_selected_org=${organizationId}` }
      : undefined
    await deleteGeneralEntityIfExists(request, operator, '/api/auth/users', userId, { headers })
    await deleteGeneralEntityIfExists(request, operator, '/api/auth/roles', roleId, { headers })
    await deleteOrganizationIfExists(request, operator, otherOrganizationId)
    await deleteOrganizationIfExists(request, operator, organizationId)
    await deleteGeneralEntityIfExists(request, operator, '/api/directory/tenants', tenantId)
  }
})
