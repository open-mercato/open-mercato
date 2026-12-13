import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

type StatusRow = {
  id: string
  message: string
  tenantId: string | null
  organizationId: string | null
  payload?: unknown
  stack?: string | null
  details?: unknown
}

type StatusBody = {
  errors?: StatusRow[]
  logs?: StatusRow[]
}

test.describe('TC-QIDX-12018: diagnostics of platform-wide indexer rows', () => {
  test('lists platform-wide rows to a tenant admin without payload, stack and details, and returns them to a superadmin', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const entityType = `qa:tenantless_diagnostics_${randomUUID()}`
    const errorId = randomUUID()
    const logId = randomUUID()
    const foreignTenantId = randomUUID()
    const foreignOrganizationId = randomUUID()
    const payload = { tenantId: foreignTenantId, organizationId: foreignOrganizationId, email: `qa-${randomUUID()}@example.com` }
    const stack = `QueryIndexScopeError: qa\n    at /srv/app/${randomUUID()}.js:1:1`
    const details = { tenantScopes: [foreignTenantId], scopes: [{ tenantId: foreignTenantId, organizationId: foreignOrganizationId }] }

    const readStatus = async (token: string, headers?: Record<string, string>) => {
      const response = await apiRequest(request, 'GET', '/api/query_index/status', { token, headers, timeout: 60_000 })
      expect(response.status(), 'query index status must respond with 200').toBe(200)
      const body = await readJsonSafe<StatusBody>(response)
      return {
        error: body?.errors?.find((row) => row.id === errorId),
        log: body?.logs?.find((row) => row.id === logId),
      }
    }

    try {
      await withClient(async (client) => {
        await client.query(
          `insert into indexer_error_logs
             (id, source, handler, entity_type, record_id, tenant_id, organization_id, payload, message, stack, occurred_at)
           values ($1, 'query_index', 'event:query_index.crud_bridge.upsert', $2, $3, null, null, $4::jsonb, 'qa platform-wide failure', $5, now() + interval '1 day')`,
          [errorId, entityType, randomUUID(), JSON.stringify(payload), stack],
        )
        await client.query(
          `insert into indexer_status_logs
             (id, source, handler, level, entity_type, record_id, tenant_id, organization_id, message, details, occurred_at)
           values ($1, 'query_index', 'event:query_index.reindex', 'info', $2, null, null, null, 'qa platform-wide reindex', $3::jsonb, now() + interval '1 day')`,
          [logId, entityType, JSON.stringify(details)],
        )
      })

      const asAdmin = await readStatus(adminToken, { Cookie: 'om_selected_org=__all__' })
      expect(asAdmin.error, 'a tenant admin still sees the platform-wide error row').toMatchObject({
        message: 'qa platform-wide failure',
        tenantId: null,
        organizationId: null,
        payload: null,
        stack: null,
      })
      expect(asAdmin.log, 'a tenant admin still sees the platform-wide status row').toMatchObject({
        message: 'qa platform-wide reindex',
        tenantId: null,
        details: null,
      })
      expect(JSON.stringify([asAdmin.error, asAdmin.log])).not.toContain(foreignTenantId)

      const asSuperadmin = await readStatus(superadminToken)
      expect(asSuperadmin.error).toMatchObject({ payload, stack })
      expect(asSuperadmin.log).toMatchObject({ details })
    } finally {
      await withClient(async (client) => {
        await client.query('delete from indexer_error_logs where entity_type = $1 and tenant_id is null', [entityType])
        await client.query('delete from indexer_status_logs where entity_type = $1 and tenant_id is null', [entityType])
      })
    }
  })
})
