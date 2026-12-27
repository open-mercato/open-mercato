import { randomUUID } from 'node:crypto'
import type { APIRequestContext } from '@playwright/test'
import { withClient } from '@open-mercato/core/modules/core/__integration__/helpers/dbFixtures'
import { deleteEntityIfExists } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'

type Scope = { tenantId: string; organizationId: string }
export type ContactActionFixture = { emailId: string; proposalId: string; actionId: string; updatedAt: string }

export async function seedContactAction(scope: Scope, payload: Record<string, unknown>): Promise<ContactActionFixture> {
  const fixture = { emailId: randomUUID(), proposalId: randomUUID(), actionId: randomUUID() }
  return withClient(async (client) => {
    await client.query('begin')
    await client.query(
      `insert into inbox_emails
         (id, forwarded_by_address, to_address, subject, received_at, status, is_active, organization_id, tenant_id, created_at, updated_at)
       values ($1, 'sender@example.test', 'inbox@example.test', 'Inbox contact fixture', now(), 'processed', true, $2, $3, now(), now())`,
      [fixture.emailId, scope.organizationId, scope.tenantId],
    )
    await client.query(
      `insert into inbox_proposals
         (id, inbox_email_id, summary, participants, confidence, status, possibly_incomplete, is_active, organization_id, tenant_id, created_at, updated_at)
       values ($1, $2, 'Inbox contact proposal', '[]'::jsonb, 0.95, 'pending', false, true, $3, $4, now(), now())`,
      [fixture.proposalId, fixture.emailId, scope.organizationId, scope.tenantId],
    )
    const action = await client.query<{ updated_at: Date }>(
      `insert into inbox_proposal_actions
         (id, proposal_id, sort_order, action_type, description, payload, status, confidence, is_active, organization_id, tenant_id, created_at, updated_at)
       values ($1, $2, 0, 'create_contact', 'Inbox contact action', $3::jsonb, 'pending', 0.90, true, $4, $5, now(),
               date_trunc('milliseconds', now()) + interval '123 microseconds')
       returning updated_at`,
      [fixture.actionId, fixture.proposalId, JSON.stringify(payload), scope.organizationId, scope.tenantId],
    )
    await client.query('commit')
    return { ...fixture, updatedAt: action.rows[0].updated_at.toISOString() }
  })
}

export async function deleteContactActionFixtures(request: APIRequestContext, token: string, fixtures: ContactActionFixture[]): Promise<void> {
  if (fixtures.length === 0) return
  const actionIds = fixtures.map((item) => item.actionId)
  const createdEntities = await withClient(async (client) => {
    const result = await client.query<{ created_entity_id: string; created_entity_type: string | null }>(
      `select created_entity_id, created_entity_type from inbox_proposal_actions
        where id = any($1::uuid[]) and created_entity_id is not null`,
      [actionIds],
    )
    return result.rows
  })
  for (const entity of createdEntities) {
    const path = entity.created_entity_type === 'customer_company' ? '/api/customers/companies' : '/api/customers/people'
    await deleteEntityIfExists(request, token, path, entity.created_entity_id)
  }
  await withClient(async (client) => {
    await client.query('delete from inbox_discrepancies where action_id = any($1::uuid[])', [actionIds])
    await client.query('delete from inbox_proposal_actions where id = any($1::uuid[])', [actionIds])
    await client.query('delete from inbox_proposals where id = any($1::uuid[])', [fixtures.map((item) => item.proposalId)])
    await client.query('delete from inbox_emails where id = any($1::uuid[])', [fixtures.map((item) => item.emailId)])
  })
}
