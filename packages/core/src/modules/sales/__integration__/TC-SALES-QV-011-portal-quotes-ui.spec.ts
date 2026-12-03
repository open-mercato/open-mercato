import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { deleteCustomerUserFixture } from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createHumanLikeContext } from '@open-mercato/core/helpers/integration/humanLikeContext'
import {
  addPortalSessionCookies,
  cleanupPortalFixtures,
  createPerson,
  createPortalActor,
  createPortalFixtureRegistry,
  createPortalRole,
  getPortalQuote,
  objectToPortalQuote,
  PORTAL_QUOTE_UI,
  PORTAL_QUOTES_FULL_ACCESS,
  portalQuotePagePath,
  resolveOrganizationSlug,
  type PortalAcceptResponse,
} from './helpers/portalQuotes'
import {
  appOrigin,
  createQuoteWithLines,
  createVisitorRequest,
  existingObjectionIds,
  existingVisitIds,
  listQuoteViewsOk,
  markQuoteSent,
  QUOTE_VIEW_UI,
  QUOTE_VIEWS_PATH,
  readObjectionRows,
  simulateReading,
  waitForVisitCount,
  withQuoteCustomerSettings,
} from './helpers/quoteViews'

export const integrationMeta = { dependsOnModules: ['sales', 'customer_accounts', 'portal'] }

/**
 * TC-SALES-QV-011: portal quote pages and erasure on portal-user deletion.
 * Spec: .ai/specs/2026-12-02-sales-quote-view-tracking-and-pdf.md (UI/UX › Portal (Phase 3), Privacy › Erasure)
 *
 * Covers: the Quotes nav entry, list → detail, Save as PDF present, the portal visit appearing in
 * the backoffice Customer views tab with the viewer label, the accept dialog keyboard (`Escape`
 * cancels, `Cmd/Ctrl+Enter` confirms), the success state with the order number and its link back to
 * the portal quote list; deleting the portal user through the admin users API removes that user's
 * portal visits and objections, and the tab no longer lists the visit.
 *
 * The portal visitor runs in a human-like context, because the headless default is classified as
 * a bot and never recorded.
 */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

