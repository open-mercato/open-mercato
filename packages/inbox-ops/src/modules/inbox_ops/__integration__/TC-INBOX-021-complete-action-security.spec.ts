import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'
import {
  createMinimalRoleUser,
  createMultiOrgAdmin,
  type ScopedActor,
} from '@open-mercato/core/helpers/integration/scopedActorFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'inbox_ops', 'sales'],
}

/**
 * TC-INBOX-021: Completing an inbox action enforces target permissions, blocking
 * error checks, expected entity type, and tenant/organization linked-record scope.
 *
 * Covers issue #13988:
 * - Missing target permission (403) on both reserve and direct completion
 * - Unresolved blocking error discrepancy (422) on direct completion
 * - Mismatched createdEntityType (400), unknown UUID (404), and foreign-org
 *   record ID (404) refused even when caller has target permission
 * - Valid completion with a real linked sales_order in the caller's selected
 *   organization (200) and idempotent replay
 */

type Scope = { tenantId: string; organizationId: string }

type Fixture = {
  emailId: string
  proposalId: string
  actionId: string
  discrepancyId?: string
  updatedAtIso: string
}

async function seedOrderAction(scope: Scope, options?: { withBlockingError?: boolean }): Promise<Fixture> {
  const emailId = randomUUID()
  const proposalId = randomUUID()
  const actionId = randomUUID()
  const discrepancyId = options?.withBlockingError ? randomUUID() : undefined

  const updatedAtIso = await withClient(async (client) => {
    await client.query(
      `insert into inbox_emails
         (id, forwarded_by_address, to_address, subject, received_at, status, is_active, organization_id, tenant_id, created_at, updated_at)
       values ($1, 'sender@example.test', 'inbox@example.test', 'TC-INBOX-021 fixture', now(), 'processed', true, $2, $3, now(), now())`,
      [emailId, scope.organizationId, scope.tenantId],
    )
    await client.query(
      `insert into inbox_proposals
         (id, inbox_email_id, summary, participants, confidence, status, possibly_incomplete, is_active, organization_id, tenant_id, created_at, updated_at)
       values ($1, $2, 'TC-INBOX-021 proposal', '[]'::jsonb, 0.95, 'pending', false, true, $3, $4, now(), now())`,
      [proposalId, emailId, scope.organizationId, scope.tenantId],
    )
    const inserted = await client.query<{ updated_at: Date }>(
      `insert into inbox_proposal_actions
         (id, proposal_id, sort_order, action_type, description, payload, status, confidence, is_active, organization_id, tenant_id, created_at, updated_at)
       values ($1, $2, 0, 'create_order', 'TC-INBOX-021 action', '{}'::jsonb, 'pending', 0.90, true, $3, $4, now(), now())
       returning updated_at`,
      [actionId, proposalId, scope.organizationId, scope.tenantId],
    )
    if (discrepancyId) {
      await client.query(
        `insert into inbox_discrepancies
           (id, proposal_id, action_id, type, severity, description, resolved, organization_id, tenant_id, created_at, updated_at)
         values ($1, $2, $3, 'duplicate_order', 'error', 'Duplicate order detected', false, $4, $5, now(), now())`,
        [discrepancyId, proposalId, actionId, scope.organizationId, scope.tenantId],
      )
    }
    return new Date(inserted.rows[0].updated_at).toISOString()
  })

  return { emailId, proposalId, actionId, discrepancyId, updatedAtIso }
}

async function deleteFixtures(fixtures: Fixture[]): Promise<void> {
  if (fixtures.length === 0) return
  const actionIds = fixtures.map((item) => item.actionId)
  await withClient(async (client) => {
    await client.query(
      'delete from action_logs where resource_kind = $1 and resource_id = any($2::text[])',
      ['inbox_ops.create_order', actionIds],
    )
    await client.query('delete from inbox_discrepancies where action_id = any($1::uuid[])', [actionIds])
    await client.query('delete from inbox_proposal_actions where id = any($1::uuid[])', [actionIds])
    await client.query('delete from inbox_proposals where id = any($1::uuid[])', [fixtures.map((item) => item.proposalId)])
    await client.query('delete from inbox_emails where id = any($1::uuid[])', [fixtures.map((item) => item.emailId)])
  })
}

