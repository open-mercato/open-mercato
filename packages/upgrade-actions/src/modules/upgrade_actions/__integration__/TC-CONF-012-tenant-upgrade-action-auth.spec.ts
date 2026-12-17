import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { apiRequestWithSelectedOrg } from '@open-mercato/core/helpers/integration/authFixtures'
import { createOrganizationInDb, deleteOrganizationInDb, withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMinimalRoleUser } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { requireUpgradeActionsModule } from './helpers/requireUpgradeActionsModule'

export const integrationMeta = {
  dependsOnModules: ['communication_channels', 'configs', 'directory', 'upgrade_actions'],
}

const ACTION_ID = 'communication_channels.purge-terminal-system-email-errors'
const ACTIONS_PATH = '/api/upgrade_actions/actions'
const LEGACY_ACTIONS_PATH = '/api/configs/upgrade-actions'

async function upgradeActionsEnabled(request: APIRequestContext, token: string): Promise<boolean> {
  const probe = await apiRequest(request, 'POST', ACTIONS_PATH, { token, data: { actionId: '' } })
  expect([400, 403]).toContain(probe.status())
  return probe.status() === 400
}

type SavedLedgerRow = {
  id: string
  version: string
  action_id: string
  organization_id: string
  tenant_id: string
  completed_at: Date
  created_at: Date
}

test.describe('TC-CONF-012: tenant-scoped upgrade action HTTP authorization', () => {
  test.beforeEach(async ({ request }) => {
    await requireUpgradeActionsModule(request, await getAuthToken(request, 'superadmin'))
  })

  test('organization-scoped admin cannot list or run tenant-wide terminal email cleanup over HTTP', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    test.skip(!(await upgradeActionsEnabled(request, superadminToken)), 'Upgrade actions are disabled (UPGRADE_ACTIONS_ENABLED is off)')

    const actor = await createMinimalRoleUser(request, {
      label: 'upgrade-action-org-admin',
      features: ['configs.manage'],
      organizations: 'home',
    })
    let otherOrgId: string | null = null
    const deliveryIds: string[] = []
    let savedLedgerRows: SavedLedgerRow[] = []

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
        const existingLedger = await client.query<SavedLedgerRow>(
          `select id, version, action_id, organization_id, tenant_id, completed_at, created_at
           from upgrade_action_runs where tenant_id = $1 and action_id = $2`,
          [actor.tenantId, ACTION_ID],
        )
        savedLedgerRows = existingLedger.rows
        await client.query(
          'delete from upgrade_action_runs where tenant_id = $1 and action_id = $2',
          [actor.tenantId, ACTION_ID],
        )
      })

      for (const route of [ACTIONS_PATH, LEGACY_ACTIONS_PATH]) {
        const listResponse = await apiRequestWithSelectedOrg(request, 'GET', route, {
          token: actor.token,
          selectedOrgId: actor.homeOrgId,
        })
        expect(listResponse.status()).toBe(200)
        const listed = await readJsonSafe<{ actions?: Array<{ id: string }> }>(listResponse)
        expect((listed?.actions ?? []).map((entry) => entry.id)).not.toContain(ACTION_ID)

        const denied = await apiRequestWithSelectedOrg(request, 'POST', route, {
          token: actor.token,
          selectedOrgId: actor.homeOrgId,
          data: { actionId: ACTION_ID },
        })
        expect(denied.status()).toBe(403)
        expect(await readJsonSafe<{ code?: string }>(denied)).toMatchObject({
          code: 'UPGRADE_ACTION_TENANT_SCOPE_REQUIRED',
        })
      }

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

      const allowed = await apiRequestWithSelectedOrg(request, 'POST', ACTIONS_PATH, {
        token: superadminToken,
        selectedOrgId: actor.homeOrgId,
        data: { actionId: ACTION_ID },
      })
      expect(allowed.status(), await allowed.text()).toBe(200)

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
      await withClient(async (client) => {
        if (deliveryIds.length > 0) {
          await client.query('delete from system_email_deliveries where id = any($1::uuid[])', [deliveryIds])
        }
        await client.query(
          'delete from upgrade_action_runs where tenant_id = $1 and action_id = $2',
          [actor.tenantId, ACTION_ID],
        )
        for (const saved of savedLedgerRows) {
          await client.query(
            `insert into upgrade_action_runs (id, version, action_id, organization_id, tenant_id, completed_at, created_at)
             values ($1, $2, $3, $4, $5, $6, $7) on conflict do nothing`,
            [saved.id, saved.version, saved.action_id, saved.organization_id, saved.tenant_id, saved.completed_at, saved.created_at],
          )
        }
      })
      await deleteOrganizationInDb(otherOrgId)
      await actor.cleanup()
    }
  })
})
