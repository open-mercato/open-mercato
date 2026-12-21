import { expect, test } from '@playwright/test'
import { Pool } from 'pg'
import { createSalesOrderFixture, deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'
import { COVERAGE_ORG_PLACEHOLDER } from '@open-mercato/core/modules/query_index/lib/coverage'
import { startRlsLiveRuntime } from './helpers/liveRuntime'

test('TC-RLS-006: an order workflow advances and projection and access-log writes persist with FORCE RLS', async ({ browser }, testInfo) => {
  test.setTimeout(180_000)
  const runtime = await startRlsLiveRuntime({ poolMax: 5 })
  const admin = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 })
  const actor = runtime.selectedAdmin
  const context = await browser.newContext({ baseURL: runtime.baseUrl, locale: 'en-US' })
  let orderId: string | undefined
  try {
    await context.addCookies([
      { name: 'auth_token', value: actor.token, url: runtime.baseUrl },
      { name: 'om_selected_tenant', value: actor.tenantId, url: runtime.baseUrl },
      { name: 'om_selected_org', value: actor.orgId, url: runtime.baseUrl },
    ])
    const people = await context.request.get(`/api/customers/people?ids=${runtime.first.customerId}`)
    expect(people.status()).toBe(200)
    expect(await people.json()).toMatchObject({ items: [expect.objectContaining({ id: runtime.first.customerId })] })
    const access = await admin.query(
      'select tenant_id, organization_id from access_logs where actor_user_id=$1 and resource_id=$2',
      [actor.userId, runtime.first.customerId],
    )
    expect(access.rows).toEqual([expect.objectContaining({ tenant_id: actor.tenantId, organization_id: actor.orgId })])

    orderId = await createSalesOrderFixture(context.request, actor.token)
    const readWorkflow = async () => (await admin.query(
      "select id, status, current_step_id from workflow_instances where tenant_id=$1 and organization_id=$2 and workflow_id='sales.order-approval' and context->>'orderId'=$3",
      [actor.tenantId, actor.orgId, orderId],
    )).rows
    await expect.poll(readWorkflow, { timeout: 40_000 }).toEqual([
      { id: expect.any(String), status: 'PAUSED', current_step_id: 'pending_approval' },
    ])
    const [workflow] = await readWorkflow()
    const page = await context.newPage()
    await page.goto(`/backend/instances/${workflow.id}`)
    await expect(page.getByText('pending_approval', { exact: true }).first()).toBeVisible()
    await expect(page.getByText('Paused', { exact: true }).first()).toBeVisible()
    await testInfo.attach('rls-order-workflow-paused.png', {
      body: await page.screenshot({ fullPage: true }),
      contentType: 'image/png',
    })
    await expect.poll(async () => (await admin.query(
      "select organization_id, base_count, indexed_count from entity_index_coverage where tenant_id=$1 and entity_type='sales:sales_order' and not with_deleted",
      [actor.tenantId],
    )).rows).toContainEqual({ organization_id: COVERAGE_ORG_PLACEHOLDER, base_count: 1, indexed_count: 1 })
    expect(await runtime.serverLog()).not.toContain('Tenant boundary invocation has completed')
  } catch (error) {
    await testInfo.attach('restricted-server-log', { body: await runtime.serverLog(), contentType: 'text/plain' })
    throw error
  } finally {
    try {
      if (orderId) await deleteSalesEntityIfExists(context.request, actor.token, '/api/sales/orders', orderId)
      await admin.query('delete from access_logs where tenant_id=$1', [actor.tenantId])
      await admin.query('delete from entity_index_coverage where tenant_id=$1', [actor.tenantId])
      await admin.query('delete from workflow_events where tenant_id=$1', [actor.tenantId])
      await admin.query('delete from workflow_instances where tenant_id=$1', [actor.tenantId])
    } finally {
      try { await context.close(); await admin.end() } finally { await runtime.stop() }
    }
  }
})
