import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
  setUserAclVisibility,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { createDealFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { getTokenContext, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-CRM-12644: closed-deal stats honour record access (PR #12644).
 *
 * Needs `OM_ENABLE_TEST_RECORD_ACCESS_FIXTURE=1` for the app and the Playwright process (folder
 * `meta.ts`). The fixture provider governs users holding a `RAF-GOVERNED-*` role: they read deals
 * that are unassigned or their own, and `value_amount` is masked.
 *
 * `GET /api/customers/deals/:id/stats` must, for a governed caller:
 * - null the masked value (`dealValue`, `dealValueExact`) and the value-derived `dealRankInQuarter`;
 * - count `dealsClosedThisPeriod` only over peer deals the caller can read;
 * - answer 404 for a closed deal the caller cannot read.
 * An ungoverned caller in the same organization still sees every value and peer.
 */

const GOVERNED_ROLE_PREFIX = 'RAF-GOVERNED-'

type DealStats = {
  dealValue: number | null
  dealValueExact: string | null
  dealCurrency: string | null
  closureOutcome: string | null
  dealsClosedThisPeriod: number
  dealRankInQuarter: number | null
}

async function readStats(request: APIRequestContext, token: string, dealId: string) {
  const response = await apiRequest(request, 'GET', `/api/customers/deals/${dealId}/stats`, { token })
  return { status: response.status(), body: await readJsonSafe<DealStats>(response) }
}

test.describe('TC-CRM-12644: deal stats mask values and peers for record-access governed users', () => {
  test('governed caller gets masked value and peer counts limited to readable deals', async ({ request }) => {
    const superToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(await getAuthToken(request, 'admin'))
    const stamp = randomUUID().replaceAll('-', '').slice(0, 12)
    const ownerEmail = `qa-crm-12644-owner-${stamp}@example.com`
    const governedEmail = `qa-crm-12644-governed-${stamp}@example.com`
    const password = `Aa1!${randomUUID()}`
    let orgId: string | null = null
    let ownerUserId: string | null = null
    let ownerToken: string | null = null
    let governedRoleId: string | null = null
    let governedUserId: string | null = null
    const dealIds: string[] = []

    try {
      orgId = await createOrganizationFixture(request, superToken, { name: `QA CRM-12644 ${stamp}`, tenantId })

      ownerUserId = await createUserFixture(request, superToken, {
        email: ownerEmail,
        password,
        organizationId: orgId,
        roles: [],
      })
      await setUserAclVisibility(request, superToken, {
        userId: ownerUserId,
        organizations: null,
        features: ['customers.*'],
      })
      ownerToken = await getAuthToken(request, ownerEmail, password)
      expect(getTokenScope(ownerToken).organizationId).toBe(orgId)

      const visibleDealId = await createDealFixture(request, ownerToken, {
        title: `QA CRM-12644 visible ${stamp}`,
        valueAmount: 100,
        valueCurrency: 'USD',
        closureOutcome: 'won',
      })
      dealIds.push(visibleDealId)
      const hiddenDealId = await createDealFixture(request, ownerToken, {
        title: `QA CRM-12644 hidden ${stamp}`,
        valueAmount: 500,
        valueCurrency: 'USD',
        closureOutcome: 'won',
        ownerUserId,
      })
      dealIds.push(hiddenDealId)
      const visiblePeerId = await createDealFixture(request, ownerToken, {
        title: `QA CRM-12644 visible peer ${stamp}`,
        valueAmount: 300,
        valueCurrency: 'USD',
        closureOutcome: 'won',
      })
      dealIds.push(visiblePeerId)

      governedRoleId = await createRoleFixture(request, superToken, {
        name: `${GOVERNED_ROLE_PREFIX}12644-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superToken, {
        roleId: governedRoleId,
        features: ['customers.deals.view', 'customers.pipelines.view'],
        organizations: null,
      })
      governedUserId = await createUserFixture(request, superToken, {
        email: governedEmail,
        password,
        organizationId: orgId,
        roles: [governedRoleId],
      })
      const governedToken = await getAuthToken(request, governedEmail, password)

      const ungoverned = await readStats(request, ownerToken, visibleDealId)
      expect(ungoverned.status, 'ungoverned caller reads the closed deal stats').toBe(200)
      expect(ungoverned.body).toMatchObject({
        dealValue: 100,
        dealValueExact: expect.stringMatching(/^100(\.0+)?$/),
        dealCurrency: 'USD',
        closureOutcome: 'won',
        dealsClosedThisPeriod: 3,
        dealRankInQuarter: 3,
      })

      const governed = await readStats(request, governedToken, visibleDealId)
      expect(governed.status, 'governed caller reads the visible closed deal stats').toBe(200)
      expect(governed.body).toMatchObject({
        dealValue: null,
        dealValueExact: null,
        dealCurrency: 'USD',
        closureOutcome: 'won',
        dealsClosedThisPeriod: 2,
        dealRankInQuarter: null,
      })
      expect(JSON.stringify(governed.body)).not.toContain('500')

      const hidden = await readStats(request, governedToken, hiddenDealId)
      expect(hidden.status, 'governed caller cannot read stats of a deal it cannot read').toBe(404)
    } finally {
      for (const dealId of dealIds) {
        await deleteEntityIfExists(request, ownerToken, '/api/customers/deals', dealId)
      }
      await deleteUserIfExists(request, superToken, governedUserId)
      await deleteRoleIfExists(request, superToken, governedRoleId)
      await deleteUserIfExists(request, superToken, ownerUserId)
      await deleteOrganizationIfExists(request, superToken, orgId)
    }
  })
})
