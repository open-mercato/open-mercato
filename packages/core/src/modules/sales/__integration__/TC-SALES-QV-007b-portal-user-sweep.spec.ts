import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createCustomerCompanyFixture,
  createCustomerUserFixture,
  deleteCustomerCompanyFixture,
  deleteCustomerUserFixture,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import {
  createQuoteWithLines,
  deleteQuoteQuietly,
  deleteQuoteViewData,
  deleteVisitRowsByIds,
  existingObjectionIds,
  existingVisitIds,
  insertObjectionRow,
  insertVisitRow,
  RETENTION_QUEUE,
  saveQuoteCustomerSettings,
  withQuoteCustomerSettings,
} from './helpers/quoteViews'

export const integrationMeta = { dependsOnModules: ['sales', 'customer_accounts'] }

/**
 * TC-SALES-QV-007b: the retention worker sweeps portal rows of portal users that no longer exist.
 * Spec: .ai/specs/2026-12-02-sales-quote-view-tracking-and-pdf.md (Privacy › Erasure)
 *
 * `customer_accounts.user.deleted` is fire-and-forget, so the organization purge job also
 * deletes portal visits and objections whose portal user is deleted or missing (never merely
 * deactivated), through `customerUserService.findById`. Rows of a live portal user stay.
 */
test.describe('TC-SALES-QV-007b: portal-user sweep in the retention worker', () => {
  test('portal rows of deleted or missing portal users are removed, live users keep theirs', async ({ request }) => {
    test.slow()
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenContext(adminToken)
    let companyId: string | null = null
    let liveUserId: string | null = null
    let deletedUserId: string | null = null
    let quoteId: string | null = null
    const missingUserId = randomUUID()
    const fixtureIds: string[] = []
    try {
      companyId = await createCustomerCompanyFixture(request, adminToken)
      liveUserId = (await createCustomerUserFixture(request, adminToken, { customerEntityId: companyId })).id
      deletedUserId = (await createCustomerUserFixture(request, adminToken, { customerEntityId: companyId })).id
      quoteId = await createQuoteWithLines(request, adminToken)

      const portalRow = (customerUserId: string) =>
        insertVisitRow({
          tenantId,
          organizationId,
          quoteId: quoteId!,
          channel: 'portal',
          customerUserId,
          startedSecondsAgo: 3_600,
          lastPulseSecondsAgo: 3_500,
        })
      const liveVisit = await portalRow(liveUserId)
      const deletedVisit = await portalRow(deletedUserId)
      const missingVisit = await portalRow(missingUserId)
      const publicVisit = await insertVisitRow({ tenantId, organizationId, quoteId, startedSecondsAgo: 3_600 })
      const liveObjection = await insertObjectionRow({ tenantId, organizationId, quoteId, channel: 'portal', customerUserId: liveUserId })
      const deletedObjection = await insertObjectionRow({
        tenantId,
        organizationId,
        quoteId,
        channel: 'portal',
        customerUserId: deletedUserId,
      })
      const missingObjection = await insertObjectionRow({
        tenantId,
        organizationId,
        quoteId,
        channel: 'portal',
        customerUserId: missingUserId,
      })
      fixtureIds.push(liveVisit, deletedVisit, missingVisit, publicVisit, liveObjection, deletedObjection, missingObjection)

      await deleteCustomerUserFixture(request, adminToken, deletedUserId)

      await withQuoteCustomerSettings(request, adminToken, { trackingMode: 'notice' }, async (settings) => {
        await drainIntegrationQueue(RETENTION_QUEUE)
        await saveQuoteCustomerSettings(request, adminToken, { retentionDays: settings.retentionDays === 180 ? 181 : 180 })
        await drainIntegrationQueue(RETENTION_QUEUE)
        await expect
          .poll(async () => (await existingVisitIds([deletedVisit, missingVisit])).length, {
            message: 'portal visits of deleted or missing portal users are swept',
          })
          .toBe(0)
        expect((await existingVisitIds([liveVisit, publicVisit])).sort()).toEqual([liveVisit, publicVisit].sort())
        expect((await existingObjectionIds([liveObjection, deletedObjection, missingObjection]))).toEqual([liveObjection])
      })
    } finally {
      await deleteVisitRowsByIds(fixtureIds)
      await deleteQuoteViewData([quoteId])
      await deleteQuoteQuietly(request, adminToken, quoteId)
      await deleteCustomerUserFixture(request, adminToken, liveUserId)
      await deleteCustomerUserFixture(request, adminToken, deletedUserId)
      await deleteCustomerCompanyFixture(request, adminToken, companyId)
    }
  })
})
