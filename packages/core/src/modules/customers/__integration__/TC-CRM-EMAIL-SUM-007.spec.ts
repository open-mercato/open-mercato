import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createUserFixture, setUserAclVisibility } from '@open-mercato/core/helpers/integration/authFixtures'
import { isChannelSeedingAvailable } from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import { customerTestPassword, uniqueSuffix } from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { expectId, getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMultiOrgAdmin } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { useRaisedExternalEmailBudget } from '@open-mercato/core/modules/messages/__integration__/scheduledSendFixtures'
import {
  SEEDING_SKIP_REASON,
  SUMMARIZE_FEATURE,
  bootstrapSummaryRuntimeBeforeAll,
  countSummaryRowsForEntity,
  createSummaryFixtureTracker,
  createSummaryPerson,
  finishSummaryScenario,
  listSummaryOrganizationIdsForEntity,
  postSummaryOverHttp,
  seedInboundEmail,
  seedMailbox,
  startSummaryHarness,
  type SummaryHarness,
} from './helpers/emailThreadSummary'

export const integrationMeta = { dependsOnModules: ['communication_channels', 'messages', 'ai_assistant'] }

const NOT_FOUND_BODY = { error: 'Email not found' }
const SUMMARY_ACTOR_FEATURES = ['customers.people.view', 'customers.interactions.view', SUMMARIZE_FEATURE]
const OPERATOR_FEATURES = [
  'customers.people.view',
  'customers.people.manage',
  'customers.interactions.view',
  'customers.interactions.manage',
  'communication_channels.connect_user_channel',
  'communication_channels.connect_tenant_channel',
  'communication_channels.manage',
  'communication_channels.admin',
]

/**
 * TC-CRM-EMAIL-SUM-007: the thread-summary route follows the selected
 * organization.
 *
 * A non-superadmin actor's home organization is A and its role also covers
 * organization B. An operator whose home organization is B connects a shared
 * mailbox in B, so the seeded email is a shared email of a person in B that
 * every reader of B may see.
 *
 * - With B selected the actor generates the summary (in-process, against the
 *   fake model) and the stored row is under B.
 * - With A selected the same email answers 404 through the app server's API
 *   dispatcher.
 * - A superadmin who selects B gets the stored row (`cached: true`) and no new
 *   model request.
 * Spec: .ai/specs/2026-12-18-crm-email-thread-summary.md (Phase 3)
 */
test.describe('TC-CRM-EMAIL-SUM-007: email thread summary in the selected organization', () => {
  useRaisedExternalEmailBudget()
  bootstrapSummaryRuntimeBeforeAll()

  test('a multi-org actor summarizes an email of the selected organization only', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    test.skip(!(await isChannelSeedingAvailable(request, adminToken)), SEEDING_SKIP_REASON)

    const stamp = uniqueSuffix()
    const superadminToken = await getAuthToken(request, 'superadmin')
    const tracker = createSummaryFixtureTracker(superadminToken)
    let harness: SummaryHarness | null = null
    try {
      harness = await startSummaryHarness()
      const actor = await createMultiOrgAdmin(request, { label: 'sum-007-actor', features: SUMMARY_ACTOR_FEATURES })
      tracker.scopedActors.push(actor)
      const selectedOrganizationId = expectId(actor.otherOrgId, 'the actor should have a second organization')
      expect(selectedOrganizationId, 'the selected organization is not the home organization').not.toBe(actor.homeOrgId)

      const operatorEmail = `qa-crm-email-sum-007-operator-${stamp}@acme.com`
      const operatorPassword = customerTestPassword()
      const operatorId = await createUserFixture(request, superadminToken, {
        email: operatorEmail,
        password: operatorPassword,
        organizationId: selectedOrganizationId,
        roles: [],
        name: `Summary007${stamp} Operator`,
      })
      tracker.userIds.push(operatorId)
      await setUserAclVisibility(request, superadminToken, {
        userId: operatorId,
        organizations: [selectedOrganizationId],
        features: OPERATOR_FEATURES,
      })
      const operatorToken = await getAuthToken(request, operatorEmail, operatorPassword)
      tracker.recordsToken = operatorToken
      expect(getTokenScope(operatorToken).organizationId, 'the operator works in organization B').toBe(
        selectedOrganizationId,
      )

      const personEmail = `crm-email-sum-007-${stamp}@example.com`
      const personId = await createSummaryPerson(request, tracker, operatorToken, {
        label: `Sum007 ${stamp}`,
        primaryEmail: personEmail,
      })
      const mailbox = await seedMailbox(request, tracker, operatorToken, '007', { shared: true })
      const email = await seedInboundEmail(request, tracker, operatorToken, {
        mailbox,
        personId,
        from: personEmail,
        subject: `Summary 007 inbound ${stamp}`,
        bodyText: `The shipment for order ${stamp} should go to the second warehouse.`,
        threadId: randomUUID(),
        messageId: `<sum-007-inbound-${stamp}@example.com>`,
      })

      const inSelected = await harness.post(
        email.interactionId,
        { kind: 'session-bearer', token: actor.token },
        { selectedOrganizationId },
      )
      expect(inSelected.status, `actor with B selected: ${JSON.stringify(inSelected.body)}`).toBe(200)
      expect(inSelected.body).toMatchObject({ ok: true, cached: false, messageCount: 1 })
      expect(harness.chatRequests(), 'the generation makes one model request').toHaveLength(1)
      expect(
        await listSummaryOrganizationIdsForEntity(personId),
        'the summary is stored under the selected organization',
      ).toEqual([selectedOrganizationId])

      const inHome = await postSummaryOverHttp(request, email.interactionId, {
        kind: 'session',
        token: actor.token,
        selectedOrganizationId: actor.homeOrgId,
      })
      expect(inHome.status, `actor with A selected: ${JSON.stringify(inHome.body)}`).toBe(404)
      expect(inHome.body, 'an email of another organization is not found').toEqual(NOT_FOUND_BODY)

      const asSuperadmin = await harness.post(
        email.interactionId,
        { kind: 'session-bearer', token: superadminToken },
        { selectedOrganizationId, selectedTenantId: actor.tenantId },
      )
      expect(asSuperadmin.status, `superadmin with B selected: ${JSON.stringify(asSuperadmin.body)}`).toBe(200)
      expect(asSuperadmin.body, 'the superadmin gets the row stored in B').toMatchObject({
        ok: true,
        cached: true,
        summary: inSelected.body?.summary,
        messageCount: 1,
      })
      expect(harness.chatRequests(), 'the stored row is served without a model request').toHaveLength(1)
      expect(await countSummaryRowsForEntity(personId), 'no further row is stored').toBe(1)
    } finally {
      await finishSummaryScenario(request, tracker, harness)
    }
  })
})
