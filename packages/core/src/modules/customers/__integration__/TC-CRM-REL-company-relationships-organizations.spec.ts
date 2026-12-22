import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createUserFixture } from '@open-mercato/core/helpers/integration/authFixtures'
import { customerTestPassword } from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { createOrganizationInDb, setUserAclInDb, withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { COMPANIES_PATH, LINK_TYPES_PATH } from './helpers/companyLinksFixtures'

/**
 * TC-CRM-REL-014 (UI): the settings keep the organization of the company they were opened from
 * and tell equally named types of a parent and a child organization apart. A company outside the
 * selected organization asks for a switch instead of claiming that no types exist.
 * Spec: .ai/specs/2026-10-26-crm-company-relationships.md
 *
 * Runs in a fresh tenant with a parent and a child organization; everything is removed in `finally`.
 */

export const integrationMeta = { dependsOnModules: ['customers', 'auth', 'directory', 'audit_logs', 'query_index'] }

test('TC-CRM-REL-014: relationship types stay with the organization of the viewed company', async ({ page }) => {
  test.slow()
  const request = page.request
  const rootToken = await getAuthToken(request, 'superadmin')
  const tenantId = randomUUID()
  const organizationIds: string[] = []
  const userIds: string[] = []
  const marker = `tcrel-org-${randomUUID()}`
  const password = customerTestPassword()

  try {
    await withClient((client) =>
      client.query('insert into tenants (id, name, is_active, created_at, updated_at) values ($1, $2, true, now(), now())', [tenantId, marker]),
    )
    const parentName = `${marker}-parent`
    const childName = `${marker}-child`
    const parent = await createOrganizationInDb({ name: parentName, tenantId })
    organizationIds.push(parent)
    const child = await createOrganizationInDb({ name: childName, tenantId })
    organizationIds.push(child)
    await withClient(async (client) => {
      await client.query(
        `update organizations set child_ids = jsonb_build_array($2::text), descendant_ids = jsonb_build_array($2::text) where id = $1::uuid`,
        [parent, child],
      )
      await client.query(
        `update organizations set parent_id = $1::uuid, root_id = $1::uuid, tree_path = $1::text || '/' || $2::text, depth = 1, ancestor_ids = jsonb_build_array($1::text) where id = $2::uuid`,
        [parent, child],
      )
    })

    const email = `${marker}@example.com`
    const userId = await createUserFixture(request, rootToken, { email, password, organizationId: parent, roles: [] })
    userIds.push(userId)
    await setUserAclInDb({
      userId,
      tenantId,
      features: ['customers.companies.*', 'customers.people.view', 'customers.settings.manage'],
      organizations: [parent, child],
    })
    const token = await getAuthToken(request, email, password)
    const create = async (path: string, data: Record<string, unknown>) => {
      const response = await apiRequest(request, 'POST', path, { token, headers: { Cookie: '' }, data })
      expect(response.status(), `create on ${path}`).toBe(201)
      return expectId((await readJsonSafe<{ id?: string }>(response))?.id, `${path} id`)
    }
    await create(LINK_TYPES_PATH, { organizationId: parent, name: 'Partner', dependencyType: 'equal' })
    const company = await create(COMPANIES_PATH, { organizationId: child, displayName: `${marker} Retail` })

    await page.context().clearCookies()
    const baseURL = process.env.BASE_URL || 'http://localhost:3000'
    await page.context().addCookies([{ name: 'auth_token', value: token, url: baseURL, sameSite: 'Lax' }])
    await page.goto(`/backend/customers/companies-v2/${company}?tab=relationships`)
    await page.getByRole('link', { name: 'Open customer settings' }).click()

    const settings = page.getByTestId('company-link-type-settings')
    const filter = settings.getByTestId('company-link-type-organization-filter')
    await expect(filter).toContainText(childName, { timeout: 20_000 })
    await expect(settings.getByText('Partner', { exact: true })).toHaveCount(0)

    await settings.getByRole('button', { name: 'Add relationship type' }).click()
    const dialog = page.getByRole('dialog', { name: 'Add relationship type' })
    await expect(dialog.getByTestId('company-link-type-organization')).toContainText(childName)
    await dialog.getByLabel('Name').fill('Partner')
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(dialog).toBeHidden({ timeout: 15_000 })
    await expect(settings.getByRole('row', { name: new RegExp(`Partner.*${childName}`) })).toBeVisible({ timeout: 15_000 })

    const created = await apiRequest(request, 'GET', `${LINK_TYPES_PATH}?organizationId=${child}&pageSize=100`, { token, headers: { Cookie: '' } })
    expect(await readJsonSafe<{ items?: unknown[] }>(created)).toMatchObject({ items: [{ name: 'Partner', organizationId: child }] })

    await filter.click()
    await page.getByRole('option', { name: 'All organizations' }).click()
    await expect(settings.getByRole('row', { name: /Partner/ })).toHaveCount(2, { timeout: 15_000 })
    await settings.getByRole('button', { name: 'Add relationship type' }).click()
    await dialog.getByLabel('Name').fill('Supplier')
    await expect(dialog.getByRole('button', { name: 'Save' }), 'an ambiguous scope asks for the organization').toBeDisabled()
    await dialog.getByTestId('company-link-type-organization').click()
    await page.getByRole('option', { name: parentName, exact: true }).click()
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(dialog).toBeHidden({ timeout: 15_000 })
    await expect(settings.getByRole('row', { name: /Supplier/ })).not.toContainText(childName)

    const rootEmail = `${marker}-unrestricted@example.com`
    const rootUserId = await createUserFixture(request, rootToken, { email: rootEmail, password, organizationId: parent, roles: [] })
    userIds.push(rootUserId)
    await setUserAclInDb({
      userId: rootUserId,
      tenantId,
      features: ['customers.companies.*', 'customers.people.view', 'customers.settings.manage'],
      organizations: null,
    })
    const unrestrictedToken = await getAuthToken(request, rootEmail, password)
    const foreignOrganization = await apiRequest(request, 'POST', LINK_TYPES_PATH, {
      token: unrestrictedToken,
      headers: { Cookie: '' },
      data: { organizationId: randomUUID(), name: 'Nowhere', dependencyType: 'equal' },
    })
    expect(foreignOrganization.status(), 'a type needs a live organization of the tenant').toBe(403)

    const sibling = await createOrganizationInDb({ name: `${marker}-sibling`, tenantId })
    organizationIds.push(sibling)
    await page.context().clearCookies()
    await page.context().addCookies([
      { name: 'auth_token', value: unrestrictedToken, url: baseURL, sameSite: 'Lax' },
      { name: 'om_selected_org', value: sibling, url: baseURL, sameSite: 'Lax' },
    ])
    await page.goto(`/backend/customers/companies-v2/${company}?tab=relationships`)
    const section = page.getByTestId('company-links-section')
    await expect(section.getByText(/outside the current selection/)).toBeVisible({ timeout: 20_000 })
    await expect(section.getByText(/No relationship types are defined yet/)).toHaveCount(0)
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
