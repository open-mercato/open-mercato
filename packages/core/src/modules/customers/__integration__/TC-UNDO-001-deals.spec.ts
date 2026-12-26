import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { createCompanyFixture, createDealFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  expectOperation,
  undoOk,
  runCrudUndoRoundTrip,
  skipIfUndoTestsDisabled,
} from '@open-mercato/core/helpers/integration/undoHarness'

/**
 * TC-UNDO-001 customers.deals (#2572).
 *
 * Drives the real command bus + undo/redo endpoints across create→undo (I3/I5),
 * update→undo→redo (I1/I6), and delete→undo (I2) for the deal aggregate. Deals are a
 * standalone root entity (no parent fixture required); the round trip reads each state
 * back through the deal detail endpoint.
 */
test.describe('TC-UNDO-001 customers.deals undo/redo', () => {
  test.beforeAll(() => {
    skipIfUndoTestsDisabled()
  })

  test('restores original deal dates and unchanged timeline links without overwriting subsequent note edits', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenContext(token)
    const companyId = await createCompanyFixture(request, token, `Undo links ${randomUUID()}`)
    const activityId = randomUUID()
    const commentIds: string[] = []
    let dealId: string | null = null
    const readComments = async () => {
      const response = await apiRequest(request, 'GET', `/api/customers/comments?entityId=${companyId}&fresh=${randomUUID()}`, { token })
      expect(response.status()).toBe(200)
      return (await readJsonSafe<{ items: Array<{ id: string; deal_id: string | null; body: string }> }>(response))!.items
    }
    const readDeal = async () => {
      const response = await apiRequest(request, 'GET', `/api/customers/deals/${dealId}`, { token })
      expect(response.status()).toBe(200)
      return (await readJsonSafe<{ deal: { createdAt: string; closedAt: string } }>(response))!.deal
    }
    const readLegacyLink = () => withClient(async (client) => (await client.query<{ deal_id: string | null }>(
      'select deal_id from customer_activities where id=$1 and tenant_id=$2 and organization_id=$3',
      [activityId, tenantId, organizationId],
    )).rows[0]?.deal_id)
    try {
      dealId = await createDealFixture(request, token, { title: `Undo dates ${randomUUID()}`, companyIds: [companyId], status: 'win' })
      const before = await readDeal()
      expect(before.closedAt).toBeTruthy()
      for (const body of ['Keep linked', 'Will be edited']) {
        const response = await apiRequest(request, 'POST', '/api/customers/comments', { token, data: { entityId: companyId, dealId, body } })
        expect(response.status()).toBe(201)
        commentIds.push(expectId((await readJsonSafe<{ id: string }>(response))?.id, 'comment'))
      }
      await withClient((client) => client.query(
        `insert into customer_activities (id, tenant_id, organization_id, entity_id, deal_id, activity_type, created_at, updated_at)
         values ($1, $2, $3, $4, $5, 'call', now(), now())`,
        [activityId, tenantId, organizationId, companyId, dealId],
      ))
      const removal = await apiRequest(request, 'DELETE', `/api/customers/deals?id=${dealId}`, { token })
      expect(removal.ok()).toBeTruthy()
      const operation = expectOperation(removal, 'delete deal and detach timeline')
      expect(await readLegacyLink()).toBeNull()
      expect((await readComments()).map((row) => row.deal_id)).toEqual([null, null])
      const edit = await apiRequest(request, 'PUT', '/api/customers/comments', { token, data: { id: commentIds[1], body: 'Edited later' } })
      expect(edit.ok()).toBeTruthy()
      await undoOk(request, token, operation.undoToken, 'restore deal and timeline')
      expect(await readDeal()).toMatchObject({ createdAt: before.createdAt, closedAt: before.closedAt })
      expect(await readLegacyLink()).toBe(dealId)
      expect(await readComments()).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: commentIds[0], deal_id: dealId }),
        expect.objectContaining({ id: commentIds[1], deal_id: null, body: 'Edited later' }),
      ]))
    } finally {
      await withClient((client) => client.query(
        'delete from customer_activities where id=$1 and tenant_id=$2 and organization_id=$3',
        [activityId, tenantId, organizationId],
      ))
      for (const id of commentIds) await deleteEntityIfExists(request, token, '/api/customers/comments', id)
      await deleteEntityIfExists(request, token, '/api/customers/deals', dealId)
      await deleteEntityIfExists(request, token, '/api/customers/companies', companyId)
    }
  })

  test('deals CRUD commands restore scalar state on undo/redo', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')

    await runCrudUndoRoundTrip(request, token, {
      label: 'customers.deals',
      collectionPath: '/api/customers/deals',
      readPath: (id) => `/api/customers/deals/${encodeURIComponent(id)}`,
      field: 'title',
      createPayload: (stamp) => ({
        title: `Undo Deal ${stamp}`,
      }),
      updatePayload: (id, stamp) => ({
        id,
        title: `Undo Deal Renamed ${stamp}`,
      }),
    })
  })
})
