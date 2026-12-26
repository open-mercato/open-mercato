import { randomUUID } from 'node:crypto'
import { test, expect, type APIRequestContext } from '@playwright/test'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { getAuthToken, apiRequest } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { withClient } from '@open-mercato/core/modules/core/__integration__/helpers/dbFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/modules/core/__integration__/helpers/generalFixtures'
import { deleteEntityIfExists } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/modules/core/__integration__/helpers/authFixtures'
import { fetchProposalDetail } from '@open-mercato/core/modules/core/__integration__/helpers/inboxFixtures'

/**
 * TC-INBOX-017: create_contact execution permissions follow the normalized contact type.
 *
 * A create_contact action whose contact type is stored as "Company" (as an LLM may
 * write it) executes as a company, so accepting it requires `customers.companies.manage`:
 * a user who can only manage people gets 403 and the action stays pending, while a user
 * with company access executes it and creates a company. An edit that sets the type to
 * "Company" stores `company` and is gated the same way. The stored action version
 * includes microseconds beyond the millisecond precision of the review token.
 */

type Scope = { tenantId: string; organizationId: string }

type Fixture = { emailId: string; proposalId: string; actionId: string; updatedAt: string }

type StoredAction = { status: string; created_entity_id: string | null; created_entity_type: string | null }

async function seedContactAction(scope: Scope, payload: Record<string, unknown>): Promise<Fixture> {
  const fixture = { emailId: randomUUID(), proposalId: randomUUID(), actionId: randomUUID() }
  return withClient(async (client) => {
    await client.query(
      `insert into inbox_emails
         (id, forwarded_by_address, to_address, subject, received_at, status, is_active, organization_id, tenant_id, created_at, updated_at)
       values ($1, 'sender@example.test', 'inbox@example.test', 'TC-INBOX-017 fixture', now(), 'processed', true, $2, $3, now(), now())`,
      [fixture.emailId, scope.organizationId, scope.tenantId],
    )
    await client.query(
      `insert into inbox_proposals
         (id, inbox_email_id, summary, participants, confidence, status, possibly_incomplete, is_active, organization_id, tenant_id, created_at, updated_at)
       values ($1, $2, 'TC-INBOX-017 proposal', '[]'::jsonb, 0.95, 'pending', false, true, $3, $4, now(), now())`,
      [fixture.proposalId, fixture.emailId, scope.organizationId, scope.tenantId],
    )
    const action = await client.query<{ updated_at: Date }>(
      `insert into inbox_proposal_actions
         (id, proposal_id, sort_order, action_type, description, payload, status, confidence, is_active, organization_id, tenant_id, created_at, updated_at)
       values ($1, $2, 0, 'create_contact', 'TC-INBOX-017 action', $3::jsonb, 'pending', 0.90, true, $4, $5, now(),
               date_trunc('milliseconds', now()) + interval '123 microseconds')
       returning updated_at`,
      [fixture.actionId, fixture.proposalId, JSON.stringify(payload), scope.organizationId, scope.tenantId],
    )
    return { ...fixture, updatedAt: action.rows[0].updated_at.toISOString() }
  })
}

async function readAction(actionId: string): Promise<StoredAction> {
  return withClient(async (client) => {
    const result = await client.query<StoredAction>(
      'select status, created_entity_id, created_entity_type from inbox_proposal_actions where id = $1',
      [actionId],
    )
    return result.rows[0]
  })
}

