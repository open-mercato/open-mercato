import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createOrganizationFixture, deleteOrganizationIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { CUSTOMER_GROUPS_EXPIRE_APPROVALS_QUEUE } from '../lib/queues'
import { createTenantFixture, deleteTenantIfExists } from './helpers'

export const integrationMeta = {
  dependsOnModules: ['configs', 'customer_groups', 'directory', 'scheduler', 'upgrade_actions'],
}

const ACTION_ID = 'customer_groups.register-approval-expiry-schedule'
const ACTIONS_PATH = '/api/upgrade_actions/actions'

test('TC-CGRP-039: an existing tenant gets one approval expiry schedule across organization upgrades', async ({ request }) => {
  const token = await getAuthToken(request, 'superadmin')
  const inventory = await apiRequest(request, 'GET', '/api/configs/modules', { token })
  expect(inventory.status()).toBe(200)
  const modules = (await readJsonSafe<{ modules: { id: string }[] }>(inventory))?.modules
  expect(Array.isArray(modules)).toBe(true)
  test.skip(!modules?.some(({ id }) => id === 'upgrade_actions'), 'Requires the opt-in upgrade_actions module.')

  const probe = await apiRequest(request, 'POST', ACTIONS_PATH, { token, data: { actionId: '' } })
  if (probe.status() === 403) {
    expect(await readJsonSafe(probe)).toMatchObject({ error: 'Upgrade actions are disabled' })
    test.skip(true, 'Requires the app server to run with UPGRADE_ACTIONS_ENABLED=true.')
  }
  expect(probe.status()).toBe(400)

  const tenantId = await createTenantFixture(request, token, `Approval expiry upgrade ${randomUUID()}`)
  const organizationIds: string[] = []
  const findSchedules = () => withClient(async (client) => {
    const result = await client.query<{ id: string }>(
      `select id, organization_id, scope_type, schedule_type, schedule_value, target_payload, is_enabled
       from scheduled_jobs where tenant_id = $1 and target_queue = $2 and deleted_at is null`,
      [tenantId, CUSTOMER_GROUPS_EXPIRE_APPROVALS_QUEUE],
    )
    return result.rows
  })

  try {
    for (const name of ['First organization', 'Second organization']) {
      organizationIds.push(await createOrganizationFixture(request, token, { name, tenantId }))
    }
    expect(await findSchedules()).toEqual([])

    for (const organizationId of organizationIds) {
      const headers = { Cookie: `om_selected_tenant=${tenantId}; om_selected_org=${organizationId}` }
      const response = await apiRequest(request, 'POST', ACTIONS_PATH, {
        token,
        headers,
        data: { actionId: ACTION_ID },
      })
      expect(response.status(), await response.text()).toBe(200)
      expect(await readJsonSafe(response)).toMatchObject({ status: 'completed' })
      expect(await findSchedules()).toEqual([expect.objectContaining({
        organization_id: null,
        scope_type: 'tenant',
        schedule_type: 'interval',
        schedule_value: '3600s',
        target_payload: { scope: { tenantId } },
        is_enabled: true,
      })])
    }
  } finally {
    try {
      await withClient(async (client) => {
        await client.query('delete from upgrade_action_runs where tenant_id = $1 and action_id = $2', [tenantId, ACTION_ID])
        await client.query('delete from scheduled_jobs where tenant_id = $1 and target_queue = $2', [tenantId, CUSTOMER_GROUPS_EXPIRE_APPROVALS_QUEUE])
      })
    } finally {
      for (const organizationId of organizationIds) await deleteOrganizationIfExists(request, token, organizationId)
      await deleteTenantIfExists(request, token, tenantId)
    }
  }
})