async function readActionState(actionId: string): Promise<{ status: string; created_entity_id: string | null; created_entity_type: string | null }> {
  return withClient(async (client) => {
    const result = await client.query<{ status: string; created_entity_id: string | null; created_entity_type: string | null }>(
      'select status, created_entity_id, created_entity_type from inbox_proposal_actions where id = $1',
      [actionId],
    )
    return result.rows[0]
  })
}

async function readDiscrepancyResolved(discrepancyId: string): Promise<boolean> {
  return withClient(async (client) => {
    const result = await client.query<{ resolved: boolean }>(
      'select resolved from inbox_discrepancies where id = $1',
      [discrepancyId],
    )
    return result.rows[0]?.resolved ?? false
  })
}

async function createScopedOrder(
  request: APIRequestContext,
  token: string,
  headers?: Record<string, string>,
): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/sales/orders', {
    token,
    headers,
    retryTransport: false,
    data: {
      currencyCode: 'USD',
      lines: [
        {
          currencyCode: 'USD',
          quantity: 1,
          name: `TC-INBOX-021 line ${Date.now()}`,
          unitPriceNet: 10,
          unitPriceGross: 10,
        },
      ],
    },
  })
  const text = await response.text()
  expect(response.ok(), `POST /api/sales/orders failed: ${response.status()} ${text.slice(0, 400)}`).toBe(true)
  const parsed = JSON.parse(text) as { id?: string; orderId?: string }
  return expectId(parsed.id ?? parsed.orderId, 'created sales order id')
}

function completePath(fixture: Fixture): string {
  return `/api/inbox_ops/proposals/${fixture.proposalId}/actions/${fixture.actionId}/complete`
}

