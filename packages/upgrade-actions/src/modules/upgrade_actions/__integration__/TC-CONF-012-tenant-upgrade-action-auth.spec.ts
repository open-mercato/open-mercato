import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import { createOrganizationInDb, deleteOrganizationInDb, withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { withNextRuntime } from '@open-mercato/core/helpers/integration/nextRuntime'
import { createMinimalRoleUser } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { readJsonSafe as readResponseJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'

export const integrationMeta = {
  dependsOnModules: ['communication_channels', 'configs', 'directory', 'upgrade_actions'],
}

const ACTION_ID = 'communication_channels.purge-terminal-system-email-errors'

test('TC-CONF-012: organization-scoped admin cannot run tenant-wide terminal email cleanup over HTTP', async ({ request }) => {
  const actor = await createMinimalRoleUser(request, {
    label: 'upgrade-action-org-admin',
    features: ['configs.manage'],
    organizations: 'home',
  })
  const superadminToken = await getAuthToken(request, 'superadmin')
  let otherOrgId: string | null = null
  const deliveryIds: string[] = []
  const previousFlag = process.env.UPGRADE_ACTIONS_ENABLED

  try {
    otherOrgId = await createOrganizationInDb({
      name: `QA Upgrade Auth Other Org ${Date.now()}`,
      tenantId: actor.tenantId,
    })

    const fixtures = [
      { id: randomUUID(), organizationId: actor.homeOrgId, status: 'failed', lastError: 'org-home-sensitive' },
      { id: randomUUID(), organizationId: otherOrgId, status: 'failed', lastError: 'org-other-sensitive' },
      { id: randomUUID(), organizationId: null, status: 'sent', lastError: 'org-null-sensitive' },
      { id: randomUUID(), organizationId: actor.homeOrgId, status: 'pending', lastError: 'pending-retry-keep' },
    ]
    deliveryIds.push(...fixtures.map((row) => row.id))

    await withClient(async (client) => {
      for (const row of fixtures) {
        await client.query(
          `insert into system_email_deliveries (id, tenant_id, organization_id, status, last_error, recipient, from_address, created_at, updated_at)
           values ($1, $2, $3, $4, $5, 'fixture@example.com', 'noreply@example.com', now(), now())`,
          [row.id, actor.tenantId, row.organizationId, row.status, row.lastError],
        )
      }
      await client.query(
        'delete from upgrade_action_runs where tenant_id = $1 and action_id = $2',
        [actor.tenantId, ACTION_ID],
      )
    })

    await withNextRuntime(async () => {
      process.env.UPGRADE_ACTIONS_ENABLED = 'true'
      const [
        { bootstrapFromAppRoot },
        { runInOwnedRequestScope },
        route,
        { upgradeActions },
        { default: purgeAction },
      ] = await Promise.all([
        importFromAppRuntime<typeof import('@open-mercato/shared/lib/bootstrap/dynamicLoader')>('@open-mercato/shared/lib/bootstrap/dynamicLoader'),
        importFromAppRuntime<typeof import('@open-mercato/shared/lib/di/request-scope')>('@open-mercato/shared/lib/di/request-scope'),
        importFromAppRuntime<typeof import('../api/actions/route')>('@open-mercato/upgrade-actions/modules/upgrade_actions/api/actions/route'),
        importFromAppRuntime<typeof import('../lib/upgrade-actions')>('@open-mercato/upgrade-actions/modules/upgrade_actions/lib/upgrade-actions'),
        importFromAppRuntime<typeof import('@open-mercato/core/modules/communication_channels/upgrades/0.11.0-purge-terminal-system-email-errors')>(
          '@open-mercato/core/modules/communication_channels/upgrades/0.11.0-purge-terminal-system-email-errors',
        ),
      ])

      await bootstrapFromAppRoot(resolveAppRoot())
      const addedManually = !upgradeActions.some((entry) => entry.id === purgeAction.id)
      if (addedManually) upgradeActions.push(purgeAction)

      try {
        await runInOwnedRequestScope(async () => {
          const getResponse = await route.GET(
            new Request('http://integration.test/api/upgrade_actions/actions', {
              method: 'GET',
              headers: {
                authorization: `Bearer ${actor.token}`,
                cookie: `om_selected_org=${actor.homeOrgId}`,
              },
            }),
          )
          expect(getResponse.status).toBe(200)
          const listed = await readResponseJsonSafe<{ actions?: Array<{ id: string }> }>(getResponse)
          expect((listed?.actions ?? []).map((entry) => entry.id)).not.toContain(ACTION_ID)

          const denied = await route.POST(
            new Request('http://integration.test/api/upgrade_actions/actions', {
              method: 'POST',
              headers: {
                authorization: `Bearer ${actor.token}`,
                cookie: `om_selected_org=${actor.homeOrgId}`,
                'content-type': 'application/json',
              },
              body: JSON.stringify({ actionId: ACTION_ID }),
            }),
          )
          expect(denied.status).toBe(403)
          expect(await readResponseJsonSafe<{ code?: string }>(denied)).toMatchObject({
            code: 'UPGRADE_ACTION_TENANT_SCOPE_REQUIRED',
          })
        })

        await withClient(async (client) => {
          const rows = await client.query<{ id: string; last_error: string | null }>(
            'select id, last_error from system_email_deliveries where id = any($1::uuid[])',
            [deliveryIds],
          )
          for (const fixture of fixtures) {
            expect(rows.rows.find((row) => row.id === fixture.id)?.last_error).toBe(fixture.lastError)
          }
          const ledger = await client.query(
            'select id from upgrade_action_runs where tenant_id = $1 and action_id = $2',
            [actor.tenantId, ACTION_ID],
          )
          expect(ledger.rows).toHaveLength(0)
        })

        await runInOwnedRequestScope(async () => {
          const allowed = await route.POST(
            new Request('http://integration.test/api/upgrade_actions/actions', {
              method: 'POST',
              headers: {
                authorization: `Bearer ${superadminToken}`,
                cookie: `om_selected_tenant=${actor.tenantId}; om_selected_org=${actor.homeOrgId}`,
                'content-type': 'application/json',
              },
              body: JSON.stringify({ actionId: ACTION_ID }),
            }),
          )
          expect(allowed.status, await allowed.text()).toBe(200)
        })

        await withClient(async (client) => {
          const rows = await client.query<{ id: string; last_error: string | null }>(
            'select id, last_error from system_email_deliveries where id = any($1::uuid[])',
            [deliveryIds],
          )
          for (const fixture of fixtures) {
            const expected = fixture.status === 'pending' ? fixture.lastError : null
            expect(rows.rows.find((row) => row.id === fixture.id)?.last_error).toBe(expected)
          }
          const ledger = await client.query(
            'select id from upgrade_action_runs where tenant_id = $1 and action_id = $2',
            [actor.tenantId, ACTION_ID],
          )
          expect(ledger.rows).toHaveLength(1)
        })
      } finally {
        if (addedManually) {
          const index = upgradeActions.indexOf(purgeAction)
          if (index >= 0) upgradeActions.splice(index, 1)
        }
      }
    })
  } finally {
    if (previousFlag === undefined) delete process.env.UPGRADE_ACTIONS_ENABLED
    else process.env.UPGRADE_ACTIONS_ENABLED = previousFlag
    await withClient(async (client) => {
      if (deliveryIds.length > 0) {
        await client.query('delete from system_email_deliveries where id = any($1::uuid[])', [deliveryIds])
      }
      await client.query(
        'delete from upgrade_action_runs where tenant_id = $1 and action_id = $2',
        [actor.tenantId, ACTION_ID],
      )
    })
    await deleteOrganizationInDb(otherOrgId)
    await actor.cleanup()
  }
})
