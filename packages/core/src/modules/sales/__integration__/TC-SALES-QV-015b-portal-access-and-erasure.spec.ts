import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import {
  cleanupPortalFixtures,
  createCompany,
  createPerson,
  createPortalActor,
  createPortalFixtureRegistry,
  createPortalRole,
  listPortalQuoteIds,
  PORTAL_QUOTES_FULL_ACCESS,
  readPortalVisitRow,
  sendQuoteLinkTarget,
  setQuoteRecipientEmail,
  startPortalVisitOk,
} from './helpers/portalQuotes'
import {
  createQuoteWithLines,
  createVisitorRequest,
  existingVisitIds,
  QUOTE_VIEWS_PATH,
  readBody,
  type QuoteViewsList,
  withQuoteCustomerSettings,
} from './helpers/quoteViews'

export const integrationMeta = { dependsOnModules: ['sales', 'customers', 'customer_accounts', 'portal'] }

/**
 * TC-SALES-QV-015b: data-subject access and erasure for a portal visit (Phase 3, PR 2).
 * Spec: .ai/specs/2026-12-02-sales-quote-view-tracking-and-pdf.md (Privacy › Access (Art. 15), Erasure (Art. 17))
 *
 * Covers: a portal user views a company quote with no contact that was sent to their e-mail (the
 * `sent_to_email_hash` branch); `GET /api/sales/quote-views?customerUserId=` lists that visit; deleting
 * the CRM person linked to the portal user removes it (the visit carries `viewer_person_entity_id`).
 * The public-link and staff cases live in TC-SALES-QV-015.
 */
test.describe('TC-SALES-QV-015b: portal access and erasure', () => {
  test('a portal visit is listed by customerUserId and erased with the linked person', async ({ request, browser }) => {
    test.setTimeout(180_000)
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenContext(adminToken)
    const registry = createPortalFixtureRegistry()
    const visitor = await createVisitorRequest(browser)
    try {
      const roleId = await createPortalRole(request, adminToken, registry, PORTAL_QUOTES_FULL_ACCESS)
      const company = await createCompany(request, adminToken, registry, 'Erasure')
      const person = await createPerson(request, adminToken, registry, { label: 'Erasure', companyEntityId: company })
      const buyer = await createPortalActor(request, adminToken, registry, {
        tenantId,
        roleId,
        customerEntityId: company,
        personEntityId: person,
        label: 'Erasure buyer',
      })
      const quoteId = await createQuoteWithLines(request, adminToken, { data: { customerEntityId: company } })
      registry.quoteIds.push(quoteId)
      await setQuoteRecipientEmail(request, adminToken, quoteId, buyer.email)
      await sendQuoteLinkTarget(request, adminToken, quoteId)
      expect(await listPortalQuoteIds(request, buyer.session), 'visible through the sent_to_email_hash branch').toContain(quoteId)

      await withQuoteCustomerSettings(request, adminToken, { trackingMode: 'notice' }, async () => {
        const visit = await startPortalVisitOk(visitor, buyer.session, quoteId)
        expect(await readPortalVisitRow(visit.viewId)).toMatchObject({
          channel: 'portal',
          customer_user_id: buyer.id,
          viewer_person_entity_id: person,
        })

        const access = await apiRequest(
          request,
          'GET',
          `${QUOTE_VIEWS_PATH}?customerUserId=${encodeURIComponent(buyer.id)}&page=1&pageSize=20`,
          { token: adminToken },
        )
        expect(access.status()).toBe(200)
        const accessBody = await readBody<QuoteViewsList>(access)
        expect(accessBody.items.map((item) => item.id), 'the access request lists the portal visit').toEqual([visit.viewId])
        expect(accessBody.items[0]).toMatchObject({ channel: 'portal', quoteId, viewerLabel: buyer.displayName })

        await deleteEntityIfExists(request, adminToken, '/api/customers/people', person)
        registry.personIds.splice(registry.personIds.indexOf(person), 1)
        await drainIntegrationQueue('events')
        await expect
          .poll(async () => (await existingVisitIds([visit.viewId])).length, {
            timeout: 30_000,
            message: 'deleting the person linked to the portal user erases the portal visit',
          })
          .toBe(0)
      })
    } finally {
      await visitor.dispose()
      await cleanupPortalFixtures(request, adminToken, registry)
    }
  })
})
