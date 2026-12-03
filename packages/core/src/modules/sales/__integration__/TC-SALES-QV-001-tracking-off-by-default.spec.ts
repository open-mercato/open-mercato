import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createOrganizationInTenant,
  createTrackedQuote,
  createVisitorRequest,
  deleteOrganizationQuietly,
  deleteQuoteQuietly,
  deleteQuoteViewData,
  getPublicQuote,
  getQuoteCustomerSettings,
  listQuoteViewsOk,
  readVisitRows,
  scopeCookie,
  startVisit,
} from './helpers/quoteViews'

export const integrationMeta = { dependsOnModules: ['sales'] }

/**
 * TC-SALES-QV-001: view tracking is off by default.
 * Spec: .ai/specs/2026-12-02-sales-quote-view-tracking-and-pdf.md (Testing Strategy)
 *
 * A fresh organization has no quote customer settings row, so it runs on the defaults:
 * `GET public/[token]` reports `mode=off`, a start answers 204 and records nothing, and the
 * backoffice list reports `trackingMode=off` with no items.
 */
test.describe('TC-SALES-QV-001: view tracking is off by default', () => {
  test('a fresh organization records nothing and reports mode off', async ({ request, browser }) => {
    test.slow()
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(adminToken)
    const organizationName = `QA QV-001 Org ${Date.now()}`
    let organizationId: string | null = null
    let quoteId: string | null = null
    let cookie = ''
    const visitor = await createVisitorRequest(browser)
    try {
      organizationId = await createOrganizationInTenant(request, superadminToken, tenantId, organizationName)
      cookie = scopeCookie(tenantId, organizationId)

      const settings = await getQuoteCustomerSettings(request, superadminToken, cookie)
      expect(settings.updatedAt, 'a new organization has no settings row').toBeNull()
      expect(settings.trackingMode).toBe('off')
      expect(settings.retentionDays).toBe(180)
      expect(settings.privacyPolicyUrl).toBeNull()
      expect(settings.portalLinksEnabled).toBe(false)
      expect(typeof settings.documentLogo?.qualifies).toBe('boolean')

      const tracked = await createTrackedQuote(request, superadminToken, { cookie })
      quoteId = tracked.quoteId

      const publicQuote = await getPublicQuote(visitor, tracked.publicToken)
      expect(publicQuote.status).toBe(200)
      expect(publicQuote.body.viewTracking).toMatchObject({
        mode: 'off',
        controllerName: organizationName,
        privacyPolicyUrl: null,
        retentionDays: 180,
        objected: false,
      })

      const start = await startVisit(visitor, {
        token: tracked.publicToken,
        activeSeconds: 5,
        tabSeconds: 5,
        maxScrollPercent: 20,
      })
      expect(start.status(), 'start answers 204 when tracking is off').toBe(204)
      expect(await readVisitRows(quoteId)).toHaveLength(0)

      const list = await listQuoteViewsOk(request, superadminToken, 'quote', quoteId, cookie)
      expect(list.trackingMode).toBe('off')
      expect(list.items).toEqual([])
      expect(list.total).toBe(0)
      expect(list.summary).toMatchObject({
        visitCount: 0,
        totalActiveSeconds: 0,
        totalTabSeconds: 0,
        printedCount: 0,
        viewingNow: false,
        objectionCount: 0,
        firstViewedAt: null,
        lastViewedAt: null,
      })
    } finally {
      await visitor.dispose()
      await deleteQuoteViewData([quoteId])
      await deleteQuoteQuietly(request, superadminToken, quoteId, cookie)
      await deleteOrganizationQuietly(request, superadminToken, organizationId)
    }
  })
})
