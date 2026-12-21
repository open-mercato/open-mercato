import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createOrganizationFixture, deleteOrganizationIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { AVAILABILITY_EXPIRE_RESERVATIONS_QUEUE, AVAILABILITY_RECONCILE_RESERVATIONS_QUEUE } from '../lib/queues'

export const integrationMeta = {
  dependsOnModules: ['availability', 'configs', 'directory', 'scheduler', 'upgrade_actions'],
}

const ACTION_ID = 'availability.register-reservation-sweep-schedules'
const ACTIONS_PATH = '/api/upgrade_actions/actions'
const QUEUES = [AVAILABILITY_EXPIRE_RESERVATIONS_QUEUE, AVAILABILITY_RECONCILE_RESERVATIONS_QUEUE]

test('TC-AVAIL-008: an existing tenant gets one expiry and one drift schedule across organization upgrades', async ({ request }) => {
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

  const tenantResponse = await apiRequest(request, 'POST', '/api/directory/tenants', {
    token,
    data: { name: `Reservation sweep upgrade ${randomUUID()}` },
  })
  expect(tenantResponse.status(), await tenantResponse.text()).toBe(201)
  const tenantId = expectId((await readJsonSafe<{ id?: string }>(tenantResponse))?.id, 'tenant fixture should return an id')
  const organizationIds: string[] = []
  const findSchedules = () => withClient(async (client) => {
    const result = await client.query<{ target_queue: string }>(
      `select organization_id, scope_type, schedule_type, schedule_value, target_queue, target_payload, is_enabled
       from scheduled_jobs where tenant_id = $1 and target_queue = any($2) and deleted_at is null
       order by schedule_value`,
      [tenantId, QUEUES],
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
      const common = {
        organization_id: null,
        scope_type: 'tenant',
        schedule_type: 'interval',
        target_payload: { scope: { tenantId } },
        is_enabled: true,
      }
      expect(await findSchedules()).toEqual([
        expect.objectContaining({ ...common, schedule_value: '3600s', target_queue: AVAILABILITY_RECONCILE_RESERVATIONS_QUEUE }),
        expect.objectContaining({ ...common, schedule_value: '60s', target_queue: AVAILABILITY_EXPIRE_RESERVATIONS_QUEUE }),
      ])
    }
  } finally {
    try {
      await withClient(async (client) => {
        await client.query('delete from upgrade_action_runs where tenant_id = $1 and action_id = $2', [tenantId, ACTION_ID])
        await client.query('delete from scheduled_jobs where tenant_id = $1 and target_queue = any($2)', [tenantId, QUEUES])
      })
    } finally {
      for (const organizationId of organizationIds) await deleteOrganizationIfExists(request, token, organizationId)
      await apiRequest(request, 'DELETE', `/api/directory/tenants?id=${encodeURIComponent(tenantId)}`, { token }).catch(() => undefined)
    }
  }
})
