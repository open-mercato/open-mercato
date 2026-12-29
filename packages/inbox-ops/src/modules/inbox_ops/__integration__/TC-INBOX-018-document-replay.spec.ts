import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'

test('TC-INBOX-018: retry after a Sales commit links the one recorded order', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const { organizationId, tenantId } = getTokenContext(token)
  const emailId = randomUUID()
  const proposalId = randomUUID()
  const actionId = randomUUID()
  const creationKey = `inbox-ops:${actionId}`
  const scope = [organizationId, tenantId]
  const orderIds = new Set<string>()
  await withClient(async (client) => {
    try {
      const channels = await client.query<{ id: string }>(
        `select id from sales_channels where organization_id = $1 and tenant_id = $2 and deleted_at is null
         and (metadata ->> 'quotesRequired') is distinct from 'true' order by name limit 1`, scope,
      )
      const channelId = expectId(channels.rows[0]?.id, 'order channel')
      await client.query(
        `insert into inbox_emails
           (organization_id, tenant_id, id, forwarded_by_address, to_address, subject, received_at, status, created_at, updated_at)
         values ($1, $2, $3, 'sender@example.test', 'inbox@example.test', 'Retry', now(), 'processed', now(), now())`,
        [...scope, emailId],
      )
      await client.query(
        `insert into inbox_proposals
           (organization_id, tenant_id, id, inbox_email_id, summary, participants, confidence, created_at, updated_at)
         values ($1, $2, $3, $4, 'Retry', '[]', 0.95, now(), now())`,
        [...scope, proposalId, emailId],
      )
      const payload = {
        customerName: 'Test customer', channelId, currencyCode: 'USD', customerReference: actionId,
        lineItems: [{ productName: 'Test service', quantity: '1', unitPrice: '10' }],
      }
      await client.query(
        `insert into inbox_proposal_actions
           (organization_id, tenant_id, id, proposal_id, sort_order, action_type, description, payload, confidence, status, created_at, updated_at)
         values ($1, $2, $3, $4, 0, 'create_order', 'Order', $5, 0.95, 'processing', now(), now() - interval '1 hour')`,
        [...scope, actionId, proposalId, payload],
      )
      // Simulate process loss immediately after Sales commits, before Inbox records the result.
      const saved = await apiRequest(request, 'POST', '/api/sales/orders', {
        token, data: {
          creationKey, channelId, currencyCode: 'USD', customerReference: actionId,
          lines: [{ name: 'Test service', quantity: 1, currencyCode: 'USD', unitPriceNet: 10, unitPriceGross: 10 }],
        },
      })
      expect(saved.status()).toBe(201)
      const id = expectId((await readJsonSafe<{ id: string }>(saved))?.id, 'created order')
      orderIds.add(id)
      const path = `/api/inbox_ops/proposals/${proposalId}/actions/${actionId}/accept`
      const retry = await apiRequest(request, 'POST', path, { token })
      expect(retry.status()).toBe(200)
      const orders = await client.query<{ id: string }>(
        'select id from sales_orders where organization_id = $1 and tenant_id = $2 and customer_reference = $3',
        [...scope, actionId],
      )
      for (const row of orders.rows) orderIds.add(row.id)
      expect(orders.rows).toEqual([{ id }])
      expect(await readJsonSafe(retry)).toMatchObject({ action: { status: 'executed', createdEntityId: id } })
      expect((await apiRequest(request, 'POST', path, { token })).status()).toBe(409)
    } finally {
      for (const id of orderIds) await deleteSalesEntityIfExists(request, token, '/api/sales/orders', id)
      await client.query('delete from inbox_proposal_actions where organization_id = $1 and tenant_id = $2 and id = $3', [...scope, actionId])
      await client.query('delete from inbox_proposals where organization_id = $1 and tenant_id = $2 and id = $3', [...scope, proposalId])
      await client.query('delete from inbox_emails where organization_id = $1 and tenant_id = $2 and id = $3', [...scope, emailId])
    }
  })
})
