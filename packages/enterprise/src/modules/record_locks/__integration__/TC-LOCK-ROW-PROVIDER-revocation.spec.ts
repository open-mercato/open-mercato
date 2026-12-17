import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { createQueue } from '@open-mercato/queue'
import { eventScopeProvenanceVersion } from '@open-mercato/shared/lib/events/organization-scope'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createRoleFixture, createUserFixture, deleteRoleIfExists, deleteUserIfExists, setRoleAclFeatures } from '@open-mercato/core/helpers/integration/authFixtures'
import { createDealFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { getRecordLockSettings, saveRecordLockSettings } from './helpers/recordLocks'

export const integrationMeta = { dependsOnModules: ['record_locks', 'customers', 'notifications'] }

test('canonical row policy gates lock APIs and reauthorizes an already queued delivery after revocation', async ({ request, page }, testInfo) => {
  test.setTimeout(120_000)
  expect(process.env.OM_ENABLE_TEST_RECORD_ACCESS_FIXTURE).toBe('1')
  expect(process.env.DATABASE_URL, 'Use only the managed native environment').toBeTruthy()
  const adminToken = await getAuthToken(request, 'admin')
  const superToken = await getAuthToken(request, 'superadmin')
  const { tenantId, organizationId, userId: adminId } = getTokenScope(adminToken)
  const previousSettings = await getRecordLockSettings(request, superToken)
  const marker = randomUUID()
  const password = `QaLock!${randomUUID()}`
  const email = `qa-lock-raf-${marker}@example.test`
  let roleId: string | null = null
  let userId: string | null = null
  let visibleId: string | null = null
  let hiddenId: string | null = null
  let token: string | null = null
  let lockToken: string | null = null
  const queue = createQueue('events', 'local', { baseDir: process.env.QUEUE_BASE_DIR })
  try {
    await saveRecordLockSettings(request, superToken, { ...previousSettings, enabled: true, strategy: 'optimistic', enabledResources: ['*'] })
    roleId = await createRoleFixture(request, superToken, { tenantId, name: `RAF-GOVERNED-lock-${marker}` })
    await setRoleAclFeatures(request, superToken, {
      roleId, organizations: [organizationId],
      features: ['record_locks.view', 'customers.deals.view', 'notifications.view'],
    })
    userId = await createUserFixture(request, superToken, { email, password, organizationId, roles: [roleId] })
    token = await getAuthToken(request, email, password)
    visibleId = await createDealFixture(request, adminToken, { title: `Lock RAF visible ${marker}` })
    hiddenId = await createDealFixture(request, adminToken, { title: `Lock RAF hidden ${marker}`, ownerUserId: adminId })
    for (const [resourceId, expected] of [[visibleId, 200], [hiddenId, 404]] as const) {
      const detail = await apiRequest(request, 'GET', `/api/customers/deals/${resourceId}`, { token })
      expect(detail.status(), 'Canonical target read policy').toBe(expected)
      for (const operation of ['acquire', 'validate']) {
        const response = await apiRequest(request, 'POST', `/api/record_locks/${operation}`, {
          token, data: { resourceKind: 'customers.deal', resourceId },
        })
        const body = await readJsonSafe<{ code?: string; lock?: { token?: string } }>(response)
        expect(response.status(), `${operation} ${JSON.stringify(body)}`).toBe(expected)
        if (operation === 'acquire' && expected === 200) lockToken = body?.lock?.token ?? null
        if (expected === 404) expect(body?.code).toBe('record_not_found')
      }
    }
    await setAuthSessionCookies(page, token, { baseUrl: process.env.BASE_URL! })
    await page.goto(`/backend/customers/deals/${visibleId}`)
    await expect(page.getByText(`Lock RAF visible ${marker}`, { exact: true }).first()).toBeVisible()
    await page.screenshot({ path: testInfo.outputPath('row-provider-readable.png'), fullPage: true })
    const queuedAt = Date.now()
    await queue.enqueue({
      event: 'record_locks.incoming_changes.available',
      payload: {
        tenantId, organizationId, resourceKind: 'customers.deal', resourceId: visibleId,
        recipientUserIds: [userId, adminId], incomingActionLogId: marker, changedFields: 'Title',
      },
      options: { tenantId, organizationId }, scopeProvenance: eventScopeProvenanceVersion,
      targetSubscriberIds: ['record_locks:incoming-changes-notification'],
    }, { delayMs: 5_000 })
    await withClient(async (client) => {
      const changed = await client.query('update customer_deals set owner_user_id = $2, updated_at = now() where id = $1 and tenant_id = $3 and organization_id = $4',
        [visibleId, adminId, tenantId, organizationId])
      expect(changed.rowCount).toBe(1)
    })
    expect(Date.now() - queuedAt, 'Revoke before the queued job becomes eligible').toBeLessThan(5_000)
    const heartbeat = await apiRequest(request, 'POST', '/api/record_locks/heartbeat', {
      token, data: { resourceKind: 'customers.deal', resourceId: visibleId, token: lockToken },
    })
    expect(heartbeat.status()).toBe(200)
    expect(await readJsonSafe(heartbeat)).toMatchObject({ expiresAt: null })
    const denied = await apiRequest(request, 'POST', '/api/record_locks/validate', {
      token, data: { resourceKind: 'customers.deal', resourceId: visibleId },
    })
    expect(denied.status()).toBe(404)
    await expect.poll(async () => withClient(async (client) => {
      const result = await client.query<{ recipient_user_id: string }>('select recipient_user_id from notifications where tenant_id=$1 and source_entity_id=$2', [tenantId, marker])
      return result.rows.map((row) => row.recipient_user_id).sort()
    }), { timeout: 45_000, message: 'Actual queued worker delivers only to a currently readable recipient' }).toEqual([adminId])
    await drainIntegrationQueue('events')
    await page.goto(`/backend/customers/deals/${visibleId}`)
    await expect(page.getByText(`Lock RAF visible ${marker}`, { exact: true })).not.toBeVisible()
    await page.screenshot({ path: testInfo.outputPath('row-provider-revoked.png'), fullPage: true })
  } finally {
    await queue.close()
    if (token && visibleId && lockToken) await apiRequest(request, 'POST', '/api/record_locks/release', {
      token, data: { resourceKind: 'customers.deal', resourceId: visibleId, token: lockToken, reason: 'cancelled' },
    })
    await withClient((client) => client.query('delete from notifications where tenant_id=$1 and source_entity_id=$2', [tenantId, marker]))
    await deleteEntityIfExists(request, adminToken, '/api/customers/deals', hiddenId)
    await deleteEntityIfExists(request, adminToken, '/api/customers/deals', visibleId)
    await deleteUserIfExists(request, superToken, userId)
    await deleteRoleIfExists(request, superToken, roleId)
    await saveRecordLockSettings(request, superToken, previousSettings)
  }
})
