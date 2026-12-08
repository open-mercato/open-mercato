import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createOrganizationFixture, deleteOrganizationIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { cleanupRun, createRun, removeFixtures, waitForTerminal } from './helpers/dataExit'

export const integrationMeta = { dependsOnModules: ['dictionaries', 'notifications'] }

for (const crossTenant of [false, true]) {
  test(`TC-DATAEXIT-010: notifies the requester when the export targets another ${crossTenant ? 'tenant' : 'organization'}`, async ({ request }) => {
    const token = await getAuthToken(request, 'superadmin')
    const requester = getTokenScope(token)
    const cleanup: Array<() => Promise<unknown>> = []
    try {
      let tenantId = requester.tenantId
      if (crossTenant) {
        const created = await apiRequest(request, 'POST', '/api/directory/tenants', {
          token,
          data: { name: `QA Data Exit Notifications ${randomUUID()}` },
        })
        expect(created.status()).toBe(201)
        const body = await readJsonSafe<{ id?: string }>(created)
        const foreignTenantId = expectId(body?.id, 'Expected a target tenant')
        cleanup.unshift(async () => {
          const deleted = await apiRequest(request, 'DELETE', `/api/directory/tenants?id=${foreignTenantId}`, { token })
          expect(deleted.ok()).toBeTruthy()
        })
        tenantId = foreignTenantId
      }

      const organizationId = await createOrganizationFixture(request, token, {
        name: `QA Data Exit Notifications ${randomUUID()}`, tenantId,
      })
      cleanup.unshift(() => deleteOrganizationIfExists(request, token, organizationId))

      const created = await createRun(request, token, {
        tenantId, organizationId, moduleIds: ['dictionaries'], includeFiles: false,
      })
      const runId = expectId(created.body?.runId, 'Expected an export run')
      cleanup.unshift(() => withClient((client) => client.query(
        'delete from notifications where source_entity_type = $1 and source_entity_id = $2',
        ['data_exit:data_exit_run', runId],
      )))
      cleanup.unshift(() => cleanupRun(request, token, runId))
      expect(created.status).toBe(202)

      await drainIntegrationQueue('data-exit-run')
      expect((await waitForTerminal(request, token, runId)).run.status).toBe('completed')
      await drainIntegrationQueue('events')

      const notifications = await withClient((client) => client.query(
        `select type, tenant_id, organization_id, recipient_user_id from notifications
         where source_entity_type = $1 and source_entity_id = $2`,
        ['data_exit:data_exit_run', runId],
      ))
      expect(notifications.rows).toEqual([{
        type: 'data_exit.run.completed',
        tenant_id: requester.tenantId,
        organization_id: requester.organizationId || null,
        recipient_user_id: requester.userId,
      }])
    } finally {
      await removeFixtures(cleanup)
    }
  })
}
