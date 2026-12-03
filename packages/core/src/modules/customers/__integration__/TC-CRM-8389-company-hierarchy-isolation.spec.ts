import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createUserFixture } from '@open-mercato/core/helpers/integration/authFixtures'
import { customerTestPassword } from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { createOrganizationInDb, setUserAclInDb, withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-CRM-8389 (isolation): the company hierarchy never crosses organizations.
 * Spec: .ai/specs/2026-10-22-crm-company-hierarchy.md
 *
 * Runs in a fresh tenant with two organizations; everything is removed in `finally`.
 */

export const integrationMeta = { dependsOnModules: ['customers', 'auth', 'directory', 'audit_logs', 'query_index'] }

const COMPANIES_PATH = '/api/customers/companies'

test('TC-CRM-8389: parent links, hierarchy reads and child filters stay inside the organization', async ({ request }) => {
  const rootToken = await getAuthToken(request, 'superadmin')
  const tenantId = randomUUID()
  const organizationIds: string[] = []
  const userIds: string[] = []
  const marker = `tc8389-${randomUUID()}`
  const password = customerTestPassword()

  async function createAsRoot(organizationId: string, displayName: string, parentCompanyId?: string): Promise<string> {
    const response = await apiRequest(request, 'POST', COMPANIES_PATH, {
      token: rootToken,
      headers: { Cookie: `om_selected_tenant=${tenantId}; om_selected_org=${organizationId}` },
      data: { displayName, tenantId, organizationId, ...(parentCompanyId ? { parentCompanyId } : {}) },
    })
    expect(response.status(), `create ${displayName}`).toBe(201)
    const body = await readJsonSafe<{ id?: string }>(response)
    expect(typeof body?.id).toBe('string')
    return body?.id as string
  }

  async function asActor(client: APIRequestContext, token: string, method: 'GET' | 'POST', path: string, data?: Record<string, unknown>) {
    return apiRequest(client, method, path, { token, headers: { Cookie: '' }, ...(data ? { data } : {}) })
  }

  try {
    await withClient((client) =>
      client.query('insert into tenants (id, name, is_active, created_at, updated_at) values ($1, $2, true, now(), now())', [tenantId, marker]),
    )
    organizationIds.push(await createOrganizationInDb({ name: `${marker}-home`, tenantId }))
    organizationIds.push(await createOrganizationInDb({ name: `${marker}-other`, tenantId }))
    const [home, other] = organizationIds

    const email = `${marker}@example.com`
    const userId = await createUserFixture(request, rootToken, { email, password, organizationId: home, roles: [] })
    userIds.push(userId)
    await setUserAclInDb({ userId, tenantId, features: ['customers.companies.*'], organizations: [home] })
    const actorToken = await getAuthToken(request, email, password)

    const foreignParent = await createAsRoot(other, `${marker} Foreign Holding`)
    await createAsRoot(other, `${marker} Foreign Branch`, foreignParent)

    const crossLink = await asActor(request, actorToken, 'POST', COMPANIES_PATH, {
      displayName: `${marker} Home Branch`,
      parentCompanyId: foreignParent,
    })
    expect(crossLink.status(), 'a parent in another organization is indistinguishable from a missing one').toBe(404)
    expect(await readJsonSafe<{ fieldErrors?: Record<string, string> }>(crossLink)).toMatchObject({
      fieldErrors: { parentCompanyId: expect.any(String) },
    })

    const foreignHierarchy = await asActor(request, actorToken, 'GET', `${COMPANIES_PATH}/${foreignParent}/hierarchy`)
    expect(foreignHierarchy.status(), 'the hierarchy of an invisible company is a 404').toBe(404)

    const foreignChildren = await asActor(request, actorToken, 'GET', `${COMPANIES_PATH}?parentCompanyId=${foreignParent}&pageSize=50`)
    expect(foreignChildren.status()).toBe(200)
    const listed = await readJsonSafe<{ items?: unknown[]; total?: number }>(foreignChildren)
    expect(Array.isArray(listed?.items), 'the list response carries items').toBe(true)
    expect(typeof listed?.total, 'the list response carries a total').toBe('number')
    expect(listed?.items, 'filtering by a foreign parent lists nothing for an actor outside its organization').toHaveLength(0)
    expect(listed?.total, 'the total stays at zero as well').toBe(0)

    const homeParentResponse = await asActor(request, actorToken, 'POST', COMPANIES_PATH, { displayName: `${marker} Home Holding` })
    expect(homeParentResponse.status()).toBe(201)
    const homeParent = (await readJsonSafe<{ id?: string }>(homeParentResponse))?.id as string
    const homeChild = await asActor(request, actorToken, 'POST', COMPANIES_PATH, {
      displayName: `${marker} Home Branch`,
      parentCompanyId: homeParent,
    })
    expect(homeChild.status(), 'a parent in the same organization is accepted').toBe(201)
    const homeView = await asActor(request, actorToken, 'GET', `${COMPANIES_PATH}/${homeParent}/hierarchy`)
    expect(homeView.status()).toBe(200)
    expect(await readJsonSafe<{ total?: number }>(homeView)).toMatchObject({ total: 1 })
  } finally {
    await withClient(async (client) => {
      const entities = await client.query<{ id: string }>('select id from customer_entities where tenant_id = $1', [tenantId])
      const entityIds = entities.rows.map((row) => row.id)
      await client.query('delete from customer_companies where tenant_id = $1', [tenantId])
      await client.query('delete from customer_entities where tenant_id = $1', [tenantId])
      await client.query('delete from action_logs where tenant_id = $1 or actor_user_id = any($2::uuid[])', [tenantId, userIds])
      await client.query('delete from entity_indexes where tenant_id = $1 or entity_id = any($2::text[])', [tenantId, entityIds])
      await client.query('delete from search_tokens where tenant_id = $1', [tenantId])
      await client.query('delete from sessions where user_id = any($1::uuid[])', [userIds])
      await client.query('delete from user_acls where user_id = any($1::uuid[])', [userIds])
      await client.query('delete from user_roles where user_id = any($1::uuid[])', [userIds])
      await client.query('delete from users where id = any($1::uuid[])', [userIds])
      await client.query('delete from organizations where id = any($1::uuid[])', [organizationIds])
      await client.query('delete from tenants where id = $1', [tenantId])
    })
  }
})