test.describe('TC-INBOX-021: action completion security guards', () => {
  let inboxOnlyActor: ScopedActor | null = null
  let salesActor: ScopedActor | null = null
  const fixtures: Fixture[] = []
  const createdOrders: Array<{ id: string; token: string; headers?: Record<string, string> }> = []

  test.beforeAll(async ({ request }) => {
    test.setTimeout(90_000)
    inboxOnlyActor = await createMinimalRoleUser(request, {
      label: 'inbox-complete-no-sales',
      features: ['inbox_ops.proposals.view', 'inbox_ops.proposals.manage'],
    })
    salesActor = await createMultiOrgAdmin(request, {
      label: 'inbox-complete-multi-org',
      features: [
        'inbox_ops.proposals.view',
        'inbox_ops.proposals.manage',
        'sales.orders.view',
        'sales.orders.manage',
      ],
    })
  })

  test.afterAll(async ({ request }) => {
    for (const order of createdOrders) {
      if (order.headers) {
        try {
          await apiRequest(request, 'DELETE', `/api/sales/orders?id=${encodeURIComponent(order.id)}`, {
            token: order.token,
            headers: order.headers,
          })
        } catch {
          // best-effort cleanup
        }
      } else {
        await deleteSalesEntityIfExists(request, order.token, '/api/sales/orders', order.id)
      }
    }
    await deleteFixtures(fixtures)
    await salesActor?.cleanup()
    await inboxOnlyActor?.cleanup()
  })

  test('refuses direct completion with 403 when target action permission is missing', async ({ request }) => {
    const actor = inboxOnlyActor!
    const manager = salesActor!
    const fixture = await seedOrderAction(
      { tenantId: actor.tenantId, organizationId: actor.homeOrgId },
      { withBlockingError: true },
    )
    fixtures.push(fixture)

    const realHomeOrderId = await createScopedOrder(request, manager.token)
    createdOrders.push({ id: realHomeOrderId, token: manager.token })

    const reserveRes = await apiRequest(request, 'PATCH', completePath(fixture), {
      token: actor.token,
      data: {
        operation: 'reserve',
        reservationId: randomUUID(),
        expectedUpdatedAt: fixture.updatedAtIso,
      },
    })
    expect(reserveRes.status()).toBe(403)

    const directRandomRes = await apiRequest(request, 'PATCH', completePath(fixture), {
      token: actor.token,
      data: {
        createdEntityId: randomUUID(),
        createdEntityType: 'sales_order',
      },
    })
    expect(directRandomRes.status()).toBe(403)

    const directRealRes = await apiRequest(request, 'PATCH', completePath(fixture), {
      token: actor.token,
      data: {
        createdEntityId: realHomeOrderId,
        createdEntityType: 'sales_order',
      },
    })
    expect(directRealRes.status()).toBe(403)

    const stored = await readActionState(fixture.actionId)
    expect(stored.status).toBe('pending')
    expect(stored.created_entity_id).toBeNull()
    expect(await readDiscrepancyResolved(fixture.discrepancyId!)).toBe(false)
  })

  test('refuses direct completion with 422 when an unresolved blocking error exists', async ({ request }) => {
    const actor = salesActor!
    const selectedOrgId = actor.otherOrgId!
    const fixture = await seedOrderAction(
      { tenantId: actor.tenantId, organizationId: selectedOrgId },
      { withBlockingError: true },
    )
    fixtures.push(fixture)

    const orderId = await createScopedOrder(request, actor.token, actor.selectedOrgHeaders)
    createdOrders.push({ id: orderId, token: actor.token, headers: actor.selectedOrgHeaders })

    const response = await apiRequest(request, 'PATCH', completePath(fixture), {
      token: actor.token,
      headers: actor.selectedOrgHeaders,
      data: {
        createdEntityId: orderId,
        createdEntityType: 'sales_order',
      },
    })
    expect(response.status()).toBe(422)

    const stored = await readActionState(fixture.actionId)
    expect(stored.status).toBe('pending')
    expect(stored.created_entity_id).toBeNull()
    expect(await readDiscrepancyResolved(fixture.discrepancyId!)).toBe(false)
  })

  test('refuses wrong type, unknown ID, and foreign-org ID, and accepts a real scoped record', async ({ request }) => {
    const actor = salesActor!
    const selectedOrgId = actor.otherOrgId!
    const fixture = await seedOrderAction({ tenantId: actor.tenantId, organizationId: selectedOrgId })
    fixtures.push(fixture)

    const homeOrgOrderId = await createScopedOrder(request, actor.token)
    createdOrders.push({ id: homeOrgOrderId, token: actor.token })

    const selectedOrgOrderId = await createScopedOrder(request, actor.token, actor.selectedOrgHeaders)
    createdOrders.push({ id: selectedOrgOrderId, token: actor.token, headers: actor.selectedOrgHeaders })

    const wrongTypeRes = await apiRequest(request, 'PATCH', completePath(fixture), {
      token: actor.token,
      headers: actor.selectedOrgHeaders,
      data: {
        createdEntityId: selectedOrgOrderId,
        createdEntityType: 'catalog_product',
      },
    })
    expect(wrongTypeRes.status()).toBe(400)

    const unknownIdRes = await apiRequest(request, 'PATCH', completePath(fixture), {
      token: actor.token,
      headers: actor.selectedOrgHeaders,
      data: {
        createdEntityId: randomUUID(),
        createdEntityType: 'sales_order',
      },
    })
    expect(unknownIdRes.status()).toBe(404)

    const foreignOrgRes = await apiRequest(request, 'PATCH', completePath(fixture), {
      token: actor.token,
      headers: actor.selectedOrgHeaders,
      data: {
        createdEntityId: homeOrgOrderId,
        createdEntityType: 'sales_order',
      },
    })
    expect(foreignOrgRes.status()).toBe(404)

    const beforeValid = await readActionState(fixture.actionId)
    expect(beforeValid.status).toBe('pending')
    expect(beforeValid.created_entity_id).toBeNull()

    const validRes = await apiRequest(request, 'PATCH', completePath(fixture), {
      token: actor.token,
      headers: actor.selectedOrgHeaders,
      data: {
        createdEntityId: selectedOrgOrderId,
        createdEntityType: 'sales_order',
      },
    })
    expect(validRes.status()).toBe(200)
    const body = await readJsonSafe<{
      ok?: boolean
      action?: { status?: string; createdEntityId?: string; createdEntityType?: string }
    }>(validRes)
    expect(body?.ok).toBe(true)
    expect(body?.action?.status).toBe('executed')
    expect(body?.action?.createdEntityId).toBe(selectedOrgOrderId)
    expect(body?.action?.createdEntityType).toBe('sales_order')

    const afterValid = await readActionState(fixture.actionId)
    expect(afterValid.status).toBe('executed')
    expect(afterValid.created_entity_id).toBe(selectedOrgOrderId)
    expect(afterValid.created_entity_type).toBe('sales_order')

    const replayRes = await apiRequest(request, 'PATCH', completePath(fixture), {
      token: actor.token,
      headers: actor.selectedOrgHeaders,
      data: {
        createdEntityId: selectedOrgOrderId,
        createdEntityType: 'sales_order',
      },
    })
    expect(replayRes.status()).toBe(200)
  })
})
