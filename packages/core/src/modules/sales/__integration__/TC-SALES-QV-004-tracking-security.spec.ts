import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  appOrigin,
  BOT_USER_AGENT,
  createOrganizationInTenant,
  createQuoteWithLines,
  createRequestWithUserAgent,
  createStaffUserWithFeatures,
  createTrackedQuote,
  createVisitorRequest,
  deleteOrganizationQuietly,
  deleteQuoteQuietly,
  deleteQuoteViewData,
  deleteStaffUser,
  editQuoteBackToDraft,
  eraseQuoteViews,
  getPublicQuote,
  HEADLESS_USER_AGENT,
  insertVisitRow,
  listQuoteViews,
  listQuoteViewsOk,
  markQuoteSent,
  objectToQuote,
  pulseAccepted,
  pulseVisit,
  QUOTE_VIEW_UI,
  QUOTE_VIEWS_PATH,
  readBody,
  readObjectionRows,
  readVisitRows,
  saveQuoteCustomerSettings,
  scopeCookie,
  startVisit,
  startVisitOk,
  type StaffUserFixture,
  withQuoteCustomerSettings,
} from './helpers/quoteViews'

export const integrationMeta = { dependsOnModules: ['sales'] }

/**
 * TC-SALES-QV-004: security of the anonymous tracking routes and the backoffice list.
 * Spec: .ai/specs/2026-12-02-sales-quote-view-tracking-and-pdf.md
 * (API Contracts › shared rules, Visitor classification)
 *
 * Covers: wrong token 404; an objection with a token nulled by editing the sent quote answers 404
 * and stores nothing; a pulse after the quote is edited back to draft gives `{ accepted:false }`;
 * another visit's id with this secret, or a wrong secret, gives `{ accepted:false }`;
 * foreign-tenant superadmin 404; same-tenant staff session gives 204 and `mode=off`; bot user
 * agents and `webdriver: true` give 204; `consent` mode without `consent: true` gives 204; a
 * cross-site POST gives 403; 413 on an oversized body; the list answers 403 without
 * `sales.quote_views.view` and 404 for another organization's document; under "All
 * organizations" a superadmin sees the visits of a quote in a sibling organization; the list
 * and erasure routes use the document's organization; the default headless browser context
 * (HeadlessChrome user agent, `navigator.webdriver === true`) records nothing.
 */
const counters = { activeSeconds: 4, tabSeconds: 4, maxScrollPercent: 0 }

