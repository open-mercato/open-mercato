import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture, createRoleFixture, createUserFixture,
  deleteOrganizationIfExists, deleteRoleIfExists, deleteUserIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { deleteUserAclInDb, setUserAclInDb, withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['calendar_sync', 'communication_channels', 'integrations'],
}

test('TC-CALSYNC-005 denies empty and rejected scopes, isolates connections and counts inbound failures', async ({ request }) => {
  const admin = await getAuthToken(request, 'superadmin')
  const { tenantId } = getTokenContext(admin)
  const stamp = randomUUID()
  const connections: string[] = []
  const password = 'Qa-' + randomUUID() + '!8'
  const organizations: string[] = []
  const users: string[] = []
  let roleId: string | null = null
  try {
    for (const suffix of ['home', 'other']) {
      organizations.push(await createOrganizationFixture(request, admin, { tenantId, name: `Calendar ${stamp} ${suffix}` }))
    }
    const [home, other] = organizations
    roleId = await createRoleFixture(request, admin, { tenantId, name: `calendar-${stamp}` })
    for (const [index, allowed] of [[], [home], null].entries()) {
      const email = `calendar-${stamp}-${index}@example.test`
      const userId = await createUserFixture(request, admin, { email, password, organizationId: home, roles: [roleId] })
      users.push(userId)
      await setUserAclInDb({ userId, tenantId, features: ['calendar_sync.*'], organizations: allowed })
      const token = await getAuthToken(request, email, password)
      const settings = '/api/calendar_sync/settings'
      const homeSettings = await apiRequest(request, 'GET', settings, { token })
      if (allowed?.length === 0) {
        expect([400, 403, 422]).toContain(homeSettings.status())
        continue
      }
      expect(homeSettings.status()).toBe(200)
      if (allowed?.length === 1) {
        const rejected = await apiRequest(request, 'GET', settings, { token, headers: { Cookie: `om_selected_org=${other}` } })
        expect([400, 403, 422]).toContain(rejected.status())
      }

      const connectionId = randomUUID()
      const foreignId = randomUUID()
      connections.push(connectionId, foreignId)
      await withClient(async client => {
        for (const [id, organizationId] of [[connectionId, home], [foreignId, other]]) {
          await client.query(
            `insert into calendar_sync_connections
              (id, tenant_id, organization_id, user_id, channel_id, provider_key, external_calendar_id, last_full_sync_at)
             values ($1, $2, $3, $4, gen_random_uuid(), 'fixture', 'primary', now() - interval '1 day')`,
            [id, tenantId, organizationId, userId],
          )
        }
        await client.query(
          `insert into integration_logs
            (integration_id, scope_entity_type, scope_entity_id, level, message, code, organization_id, tenant_id, created_at)
           select 'channel_fixture', 'calendar_sync_connection', $1, 'error', 'fixture',
             'calendar_sync.inbound_event_failed', $2, $3, moment
           from (values (now()), (now() - interval '2 days')) as moments(moment)`,
          [connectionId, home, tenantId],
        )
      })
      const headers = { Cookie: 'om_selected_org=__all__' }
      const path = '/api/calendar_sync/connections'
      if (connections.length > 2) {
        const otherUserConnection = connections[0]
        const staleHeaders = { [OPTIMISTIC_LOCK_HEADER_NAME]: '2000-01-01T00:00:00.000Z' }
        const updateOtherUser = await apiRequest(request, 'PUT', path, {
          token, headers: staleHeaders, data: { id: otherUserConnection, shareEventDetails: false },
        })
        expect(updateOtherUser.status()).toBe(404)
        const runOtherUser = await apiRequest(request, 'POST', `${path}/run`, {
          token, headers: staleHeaders, data: { id: otherUserConnection, mode: 'full' },
        })
        expect(runOtherUser.status()).toBe(404)
      }
      const list = await apiRequest(request, 'GET', path, { token, headers })
      expect(list.status()).toBe(200)
      const body = await readJsonSafe<{ items: { id: string }[] }>(list)
      expect(body?.items.map(({ id }) => id).sort()).toEqual(
        (allowed === null ? [connectionId, foreignId] : [connectionId]).sort(),
      )
      const scopedAll = await apiRequest(request, 'GET', `${path}?scope=organization`, { token, headers })
      expect(scopedAll.status()).toBe(400)
      const updateAll = await apiRequest(request, 'PUT', '/api/calendar_sync/connections', {
        token, headers, data: { id: foreignId, shareEventDetails: false },
      })
      expect(updateAll.status()).toBe(400)
      const homeHeaders = { Cookie: `om_selected_org=${home}` }
      const scoped = await apiRequest(request, 'GET', `${path}?scope=organization`, { token, headers: homeHeaders })
      expect(scoped.status()).toBe(200)
      const scopedBody = await readJsonSafe<{ items: unknown[] }>(scoped)
      expect(scopedBody?.items).toEqual([expect.objectContaining({ id: connectionId, inboundFailuresSinceFullSync: 1 })])
      const update = await apiRequest(request, 'PUT', '/api/calendar_sync/connections', {
        token, headers: homeHeaders, data: { id: foreignId, shareEventDetails: false },
      })
      expect(update.status()).toBe(404)
    }
  } finally {
    await withClient(async client => {
      await client.query('delete from integration_logs where scope_entity_id::text = any($1::text[]) and tenant_id = $2', [connections, tenantId])
      await client.query('delete from calendar_sync_connections where id = any($1::uuid[]) and tenant_id = $2', [connections, tenantId])
    })
    for (const userId of users) {
      await deleteUserAclInDb(userId)
      await deleteUserIfExists(request, admin, userId)
    }
    await deleteRoleIfExists(request, admin, roleId)
    for (const organizationId of organizations) await deleteOrganizationIfExists(request, admin, organizationId)
  }
})
