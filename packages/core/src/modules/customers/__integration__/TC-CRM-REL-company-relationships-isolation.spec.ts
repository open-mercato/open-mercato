import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createUserFixture } from '@open-mercato/core/helpers/integration/authFixtures'
import { customerTestPassword } from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { createOrganizationInDb, setUserAclInDb, withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { COMPANIES_PATH, LINKS_PATH, LINK_TYPES_PATH } from './helpers/companyLinksFixtures'

/**
 * TC-CRM-REL-005 (isolation): relationships and relationship types never cross organizations.
 * Spec: .ai/specs/2026-10-26-crm-company-relationships.md
 *
 * Runs in a fresh tenant with two organizations; everything is removed in `finally`.
 */

export const integrationMeta = { dependsOnModules: ['customers', 'auth', 'directory', 'audit_logs', 'query_index'] }

test('TC-CRM-REL-005: relationships, oriented reads and types stay inside the organization', async ({ request }) => {
  const rootToken = await getAuthToken(request, 'superadmin')
  const tenantId = randomUUID()
  const organizationIds: string[] = []
  const userIds: string[] = []
  const marker = `tcrel-${randomUUID()}`
  const password = customerTestPassword()

  async function postAsRoot(organizationId: string, path: string, data: Record<string, unknown>): Promise<string> {
    const response = await apiRequest(request, 'POST', path, {
      token: rootToken,
      headers: { Cookie: `om_selected_tenant=${tenantId}; om_selected_org=${organizationId}` },
      data: { ...data, tenantId, organizationId },
    })
    expect(response.status(), `root create on ${path}`).toBe(201)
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
    await setUserAclInDb({
      userId,
      tenantId,
      features: ['customers.companies.*', 'customers.settings.manage'],
      organizations: [home],
    })
    const actorToken = await getAuthToken(request, email, password)

    const foreignType = await postAsRoot(other, LINK_TYPES_PATH, { name: `${marker} Foreign Partner`, dependencyType: 'equal' })
    const foreignLeft = await postAsRoot(other, COMPANIES_PATH, { displayName: `${marker} Foreign Left` })
    const foreignRight = await postAsRoot(other, COMPANIES_PATH, { displayName: `${marker} Foreign Right` })
    await postAsRoot(other, LINKS_PATH, { linkTypeId: foreignType, sourceCompanyId: foreignLeft, targetCompanyId: foreignRight })

    const foreignView = await asActor(request, actorToken, 'GET', `${COMPANIES_PATH}/${foreignLeft}/links`)
    expect(foreignView.status(), 'the relationships of an invisible company are a 404').toBe(404)

    const foreignList = await asActor(request, actorToken, 'GET', `${LINKS_PATH}?companyId=${foreignLeft}&pageSize=50`)
    expect(foreignList.status()).toBe(200)
    expect((await readJsonSafe<{ items?: unknown[] }>(foreignList))?.items ?? []).toHaveLength(0)

    const types = await asActor(request, actorToken, 'GET', `${LINK_TYPES_PATH}?pageSize=100`)
    expect(types.status()).toBe(200)
    const typeIds = ((await readJsonSafe<{ items?: Array<{ id: string }> }>(types))?.items ?? []).map((item) => item.id)
    expect(typeIds).not.toContain(foreignType)

    const homeTypeResponse = await asActor(request, actorToken, 'POST', LINK_TYPES_PATH, { name: `${marker} Home Partner`, dependencyType: 'equal' })
    expect(homeTypeResponse.status()).toBe(201)
    const homeType = (await readJsonSafe<{ id?: string }>(homeTypeResponse))?.id as string
    const homeCompanyResponse = await asActor(request, actorToken, 'POST', COMPANIES_PATH, { displayName: `${marker} Home Company` })
    expect(homeCompanyResponse.status()).toBe(201)
    const homeCompany = (await readJsonSafe<{ id?: string }>(homeCompanyResponse))?.id as string
    const homeOtherResponse = await asActor(request, actorToken, 'POST', COMPANIES_PATH, { displayName: `${marker} Home Other` })
    const homeOther = (await readJsonSafe<{ id?: string }>(homeOtherResponse))?.id as string

    const crossCompany = await asActor(request, actorToken, 'POST', LINKS_PATH, {
      linkTypeId: homeType,
      sourceCompanyId: homeCompany,
      targetCompanyId: foreignLeft,
    })
    expect(crossCompany.status(), 'a company in another organization is indistinguishable from a missing one').toBe(404)
    expect((await readJsonSafe<{ code?: string }>(crossCompany))?.code).toBe('company_link_company_not_found')

    const crossType = await asActor(request, actorToken, 'POST', LINKS_PATH, {
      linkTypeId: foreignType,
      sourceCompanyId: homeCompany,
      targetCompanyId: homeOther,
    })
    expect(crossType.status(), 'a type in another organization is indistinguishable from a missing one').toBe(404)

    const sameOrg = await asActor(request, actorToken, 'POST', LINKS_PATH, {
      linkTypeId: homeType,
      sourceCompanyId: homeCompany,
      targetCompanyId: homeOther,
    })
    expect(sameOrg.status()).toBe(201)
    const homeView = await asActor(request, actorToken, 'GET', `${COMPANIES_PATH}/${homeCompany}/links`)
    expect(homeView.status()).toBe(200)
    expect(await readJsonSafe<{ total?: number }>(homeView)).toMatchObject({ total: 1 })

    const pickerIds = [homeCompany, homeOther, foreignLeft].join(',')
    const homePicker = await asActor(request, actorToken, 'GET', `${COMPANIES_PATH}?ids=${pickerIds}&exactOrganizationId=${home}&pageSize=50`)
    expect(homePicker.status()).toBe(200)
    const homePickerIds = ((await readJsonSafe<{ items?: Array<{ id: string }> }>(homePicker))?.items ?? []).map((item) => item.id)
    expect(homePickerIds.sort()).toEqual([homeCompany, homeOther].sort())
    const foreignPicker = await asActor(request, actorToken, 'GET', `${COMPANIES_PATH}?ids=${pickerIds}&exactOrganizationId=${other}&pageSize=50`)
    expect(foreignPicker.status(), 'the organization filter never widens the caller scope').toBe(200)
    expect((await readJsonSafe<{ items?: unknown[] }>(foreignPicker))?.items ?? []).toHaveLength(0)

    const foreignThird = await postAsRoot(other, COMPANIES_PATH, { displayName: `${marker} Foreign Third` })
    const foreignPair = { linkTypeId: foreignType, sourceCompanyId: foreignRight, targetCompanyId: foreignThird }
    const outOfScopeCreate = await asActor(request, actorToken, 'POST', LINKS_PATH, { ...foreignPair, organizationId: other })
    expect(outOfScopeCreate.status(), 'naming an invisible organization in the body is refused').toBe(403)

    const wideEmail = `${marker}-wide@example.com`
    const wideUserId = await createUserFixture(request, rootToken, { email: wideEmail, password, organizationId: home, roles: [] })
    userIds.push(wideUserId)
    await setUserAclInDb({
      userId: wideUserId,
      tenantId,
      features: ['customers.companies.*'],
      organizations: [home, other],
    })
    const wideToken = await getAuthToken(request, wideEmail, password)
    const homeScoped = await asActor(request, wideToken, 'POST', LINKS_PATH, foreignPair)
    expect(homeScoped.status(), 'without an organization the write is scoped to the home organization').toBe(404)
    const companyScoped = await asActor(request, wideToken, 'POST', LINKS_PATH, { ...foreignPair, organizationId: other })
    expect(companyScoped.status(), 'the tab sends the viewed company organization, so a visible sibling organization works').toBe(201)
    const otherView = await apiRequest(request, 'GET', `${COMPANIES_PATH}/${foreignThird}/links`, {
      token: rootToken,
      headers: { Cookie: `om_selected_tenant=${tenantId}; om_selected_org=${other}` },
    })
    expect(otherView.status()).toBe(200)
    expect(await readJsonSafe<{ total?: number; items?: Array<{ relatedCompany?: { id?: string } }> }>(otherView)).toMatchObject({
      total: 1,
      items: [{ relatedCompany: { id: foreignRight } }],
    })
  } finally {
    await withClient(async (client) => {
      const entities = await client.query<{ id: string }>('select id from customer_entities where tenant_id = $1', [tenantId])
      const entityIds = entities.rows.map((row) => row.id)
      await client.query('delete from customer_company_links where tenant_id = $1', [tenantId])
      await client.query('delete from customer_company_link_types where tenant_id = $1', [tenantId])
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