async function deleteFixtures(request: APIRequestContext, token: string, fixtures: Fixture[]): Promise<void> {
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

function acceptPath(fixture: Fixture): string {
  return `/api/inbox_ops/proposals/${fixture.proposalId}/actions/${fixture.actionId}/accept`
}

test.describe('TC-INBOX-017: create_contact permissions follow the normalized contact type', () => {
  const stamp = Date.now()
  const peopleOnlyEmail = `inbox-people-only-${stamp}@example.com`
  const peopleOnlyPassword = 'QaPeopleOnly123!'

  let adminToken: string
  let peopleOnlyToken: string
  let scope: Scope
  let roleId: string | null = null
  let userId: string | null = null
  const fixtures: Fixture[] = []

  test.beforeAll(async ({ request }) => {
    test.setTimeout(60000)
    adminToken = await getAuthToken(request, 'admin')
    scope = getTokenScope(adminToken)

    roleId = await createRoleFixture(request, adminToken, { name: `inbox-people-only-${stamp}` })
    await setRoleAclFeatures(request, adminToken, {
      roleId,
      features: ['inbox_ops.proposals.view', 'inbox_ops.proposals.manage', 'customers.people.manage'],
    })
    userId = await createUserFixture(request, adminToken, {
      email: peopleOnlyEmail,
      password: peopleOnlyPassword,
      organizationId: scope.organizationId,
      roles: [roleId],
      name: 'Inbox People Only (TC-INBOX-017)',
    })
    peopleOnlyToken = await getAuthToken(request, peopleOnlyEmail, peopleOnlyPassword)
  })

  test.afterAll(async ({ request }) => {
    await deleteFixtures(request, adminToken, fixtures)
    await deleteUserIfExists(request, adminToken, userId)
    await deleteRoleIfExists(request, adminToken, roleId)
  })

  test('a stored "Company" contact type needs company access to execute', async ({ request }) => {
    const fixture = await seedContactAction(scope, {
      type: 'Company',
      name: `TC017 Wholesale ${stamp}`,
      source: 'inbox_ops',
    })
    fixtures.push(fixture)

    const denied = await apiRequest(request, 'POST', acceptPath(fixture), { token: peopleOnlyToken })
    expect(denied.status()).toBe(403)
    const deniedAction = await readAction(fixture.actionId)
    expect(deniedAction.status).toBe('pending')
    expect(deniedAction.created_entity_id).toBeNull()

    const accepted = await apiRequest(request, 'POST', acceptPath(fixture), {
      token: adminToken, headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: fixture.updatedAt },
    })
    expect(accepted.status()).toBe(200)
    const body = await readJsonSafe<{ action?: { status?: string; createdEntityType?: string | null } }>(accepted)
    expect(body?.action?.status).toBe('executed')
    expect(body?.action?.createdEntityType).toBe('customer_company')
  })

  test('an edit to "Company" is stored normalized and gated by company access', async ({ request }) => {
    const fixture = await seedContactAction(scope, {
      type: 'person',
      name: `TC017 Edited Wholesale ${stamp}`,
      source: 'inbox_ops',
    })
    fixtures.push(fixture)

    const edit = await apiRequest(
      request,
      'PATCH',
      `/api/inbox_ops/proposals/${fixture.proposalId}/actions/${fixture.actionId}`,
      { token: adminToken, data: { payload: { type: 'Company' } } },
    )
    expect(edit.status()).toBe(200)

    const detail = await fetchProposalDetail(request, adminToken, fixture.proposalId)
    const editedAction = detail?.actions.find((candidate) => candidate.id === fixture.actionId)
    expect(editedAction?.payload.type).toBe('company')

    const denied = await apiRequest(request, 'POST', acceptPath(fixture), { token: peopleOnlyToken })
    expect(denied.status()).toBe(403)
    const deniedAction = await readAction(fixture.actionId)
    expect(deniedAction.status).toBe('pending')
    expect(deniedAction.created_entity_id).toBeNull()
  })

  test('a "Person" contact type still needs only people access', async ({ request }) => {
    const fixture = await seedContactAction(scope, {
      type: 'Person',
      name: `Marta Tc${stamp}`,
      source: 'inbox_ops',
    })
    fixtures.push(fixture)

    const accepted = await apiRequest(request, 'POST', acceptPath(fixture), {
      token: peopleOnlyToken, headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: fixture.updatedAt },
    })
    expect(accepted.status()).toBe(200)
    const stored = await readAction(fixture.actionId)
    expect(stored.status).toBe('executed')
    expect(stored.created_entity_type).toBe('customer_person')
  })
})