test.describe('TC-SALES-QV-004: tracking security', () => {
  test('tokens, secrets, edited quotes and visitor classification', async ({ request, browser }) => {
    test.slow()
    const adminToken = await getAuthToken(request, 'admin')
    const visitor = await createVisitorRequest(browser)
    const bot = await createRequestWithUserAgent(BOT_USER_AGENT)
    const headless = await createRequestWithUserAgent(HEADLESS_USER_AGENT)
    const quoteIds: string[] = []
    try {
      await withQuoteCustomerSettings(request, adminToken, { trackingMode: 'notice' }, async () => {
        const unknownToken = randomUUID()
        expect((await startVisit(visitor, { token: unknownToken, ...counters })).status(), 'start with an unknown token').toBe(404)
        expect((await objectToQuote(visitor, unknownToken)).status(), 'objection with an unknown token').toBe(404)

        const edited = await createTrackedQuote(request, adminToken)
        quoteIds.push(edited.quoteId)
        const first = await startVisitOk(visitor, edited.publicToken, counters)
        const second = await startVisitOk(visitor, edited.publicToken, counters)

        const crossed = await pulseVisit(visitor, second.viewId, { secret: first.secret, ...counters, activeSeconds: 6, tabSeconds: 6 })
        expect(crossed.status()).toBe(200)
        expect((await readBody<{ accepted?: boolean }>(crossed)).accepted, "another visit's id with this secret").toBe(false)
        const wrongSecret = await pulseVisit(visitor, first.viewId, {
          secret: 'A'.repeat(43),
          activeSeconds: 6,
          tabSeconds: 6,
          maxScrollPercent: 0,
        })
        expect(wrongSecret.status()).toBe(200)
        expect((await readBody<{ accepted?: boolean }>(wrongSecret)).accepted, 'a wrong secret').toBe(false)
        expect(
          (await readVisitRows(edited.quoteId)).map((row) => row.active_seconds),
          'rejected pulses change nothing',
        ).toEqual([4, 4])

        await editQuoteBackToDraft(request, adminToken, edited.quoteId)
        expect(
          await pulseAccepted(visitor, first, { activeSeconds: 8, tabSeconds: 8, maxScrollPercent: 10 }),
          'a pulse after the quote went back to draft',
        ).toBe(false)
        expect((await objectToQuote(visitor, edited.publicToken)).status(), 'an objection with a nulled token').toBe(404)
        expect(await readObjectionRows(edited.quoteId), 'nothing is stored for a nulled token').toHaveLength(0)
        expect((await startVisit(visitor, { token: edited.publicToken, ...counters })).status()).toBe(404)

        const classified = await createTrackedQuote(request, adminToken)
        quoteIds.push(classified.quoteId)
        expect((await startVisit(bot, { token: classified.publicToken, ...counters })).status(), 'a crawler user agent').toBe(204)
        expect((await startVisit(headless, { token: classified.publicToken, ...counters })).status(), 'HeadlessChrome').toBe(204)
        expect(
          (await startVisit(visitor, { token: classified.publicToken, ...counters, webdriver: true })).status(),
          'the client webdriver flag',
        ).toBe(204)
        const staffStart = await startVisit(
          visitor,
          { token: classified.publicToken, ...counters },
          { Authorization: `Bearer ${adminToken}` },
        )
        expect(staffStart.status(), 'a staff session of the quote organization is classified own').toBe(204)
        const staffView = await getPublicQuote(visitor, classified.publicToken, { Authorization: `Bearer ${adminToken}` })
        expect(staffView.status).toBe(200)
        expect(staffView.body.viewTracking?.mode, 'the seller preview reports mode off').toBe('off')
        expect((await getPublicQuote(visitor, classified.publicToken)).body.viewTracking?.mode).toBe('notice')

        const crossSite = await startVisit(visitor, { token: classified.publicToken, ...counters }, { 'Sec-Fetch-Site': 'cross-site' })
        expect(crossSite.status(), 'a cross-site start').toBe(403)
        const foreignOrigin = await startVisit(visitor, { token: classified.publicToken, ...counters }, { Origin: 'https://evil.example' })
        expect(foreignOrigin.status(), 'a start from a foreign origin').toBe(403)
        const crossSiteObjection = await objectToQuote(visitor, classified.publicToken, { 'Sec-Fetch-Site': 'cross-site' })
        expect(crossSiteObjection.status(), 'a cross-site objection').toBe(403)
        expect(await readObjectionRows(classified.quoteId)).toHaveLength(0)

        const oversized = await startVisit(visitor, { token: classified.publicToken, ...counters, padding: 'x'.repeat(9_000) })
        expect(oversized.status(), 'a body above 8 KB').toBe(413)

        expect(await readVisitRows(classified.quoteId), 'none of the requests above recorded a visit').toHaveLength(0)

        await saveQuoteCustomerSettings(request, adminToken, { trackingMode: 'consent' })
        expect(
          (await startVisit(visitor, { token: classified.publicToken, ...counters })).status(),
          'consent mode without consent: true',
        ).toBe(204)
        expect(await readVisitRows(classified.quoteId)).toHaveLength(0)
      })
    } finally {
      await Promise.all([visitor.dispose(), bot.dispose(), headless.dispose()])
      await deleteQuoteViewData(quoteIds)
      for (const id of quoteIds) await deleteQuoteQuietly(request, adminToken, id)
    }
  })

  test('a foreign-tenant superadmin session gets 404', async ({ request, browser }) => {
    test.slow()
    const superadminToken = await getAuthToken(request, 'superadmin')
    const actorScope = getTokenContext(superadminToken)
    const stamp = Date.now()
    const visitor = await createVisitorRequest(browser)
    let foreignTenantId: string | null = null
    let foreignOrganizationId: string | null = null
    let quoteId: string | null = null
    try {
      const tenantResponse = await apiRequest(request, 'POST', '/api/directory/tenants', {
        token: superadminToken,
        data: { name: `QA QV-004 Tenant ${stamp}` },
      })
      expect(tenantResponse.status()).toBe(201)
      foreignTenantId = expectId((await readJsonSafe<{ id?: string }>(tenantResponse))?.id, 'tenant id')
      expect(foreignTenantId).not.toBe(actorScope.tenantId)
      foreignOrganizationId = await createOrganizationInTenant(request, superadminToken, foreignTenantId, `QA QV-004 Org ${stamp}`)
      const foreignCookie = scopeCookie(foreignTenantId, foreignOrganizationId)
      quoteId = await createQuoteWithLines(request, superadminToken, { cookie: foreignCookie })
      const publicToken = await markQuoteSent(quoteId)

      const start = await startVisit(
        visitor,
        { token: publicToken, ...counters },
        { Authorization: `Bearer ${superadminToken}`, Cookie: scopeCookie(null, null) },
      )
      expect(start.status(), 'a staff session of another tenant gets the not-found answer').toBe(404)
      const objection = await objectToQuote(visitor, publicToken, {
        Authorization: `Bearer ${superadminToken}`,
        Cookie: scopeCookie(null, null),
      })
      expect(objection.status(), 'an objection from a staff session of another tenant gets the not-found answer').toBe(404)
      expect(await readVisitRows(quoteId)).toHaveLength(0)
      expect(await readObjectionRows(quoteId)).toHaveLength(0)
    } finally {
      await visitor.dispose()
      await deleteQuoteViewData([quoteId])
      if (foreignTenantId && foreignOrganizationId) {
        await deleteQuoteQuietly(request, superadminToken, quoteId, scopeCookie(foreignTenantId, foreignOrganizationId))
      }
      await deleteOrganizationQuietly(request, superadminToken, foreignOrganizationId)
      if (foreignTenantId) {
        await apiRequest(request, 'DELETE', `/api/directory/tenants?id=${encodeURIComponent(foreignTenantId)}`, {
          token: superadminToken,
        }).catch(() => undefined)
      }
    }
  })

  test('backoffice list and erasure: features and organization scope', async ({ request }) => {
    test.slow()
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId, organizationId } = getTokenContext(adminToken)
    let siblingOrganizationId: string | null = null
    let siblingQuoteId: string | null = null
    let homeQuoteId: string | null = null
    let siblingCookie = ''
    let withoutViewFeature: StaffUserFixture | null = null
    let homeOnly: StaffUserFixture | null = null
    try {
      siblingOrganizationId = await createOrganizationInTenant(request, superadminToken, tenantId, `QA QV-004 Sibling ${Date.now()}`)
      siblingCookie = scopeCookie(tenantId, siblingOrganizationId)
      siblingQuoteId = await createQuoteWithLines(request, superadminToken, { cookie: siblingCookie })
      await markQuoteSent(siblingQuoteId)
      const siblingVisitId = await insertVisitRow({
        tenantId,
        organizationId: siblingOrganizationId,
        quoteId: siblingQuoteId,
      })

      homeQuoteId = await createQuoteWithLines(request, adminToken)
      await markQuoteSent(homeQuoteId)
      await insertVisitRow({ tenantId, organizationId, quoteId: homeQuoteId })

      withoutViewFeature = await createStaffUserWithFeatures(request, adminToken, {
        tenantId,
        organizationId,
        features: ['sales.quotes.view', 'sales.orders.view'],
      })
      const forbidden = await listQuoteViews(request, withoutViewFeature.token, 'quote', homeQuoteId)
      expect(forbidden.status(), 'the list needs sales.quote_views.view').toBe(403)

      homeOnly = await createStaffUserWithFeatures(request, adminToken, {
        tenantId,
        organizationId,
        features: ['sales.*'],
        organizations: [organizationId],
      })
      expect((await listQuoteViews(request, homeOnly.token, 'quote', homeQuoteId)).status()).toBe(200)
      const otherOrganization = await listQuoteViews(request, homeOnly.token, 'quote', siblingQuoteId)
      expect(otherOrganization.status(), "another organization's document is not found").toBe(404)
      const otherOrganizationErase = await eraseQuoteViews(request, homeOnly.token, 'quote', siblingQuoteId)
      expect(otherOrganizationErase.status()).toBe(404)
      expect(await readVisitRows(siblingQuoteId)).toHaveLength(1)

      const allOrganizations = scopeCookie(tenantId, null)
      const siblingList = await listQuoteViewsOk(request, superadminToken, 'quote', siblingQuoteId, allOrganizations)
      expect(siblingList.items.map((item) => item.id), 'the visits are read with the document organization').toEqual([siblingVisitId])
      expect(siblingList.summary?.visitCount).toBe(1)

      const siblingSelectedList = await listQuoteViewsOk(
        request,
        superadminToken,
        'quote',
        siblingQuoteId,
        scopeCookie(tenantId, siblingOrganizationId),
      )
      expect(siblingSelectedList.items).toHaveLength(1)

      const erase = await eraseQuoteViews(request, superadminToken, 'quote', siblingQuoteId, allOrganizations)
      expect(erase.status()).toBe(200)
      expect((await readBody<{ deletedVisits?: number }>(erase)).deletedVisits).toBe(1)
      expect(await readVisitRows(siblingQuoteId)).toHaveLength(0)
      expect(await readVisitRows(homeQuoteId), 'erasure touches only the document').toHaveLength(1)
    } finally {
      await deleteStaffUser(request, adminToken, withoutViewFeature)
      await deleteStaffUser(request, adminToken, homeOnly)
      await deleteQuoteViewData([siblingQuoteId, homeQuoteId])
      await deleteQuoteQuietly(request, superadminToken, siblingQuoteId, siblingCookie)
      await deleteQuoteQuietly(request, adminToken, homeQuoteId)
      await deleteOrganizationQuietly(request, superadminToken, siblingOrganizationId)
    }
  })

  test('the default headless browser context records nothing', async ({ page, request }) => {
    test.setTimeout(90_000)
    const adminToken = await getAuthToken(request, 'admin')
    let quoteId: string | null = null
    try {
      await withQuoteCustomerSettings(request, adminToken, { trackingMode: 'notice' }, async () => {
        const tracked = await createTrackedQuote(request, adminToken)
        quoteId = tracked.quoteId
        const startPosts: string[] = []
        page.on('request', (sent) => {
          if (sent.method() === 'POST' && new URL(sent.url()).pathname === QUOTE_VIEWS_PATH) startPosts.push(sent.url())
        })
        await page.goto(`/quote/${encodeURIComponent(tracked.publicToken)}`, { waitUntil: 'domcontentloaded' })
        await expect(page.locator(QUOTE_VIEW_UI.documentSelector)).toBeVisible()
        await expect(page.locator(QUOTE_VIEW_UI.noticeBarSelector), 'the tracker is mounted in notice mode').toBeVisible()
        for (let second = 0; second < 8; second += 1) {
          await page.mouse.move(120 + second * 10, 240)
          await page.mouse.wheel(0, 30)
          await page.waitForTimeout(1_000)
        }
        expect(startPosts, 'the client sends no start request with navigator.webdriver').toHaveLength(0)
        expect(await readVisitRows(tracked.quoteId), 'HeadlessChrome with navigator.webdriver is not a human visit').toHaveLength(0)
      })
    } finally {
      await deleteQuoteViewData([quoteId])
      await deleteQuoteQuietly(request, adminToken, quoteId)
    }
  })

  test('the origin of the app itself is accepted', async ({ request, browser }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const visitor = await createVisitorRequest(browser)
    let quoteId: string | null = null
    try {
      await withQuoteCustomerSettings(request, adminToken, { trackingMode: 'notice' }, async () => {
        const tracked = await createTrackedQuote(request, adminToken)
        quoteId = tracked.quoteId
        const sameOrigin = await startVisit(
          visitor,
          { token: tracked.publicToken, ...counters },
          { Origin: appOrigin(), 'Sec-Fetch-Site': 'same-origin' },
        )
        expect(sameOrigin.status(), 'a same-origin start is recorded').toBe(201)
      })
    } finally {
      await visitor.dispose()
      await deleteQuoteViewData([quoteId])
      await deleteQuoteQuietly(request, adminToken, quoteId)
    }
  })
})
