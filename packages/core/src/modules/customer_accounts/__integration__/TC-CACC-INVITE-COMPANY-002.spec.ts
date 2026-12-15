import { expect } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { accountSnapshot, expectRecordPreserved, invitationSnapshot } from './fixtures/invitationCompany'
import { waitForSignupCrmLinks } from './fixtures/signupCrmLinks'
import { expectGenericRefusal, fillInvitation, inviteThroughPersonCard, openInvitation, submitInvitation, test } from './fixtures/invitationCompanyBrowser'

export const integrationMeta = { dependsOnModules: ['customers', 'portal', 'customer_accounts'] }

test('a valid company invitation retains all scope and roles through workers, and consumed-token replay preserves whole records', async ({ page, invitationCompany: fixture }, testInfo) => {
  const invitationId = await inviteThroughPersonCard(page, fixture)
  await page.context().clearCookies()
  await openInvitation(page, fixture)
  await fillInvitation(page, fixture)
  expect((await submitInvitation(page)).status()).toBe(201)
  await drainIntegrationQueue('events')
  const accepted = await accountSnapshot(fixture)
  expect(accepted.users).toHaveLength(1)
  expect(accepted.users[0]).toMatchObject({ customer_entity_id: fixture.companyId, person_entity_id: fixture.personId, tenant_id: fixture.tenantId, organization_id: fixture.organizationId, deleted_at: null, is_active: true })
  expect(accepted.users[0].email_verified_at).not.toBeNull()
  expect(accepted.sessions).toHaveLength(1)
  const roles = await withClient(async (client) => client.query<{ role_id: string }>('select role_id from customer_user_roles where user_id = $1 and deleted_at is null', [accepted.users[0].id]))
  expect(roles.rows.map((row) => row.role_id)).toEqual([fixture.role.id])
  const invitation = await invitationSnapshot(invitationId)
  expect(invitation.accepted_at).not.toBeNull()
  await page.context().clearCookies()
  await openInvitation(page, fixture)
  await fillInvitation(page, fixture)
  expect((await submitInvitation(page)).status()).toBe(400)
  await expectGenericRefusal(page)
  expectRecordPreserved(await invitationSnapshot(invitationId), invitation)
  expectRecordPreserved(await accountSnapshot(fixture), accepted)
  await page.screenshot({ path: testInfo.outputPath('consumed-invitation-refusal.png'), fullPage: true })
})

test('a credentialed unverified release signup cannot be replaced by an invitation and preserves all records', async ({ page, request, invitationCompany: fixture }) => {
  const signup = await request.post('/api/customer_accounts/signup', { data: { email: fixture.email, password: fixture.password, displayName: 'Unverified signup', tenantId: fixture.tenantId, organizationId: fixture.organizationId } })
  expect(signup.status()).toBe(202)
  const registered = await waitForSignupCrmLinks(fixture)
  expect(registered.users).toHaveLength(1)
  expect(registered.users[0].email_verified_at).toBeNull()
  expect(registered.users[0]).toMatchObject({ customer_entity_id: fixture.companyId, person_entity_id: fixture.personId })
  const invitationId = await fixture.invite({ customerEntityId: fixture.companyId, personEntityId: fixture.personId })
  const invitation = await invitationSnapshot(invitationId)
  await openInvitation(page, fixture)
  await fillInvitation(page, fixture)
  expect((await submitInvitation(page)).status()).toBe(409)
  await drainIntegrationQueue('events')
  expectRecordPreserved(await accountSnapshot(fixture), registered)
  expectRecordPreserved(await invitationSnapshot(invitationId), invitation)
  expect((await invitationSnapshot(invitationId)).accepted_at).toBeNull()
})

test('an invitation without CRM links keeps the existing acceptance lifecycle', async ({ page, request, invitationCompany: fixture }) => {
  const unlinked = await apiRequest(request, 'PUT', '/api/customers/people', {
    token: fixture.token,
    data: { id: fixture.personId, primaryEmail: `unlinked-${fixture.email}` },
  })
  expect(unlinked.status()).toBe(200)
  const invitationId = await fixture.invite()
  expect(await invitationSnapshot(invitationId)).toMatchObject({ customer_entity_id: null, person_entity_id: null })
  await openInvitation(page, fixture)
  await fillInvitation(page, fixture)
  expect((await submitInvitation(page)).status()).toBe(201)
  await drainIntegrationQueue('events')
  const after = await accountSnapshot(fixture)
  expect(after.users).toHaveLength(1)
  expect(after.users[0]).toMatchObject({ customer_entity_id: null, person_entity_id: null, tenant_id: fixture.tenantId, organization_id: fixture.organizationId, deleted_at: null })
  expect(after.users[0].email_verified_at).not.toBeNull()
})
