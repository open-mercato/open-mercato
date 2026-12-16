import { expect } from '@playwright/test'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { accountSnapshot, type InvitationCompanyFixture } from './invitationCompany'

export async function waitForSignupCrmLinks(fixture: InvitationCompanyFixture) {
  await expect.poll(async () => {
    await drainIntegrationQueue('events')
    const snapshot = await accountSnapshot(fixture)
    return snapshot.users.map((user) => ({
      customer_entity_id: user.customer_entity_id,
      person_entity_id: user.person_entity_id,
    }))
  }, { message: 'Signup CRM links must finish before capturing the preservation baseline' })
    .toEqual([{ customer_entity_id: fixture.companyId, person_entity_id: fixture.personId }])
  return accountSnapshot(fixture)
}