test.describe('TC-SALES-QV-011: portal quote pages', () => {
  test('nav, list, detail, tracked visit, accept and erasure on user deletion', async ({ request, browser }) => {
    test.setTimeout(300_000)
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenContext(adminToken)
    const orgSlug = await resolveOrganizationSlug(request, adminToken, tenantId, organizationId)
    const registry = createPortalFixtureRegistry()
    const portalContext = await createHumanLikeContext(browser)
    const sellerContext = await browser.newContext({ baseURL: appOrigin() })
    const apiVisitor = await createVisitorRequest(browser)
    try {
      await withQuoteCustomerSettings(request, adminToken, { trackingMode: 'notice' }, async () => {
        const roleId = await createPortalRole(request, adminToken, registry, PORTAL_QUOTES_FULL_ACCESS)
        const person = await createPerson(request, adminToken, registry, { label: 'Portal UI' })
        const buyer = await createPortalActor(request, adminToken, registry, { tenantId, roleId, personEntityId: person, label: 'UI buyer' })
        const quoteId = await createQuoteWithLines(request, adminToken, { lineCount: 2, data: { customerEntityId: person } })
        registry.quoteIds.push(quoteId)
        await markQuoteSent(quoteId)
        const objectedQuote = await createQuoteWithLines(request, adminToken, { data: { customerEntityId: person } })
        registry.quoteIds.push(objectedQuote)
        await markQuoteSent(objectedQuote)

        await addPortalSessionCookies(portalContext, buyer.session)
        const page = await portalContext.newPage()
        await page.goto(`/${orgSlug}/portal/dashboard`, { waitUntil: 'domcontentloaded' })
        await expect(page.getByTestId('portal-nav-ready')).toHaveAttribute('data-ready', 'true', { timeout: 20_000 })
        const navEntry = page.getByRole('link', { name: PORTAL_QUOTE_UI.navLabel, exact: true }).first()
        await expect(navEntry, 'the Quotes entry is in the portal nav').toBeVisible()
        await navEntry.click()
        await page.waitForURL(new RegExp(`/${orgSlug}/portal/quotes$`))
        await expect(page.getByRole('heading', { name: PORTAL_QUOTE_UI.listTitle, exact: true })).toBeVisible()

        const detail = await getPortalQuote(request, buyer.session, quoteId)
        expect(detail.status).toBe(200)
        const quoteNumber = String(detail.body.quote?.quoteNumber ?? '')
        expect(quoteNumber.length).toBeGreaterThan(0)
        const row = page.getByRole('row', { name: new RegExp(escapeRegExp(quoteNumber)) })
        await expect(row, 'the quote is listed').toBeVisible()
        await row.click()
        await page.waitForURL(new RegExp(`${portalQuotePagePath(orgSlug, quoteId)}$`))

        await expect(page.locator(QUOTE_VIEW_UI.documentSelector)).toBeVisible()
        await expect(page.getByRole('button', { name: QUOTE_VIEW_UI.saveAsPdfButton }), 'Save as PDF is offered').toBeVisible()
        await expect(page.getByText(QUOTE_VIEW_UI.barText), 'notice mode shows the bar').toBeVisible()

        await simulateReading(page, 5)
        const [visit] = await waitForVisitCount(quoteId, 1)
        expect(visit).toMatchObject({ channel: 'portal', customer_user_id: buyer.id })

        const sellerPage = await sellerContext.newPage()
        await login(sellerPage, 'admin')
        await sellerPage.goto(`/backend/sales/quotes/${encodeURIComponent(quoteId)}`, { waitUntil: 'domcontentloaded' })
        await sellerPage.getByRole('button', { name: QUOTE_VIEW_UI.tabButton, exact: true }).click()
        await expect(sellerPage.getByText(buyer.displayName).first(), 'the tab shows the viewer label').toBeVisible()
        await expect(sellerPage.getByText(PORTAL_QUOTE_UI.portalViewerChannel).first(), 'the portal channel').toBeVisible()

        const pageAcceptButton = page.getByRole('button', { name: PORTAL_QUOTE_UI.acceptButton, exact: true }).first()
        await pageAcceptButton.click()
        const dialog = page.getByRole('dialog', { name: PORTAL_QUOTE_UI.acceptDialogTitle(quoteNumber) })
        await expect(dialog).toBeVisible()
        await page.keyboard.press('Escape')
        await expect(dialog, 'Escape cancels').toBeHidden()
        expect(await existingVisitIds([visit.id]), 'cancelling accepted nothing').toHaveLength(1)

        await pageAcceptButton.click()
        await expect(dialog).toBeVisible()
        const acceptResponse = page.waitForResponse(
          (response) => response.url().endsWith(`/api/sales/portal/quotes/${quoteId}/accept`) && response.request().method() === 'POST',
        )
        await page.keyboard.press('ControlOrMeta+Enter')
        const accepted = await acceptResponse
        expect(accepted.status(), 'Cmd/Ctrl+Enter confirms the accept').toBe(200)
        const acceptedBody = (await accepted.json()) as PortalAcceptResponse
        const orderId = acceptedBody.orderId ?? null
        expect(orderId).toBeTruthy()
        registry.orderIds.push(orderId!)
        const orderNumber = String(acceptedBody.orderNumber ?? '')

        const success = page.locator(PORTAL_QUOTE_UI.acceptedSelector)
        await expect(success).toBeVisible()
        await expect(success).toContainText(PORTAL_QUOTE_UI.acceptedMessage(orderNumber))
        const backLink = success.getByRole('link', { name: PORTAL_QUOTE_UI.backToList })
        await expect(backLink).toHaveAttribute('href', `/${orgSlug}/portal/quotes`)
        await expect(page.locator(QUOTE_VIEW_UI.documentSelector), 'the document is replaced by the success state').toHaveCount(0)

        await expect
          .poll(async () => (await listQuoteViewsOk(request, adminToken, 'order', orderId!)).items.map((item) => item.viewerLabel))
          .toEqual([buyer.displayName])

        expect((await objectToPortalQuote(apiVisitor, buyer.session, objectedQuote)).status()).toBe(204)
        const objectionIds = (await readObjectionRows(objectedQuote))
          .filter((objection) => objection.customer_user_id === buyer.id)
          .map((objection) => objection.id)
        expect(objectionIds, 'the portal objection is stored').toHaveLength(1)

        await deleteCustomerUserFixture(request, adminToken, buyer.id)
        await expect
          .poll(async () => (await existingVisitIds([visit.id])).length, {
            timeout: 30_000,
            message: 'deleting the portal user erases their portal visits',
          })
          .toBe(0)
        await expect
          .poll(async () => (await existingObjectionIds(objectionIds)).length, {
            timeout: 30_000,
            message: 'deleting the portal user erases their portal objections',
          })
          .toBe(0)
        expect((await listQuoteViewsOk(request, adminToken, 'order', orderId!)).items).toHaveLength(0)

        await sellerPage.goto(`/backend/sales/documents/${encodeURIComponent(orderId!)}?kind=order`, { waitUntil: 'domcontentloaded' })
        const tabLoaded = sellerPage.waitForResponse(
          (response) => new URL(response.url()).pathname === QUOTE_VIEWS_PATH && response.request().method() === 'GET',
        )
        await sellerPage.getByRole('button', { name: QUOTE_VIEW_UI.tabButton, exact: true }).click()
        expect((await tabLoaded).status()).toBe(200)
        await expect(sellerPage.getByText(buyer.displayName), 'the tab no longer lists the erased visit').toHaveCount(0)
      })
    } finally {
      await apiVisitor.dispose()
      await portalContext.close()
      await sellerContext.close()
      await cleanupPortalFixtures(request, adminToken, registry)
    }
  })
})
