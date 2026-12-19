import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createOrganizationFixture, deleteOrganizationIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { CUSTOMER_GROUPS_CREDIT_EXPOSURE_AUDIT_QUEUE } from '../lib/queues'
import { createTenantFixture, deleteTenantIfExists } from './helpers'

export const integrationMeta = {
  dependsOnModules: ['configs', 'customer_groups', 'directory', 'scheduler', 'upgrade_actions'],
}

const ACTION_ID = 'customer_groups.register-credit-exposure-audit-schedule'
const ACTIONS_PATH = '/api/upgrade_actions/actions'

type ScheduleRow = {
  id: string
  organization_id: string | null
  scope_type: string
  schedule_type: string
  schedule_value: string
  target_payload: unknown
  is_enabled: boolean
}

test('TC-CGRP-040: every organization gets one credit exposure audit schedule, new or upgraded', async ({ request }) => {
  // onOrganizationCreated runs in a persistent subscriber; on a cold app the event worker
  // can take a while to pick it up.
  test.setTimeout(180_000)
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

  const tenantId = await createTenantFixture(request, token, `Credit exposure audit upgrade ${randomUUID()}`)
  const organizationIds: string[] = []
  const findSchedules = (organizationId: string) => withClient(async (client) => {
    const result = await client.query<ScheduleRow>(
      `select id, organization_id, scope_type, schedule_type, schedule_value, target_payload, is_enabled
       from scheduled_jobs
       where tenant_id = $1 and organization_id = $2 and target_queue = $3 and deleted_at is null`,
      [tenantId, organizationId, CUSTOMER_GROUPS_CREDIT_EXPOSURE_AUDIT_QUEUE],
    )
    return result.rows
  })
  const expectedSchedule = (organizationId: string) => expect.objectContaining({
    organization_id: organizationId,
    scope_type: 'organization',
    schedule_type: 'cron',
    schedule_value: '0 3 * * *',
    target_payload: { scope: { tenantId, organizationId } },
    is_enabled: true,
  })

  try {
    for (const name of ['First organization', 'Second organization']) {
      organizationIds.push(await createOrganizationFixture(request, token, { name, tenantId }))
    }
    for (const organizationId of organizationIds) {
      await expect
        .poll(async () => (await findSchedules(organizationId)).length, {
          message: 'a new organization gets its audit schedule from onOrganizationCreated',
          timeout: 120_000,
        })
        .toBe(1)
      expect(await findSchedules(organizationId)).toEqual([expectedSchedule(organizationId)])
    }

    await withClient(async (client) => {
      await client.query(
        'delete from scheduled_jobs where tenant_id = $1 and target_queue = $2',
        [tenantId, CUSTOMER_GROUPS_CREDIT_EXPOSURE_AUDIT_QUEUE],
      )
    })

    for (const organizationId of organizationIds) {
      const headers = { Cookie: `om_selected_tenant=${tenantId}; om_selected_org=${organizationId}` }
      const response = await apiRequest(request, 'POST', ACTIONS_PATH, { token, headers, data: { actionId: ACTION_ID } })
      expect(response.status(), await response.text()).toBe(200)
      expect(await readJsonSafe(response)).toMatchObject({ status: 'completed' })
    }
    for (const organizationId of organizationIds) {
      expect(await findSchedules(organizationId)).toEqual([expectedSchedule(organizationId)])
    }
  } finally {
    try {
      await withClient(async (client) => {
        await client.query('delete from upgrade_action_runs where tenant_id = $1 and action_id = $2', [tenantId, ACTION_ID])
        await client.query('delete from scheduled_jobs where tenant_id = $1', [tenantId])
      })
    } finally {
      for (const organizationId of organizationIds) await deleteOrganizationIfExists(request, token, organizationId)
      await deleteTenantIfExists(request, token, tenantId)
    }
  }
})
