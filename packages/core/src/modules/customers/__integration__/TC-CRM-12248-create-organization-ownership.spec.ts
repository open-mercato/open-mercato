import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createUserFixture } from '@open-mercato/core/helpers/integration/authFixtures'
import { customerTestPassword } from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { createOrganizationInDb, setUserAclInDb, withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['customers', 'auth', 'directory', 'audit_logs', 'query_index'] }

const resources = [
  { name: 'pipelines', method: 'POST', path: '/api/customers/pipelines', table: 'customer_pipelines', status: 201 },
  { name: 'settings', method: 'PUT', path: '/api/customers/settings/stuck-threshold', table: 'customer_settings', status: 200 },
  { name: 'interactions', method: 'POST', path: '/api/customers/interactions', table: 'customer_interactions', status: 201 },
  { name: 'people', method: 'POST', path: '/api/customers/people', table: 'customer_entities', status: 201 },
  { name: 'tags', method: 'POST', path: '/api/customers/tags', table: 'customer_tags', status: 201 },
] as const

for (const resource of resources) {
  test(`TC-CRM-12248: ${resource.name} writes require live organizations in the authorized tenant`, async ({ request }) => {
    const rootToken = await getAuthToken(request, 'superadmin')
    const tenantIds = [randomUUID(), randomUUID()]
    const organizationIds: string[] = []
    const userIds: string[] = []
    const marker = `tc12248-${randomUUID()}`
    const password = customerTestPassword()
    let data: Record<string, unknown> = resource.name === 'pipelines' ? { name: marker } : { stuckThresholdDays: 11 }
    if (resource.name === 'people') data = { firstName: 'Guard', lastName: marker }
    if (resource.name === 'tags') data = { label: marker, slug: marker }

    async function actor(organizations: string[] | null, features = ['customers.pipelines.*', 'customers.deals.manage', 'customers.people.*', 'customers.activities.*', 'customers.interactions.*']): Promise<string> {
      const email = `${marker}-${userIds.length}@example.com`
      const userId = await createUserFixture(request, rootToken, {
        email, password, organizationId: organizationIds[0], roles: [],
      })
      userIds.push(userId)
      await setUserAclInDb({ userId, tenantId: tenantIds[0], features, organizations })
      return getAuthToken(request, email, password)
    }

    async function expectNoWrites(): Promise<void> {
      await withClient(async (client) => {
        const rows = await client.query<{ count: string }>(
          `select count(*) from ${resource.table} where tenant_id = any($1::uuid[])`, [tenantIds],
        )
        expect(Number(rows.rows[0].count), `${resource.table} should remain empty after denial`).toBe(0)
        if (resource.name === 'people') {
          const profiles = await client.query<{ count: string }>(
            'select count(*) from customer_people where tenant_id = any($1::uuid[])', [tenantIds],
          )
          expect(Number(profiles.rows[0].count), 'denial should not leave a partial person profile').toBe(0)
        }
        const commandIds = ['customers.pipelines.create', 'customers.settings.save_stuck_threshold', 'customers.interactions.create']
        if (resource.name === 'people') commandIds.push('customers.people.create')
        if (resource.name === 'tags') commandIds.push('customers.tags.create')
        const logs = await client.query<{ count: string }>(
          "select count(*) from action_logs where tenant_id = any($1::uuid[]) and command_id = any($2::text[]) and execution_state = 'done'",
          [tenantIds, commandIds],
        )
        expect(Number(logs.rows[0].count), 'denied commands should have no successful audit effects').toBe(0)
        const indexes = await client.query<{ count: string }>(
          "select count(*) from entity_indexes where tenant_id = any($1::uuid[]) and entity_type in ('customers:customer_pipeline', 'customers:customer_settings', 'customers:customer_interaction')", [tenantIds],
        )
        expect(Number(indexes.rows[0].count), 'denied commands should have no index effects').toBe(0)
        if (resource.name === 'people' || resource.name === 'tags') {
          const customerIndexes = await client.query<{ count: string }>(
            "select count(*) from entity_indexes where tenant_id = any($1::uuid[]) and entity_type in ('customers:customer_entity', 'customers:customer_person_profile', 'customers:customer_tag')", [tenantIds],
          )
          expect(Number(customerIndexes.rows[0].count), 'denied people and tags should have no index effects').toBe(0)
        }
      })
    }

    try {
      await withClient(async (client) => {
        for (const tenantId of tenantIds) {
          await client.query(
            'insert into tenants (id, name, is_active, created_at, updated_at) values ($1, $2, true, now(), now())',
            [tenantId, marker],
          )
        }
      })
      for (const [index, tenantId] of [tenantIds[0], tenantIds[0], tenantIds[1], tenantIds[0]].entries()) {
        organizationIds.push(await createOrganizationInDb({ name: `${marker}-${index}`, tenantId }))
      }
      const [home, sibling, foreign, deleted] = organizationIds
      await withClient((client) => client.query('update organizations set deleted_at = now() where id = $1', [deleted]))
      const unrestricted = await actor(null)
      const restricted = await actor([home])
      const noPermission = await actor([home], [])
      if (resource.name === 'interactions') {
        const person = await apiRequest(request, 'POST', '/api/customers/people', {
          token: unrestricted,
          headers: { Cookie: `om_selected_org=${home}` },
          data: { firstName: 'Guard', lastName: marker, organizationId: sibling },
        })
        expect(person.status(), 'create the interaction parent in the authorized sibling organization').toBe(201)
        const personBody = await readJsonSafe<{ id: string }>(person)
        expect(personBody?.id).toBeTruthy()
        data = { entityId: personBody?.id, interactionType: 'note', title: marker }
      }

      for (const invalid of [
        { name: 'foreign organization', token: unrestricted, organizationId: foreign },
        { name: 'missing organization', token: unrestricted, organizationId: randomUUID() },
        { name: 'deleted organization', token: unrestricted, organizationId: deleted },
        { name: 'restricted organization', token: restricted, organizationId: sibling },
        { name: 'missing feature', token: noPermission, organizationId: home },
      ]) {
        const response = await apiRequest(request, resource.method, resource.path, {
          token: invalid.token,
          headers: { Cookie: '' },
          data: { ...data, organizationId: invalid.organizationId },
        })
        expect(response.status(), `${resource.path}: ${invalid.name}`).toBe(403)
        if (['foreign organization', 'missing organization', 'deleted organization'].includes(invalid.name)) {
          expect(await readJsonSafe<{ error: string }>(response)).toMatchObject({ error: 'Forbidden' })
        }
        expect(response.headers()['x-om-operation'], 'denial should not issue a successful undo operation').toBeUndefined()
        await expectNoWrites()
      }

      const created = await apiRequest(request, resource.method, resource.path, {
        token: unrestricted,
        headers: { Cookie: `om_selected_org=${home}` },
        data: { ...data, organizationId: sibling },
      })
      expect(created.status(), `${resource.path}: authorized sibling organization`).toBe(resource.status)
      await withClient(async (client) => {
        const result = await client.query<{ tenant_id: string; organization_id: string }>(
          `select tenant_id, organization_id from ${resource.table} where tenant_id = $1`, [tenantIds[0]],
        )
        expect(result.rows, `${resource.table} should persist in the requested sibling organization`).toEqual([
          { tenant_id: tenantIds[0], organization_id: sibling },
        ])
        if (resource.name === 'people') {
          const profiles = await client.query<{ tenant_id: string; organization_id: string }>(
            'select profile.tenant_id, profile.organization_id from customer_people profile join customer_entities entity on entity.id = profile.entity_id where entity.tenant_id = $1', [tenantIds[0]],
          )
          expect(profiles.rows, 'person entity and profile should share the requested sibling scope').toEqual([
            { tenant_id: tenantIds[0], organization_id: sibling },
          ])
        }
      })
      if (resource.name === 'people' || resource.name === 'tags') {
        const body = await readJsonSafe<{ id: string }>(created)
        expect(body?.id, 'successful create should return the persisted record ID').toBeTruthy()
        for (const viewer of [
          { token: unrestricted, cookie: `om_selected_org=${sibling}`, visible: true },
          { token: restricted, cookie: '', visible: false },
        ]) {
          const listed = await apiRequest(request, 'GET', `${resource.path}?pageSize=100`, {
            token: viewer.token, headers: { Cookie: viewer.cookie },
          })
          expect(listed.status()).toBe(200)
          const list = await readJsonSafe<{ items: Array<{ id: string }> }>(listed)
          expect(Array.isArray(list?.items), 'list response should contain items').toBe(true)
          expect(list?.items.some((item) => item.id === body?.id), 'sibling visibility should match the viewer scope').toBe(viewer.visible)
        }
      }
      if (resource.name === 'pipelines') {
        const listed = await apiRequest(request, 'GET', '/api/customers/pipelines', {
          token: restricted, headers: { Cookie: '' },
        })
        expect(listed.status()).toBe(200)
        const body = await readJsonSafe<{ items: Array<{ name: string }> }>(listed)
        expect(body?.items.some((item) => item.name === marker), 'home-only reads must exclude the sibling pipeline').toBe(false)
      }
    } finally {
      await withClient(async (client) => {
        for (const table of ['customer_interactions', 'customer_people', 'customer_entities', 'customer_tags', 'customer_settings', 'customer_pipelines', 'action_logs', 'entity_indexes', 'search_tokens']) {
          await client.query(`delete from ${table} where tenant_id = any($1::uuid[])`, [tenantIds])
        }
        for (const table of ['sessions', 'user_acls', 'user_roles']) {
          await client.query(`delete from ${table} where user_id = any($1::uuid[])`, [userIds])
        }
        await client.query('delete from users where id = any($1::uuid[])', [userIds])
        await client.query('delete from organizations where id = any($1::uuid[])', [organizationIds])
        await client.query('delete from tenants where id = any($1::uuid[])', [tenantIds])
      })
    }
  })
}
