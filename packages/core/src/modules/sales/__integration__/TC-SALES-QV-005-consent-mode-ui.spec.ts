import { expect, test, type Page } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { createHumanLikeContext } from '@open-mercato/core/helpers/integration/humanLikeContext'
import {
  appOrigin,
  createTrackedQuote,
  deleteQuoteQuietly,
  deleteQuoteViewData,
  isPulseCall,
  isStartCall,
  noticeControl,
  QUOTE_VIEW_UI,
  readObjectionRows,
  readVisitRows,
  recordTrackingCalls,
  setLastActiveSecondsAgo,
  simulateReading,
  waitForVisitCount,
  withQuoteCustomerSettings,
} from './helpers/quoteViews'

export const integrationMeta = { dependsOnModules: ['sales'] }

/**
 * TC-SALES-QV-005: public quote page in `consent` mode.
 * Spec: .ai/specs/2026-12-02-sales-quote-view-tracking-and-pdf.md
 * (Privacy › Transparency, Objection, Withdrawal; UI/UX › Public quote page and Customer views tab)
 *
 * The visitor runs in a human-like context (`createHumanLikeContext`), because the default
 * headless context is classified as a bot by design (TC-SALES-QV-004 checks that).
 *
 * Covers: nothing is sent before Allow; Allow and Don't allow have the same style; Details opens
 * the full text with the retention days; before a decision Cmd/Ctrl+Enter in the Details dialog
 * does nothing; after Allow a visit appears and the bar collapses into the footer line; Stop
 * recording from the footer line's dialog removes the visit and a reload records nothing; the
 * bar, the footer line and the dialog are absent from the print layout; with a fresh quote the
 * seller sees the visit in the Customer views tab (KPIs and row); polling updates "Viewing now";
 * at most one pulse per 10 s is observed; in the post-decision dialog Cmd/Ctrl+Enter runs Stop
 * recording.
 */
const RETENTION_DAYS = 90

async function openQuote(page: Page, publicToken: string): Promise<void> {
  await page.goto(`/quote/${encodeURIComponent(publicToken)}`, { waitUntil: 'domcontentloaded' })
  await expect(page.locator(QUOTE_VIEW_UI.documentSelector)).toBeVisible()
}

async function allowRecording(page: Page): Promise<void> {
  await page.getByRole('button', { name: QUOTE_VIEW_UI.allowButton }).click()
  await expect(page.getByText(QUOTE_VIEW_UI.footerOn)).toBeVisible()
}

async function openFooterDialog(page: Page) {
  await noticeControl(page, QUOTE_VIEW_UI.changeButton).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  return dialog
}

test.describe('TC-SALES-QV-005: consent mode on the public quote page', () => {
  test('nothing before Allow, notice layers, withdrawal and print layout', async ({ request, browser }) => {
    test.setTimeout(180_000)
    const adminToken = await getAuthToken(request, 'admin')
    let quoteId: string | null = null
    const context = await createHumanLikeContext(browser)
    try {
      await withQuoteCustomerSettings(request, adminToken, { trackingMode: 'consent', retentionDays: RETENTION_DAYS }, async () => {
        const tracked = await createTrackedQuote(request, adminToken)
        quoteId = tracked.quoteId
        const page = await context.newPage()
        const calls = recordTrackingCalls(page)
        await openQuote(page, tracked.publicToken)

        await expect(page.getByText(QUOTE_VIEW_UI.barText)).toBeVisible()
        const allow = page.getByRole('button', { name: QUOTE_VIEW_UI.allowButton })
        const deny = page.getByRole('button', { name: QUOTE_VIEW_UI.denyButton })
        await expect(allow).toBeVisible()
        await expect(deny).toBeVisible()
        expect(await allow.getAttribute('class'), 'Allow and Don\'t allow share one style').toBe(await deny.getAttribute('class'))
        const allowBox = await allow.boundingBox()
        const denyBox = await deny.boundingBox()
        expect(allowBox && denyBox ? Math.abs(allowBox.height - denyBox.height) : Number.NaN).toBeLessThanOrEqual(1)

        await simulateReading(page, 5)
        expect(calls, 'nothing is sent before Allow').toHaveLength(0)

        await noticeControl(page, QUOTE_VIEW_UI.detailsButton).click()
        const details = page.getByRole('dialog')
        await expect(details).toBeVisible()
        await expect(details).toContainText(QUOTE_VIEW_UI.retentionText(RETENTION_DAYS))
        await expect(details).toContainText(QUOTE_VIEW_UI.purposeText)
        await page.keyboard.press('ControlOrMeta+Enter')
        await page.waitForTimeout(1_000)
        await expect(details, 'Cmd/Ctrl+Enter does not decide for the visitor').toBeVisible()
        await page.keyboard.press('Escape')
        await expect(details).toBeHidden()
        await expect(allow).toBeVisible()
        expect(calls).toHaveLength(0)
        expect(await readVisitRows(tracked.quoteId)).toHaveLength(0)

        await allowRecording(page)
        await expect(page.getByText(QUOTE_VIEW_UI.barText), 'the bar collapses into the footer line').toBeHidden()
        await simulateReading(page, 5)
        const rows = await waitForVisitCount(tracked.quoteId, 1)
        expect(rows[0]).toMatchObject({ recording_mode: 'consent', channel: 'public_link' })
        const startCall = calls.find(isStartCall)
        expect(startCall?.status).toBe(201)

        const footerDialog = await openFooterDialog(page)
        await expect(footerDialog.getByRole('button', { name: QUOTE_VIEW_UI.stopRecordingButton })).toBeVisible()
        await page.emulateMedia({ media: 'print' })
        await expect(page.locator(QUOTE_VIEW_UI.documentSelector)).toBeVisible()
        await expect(footerDialog, 'the dialog is not printed').toBeHidden()
        await expect(page.getByText(QUOTE_VIEW_UI.footerOn), 'the footer line is not printed').toBeHidden()
        await page.emulateMedia({ media: 'screen' })
        await expect(footerDialog).toBeVisible()

        await footerDialog.getByRole('button', { name: QUOTE_VIEW_UI.stopRecordingButton }).click()
        await waitForVisitCount(tracked.quoteId, 0)
        expect(await readObjectionRows(tracked.quoteId), 'withdrawal stores an objection').toHaveLength(1)
        await expect(page.getByText(QUOTE_VIEW_UI.footerOff)).toBeVisible()

        const callsBeforeReload = calls.length
        await page.reload({ waitUntil: 'domcontentloaded' })
        await expect(page.locator(QUOTE_VIEW_UI.documentSelector)).toBeVisible()
        await expect(page.getByText(QUOTE_VIEW_UI.footerOff)).toBeVisible()
        await expect(page.getByRole('button', { name: QUOTE_VIEW_UI.allowButton })).toHaveCount(0)
        await simulateReading(page, 5)
        expect(calls.slice(callsBeforeReload).filter(isStartCall), 'a reload records nothing').toHaveLength(0)
        expect(await readVisitRows(tracked.quoteId)).toHaveLength(0)

        await page.emulateMedia({ media: 'print' })
        await expect(page.getByText(QUOTE_VIEW_UI.footerOff)).toBeHidden()
        await expect(page.locator(QUOTE_VIEW_UI.documentSelector)).toBeVisible()
        await page.emulateMedia({ media: 'screen' })
      })
    } finally {
      await context.close()
      await deleteQuoteViewData([quoteId])
      await deleteQuoteQuietly(request, adminToken, quoteId)
    }
  })

  test('the seller sees the visit, Viewing now follows polling, pulse cadence and keyboard withdrawal', async ({ request, browser }) => {
    test.setTimeout(240_000)
    const adminToken = await getAuthToken(request, 'admin')
    let quoteId: string | null = null
    const visitorContext = await createHumanLikeContext(browser)
    const sellerContext = await browser.newContext({ baseURL: appOrigin() })
    try {
      await withQuoteCustomerSettings(request, adminToken, { trackingMode: 'consent', retentionDays: RETENTION_DAYS }, async () => {
        const tracked = await createTrackedQuote(request, adminToken)
        quoteId = tracked.quoteId

        const visitorPage = await visitorContext.newPage()
        const calls = recordTrackingCalls(visitorPage)
        await openQuote(visitorPage, tracked.publicToken)
        await allowRecording(visitorPage)
        await simulateReading(visitorPage, 28)
        const [visit] = await waitForVisitCount(tracked.quoteId, 1)

        const pulseTimes = calls.filter(isPulseCall).map((call) => call.at)
        expect(pulseTimes.length, 'pulses are sent while the visitor reads').toBeGreaterThanOrEqual(1)
        for (let index = 1; index < pulseTimes.length; index += 1) {
          expect(pulseTimes[index] - pulseTimes[index - 1], 'at most one pulse per 10 s').toBeGreaterThanOrEqual(8_500)
        }

        const sellerPage = await sellerContext.newPage()
        await login(sellerPage, 'admin')
        await sellerPage.goto(`/backend/sales/quotes/${encodeURIComponent(tracked.quoteId)}`, { waitUntil: 'domcontentloaded' })
        await sellerPage.getByRole('button', { name: QUOTE_VIEW_UI.tabButton, exact: true }).click()
        await expect(sellerPage.getByText(QUOTE_VIEW_UI.visitsKpi).first()).toBeVisible()
        await expect(sellerPage.getByText(QUOTE_VIEW_UI.publicLinkChannel).first(), 'the visit row').toBeVisible()
        await expect(sellerPage.getByText(QUOTE_VIEW_UI.viewingNowBadge)).toBeVisible()

        await visitorPage.close()
        await sellerPage.waitForTimeout(2_000)
        await setLastActiveSecondsAgo(visit.id, 120)
        await expect(
          sellerPage.getByText(QUOTE_VIEW_UI.viewingNowBadge),
          'polling turns Viewing now off once the visitor is idle',
        ).toBeHidden({ timeout: 45_000 })
        await expect(sellerPage.getByText(QUOTE_VIEW_UI.publicLinkChannel).first(), 'the visit stays listed').toBeVisible()

        const returningPage = await visitorContext.newPage()
        await openQuote(returningPage, tracked.publicToken)
        await expect(
          returningPage.getByRole('button', { name: QUOTE_VIEW_UI.allowButton }),
          'a consent is not remembered across page loads',
        ).toBeVisible()
        await allowRecording(returningPage)
        await simulateReading(returningPage, 5)
        await waitForVisitCount(tracked.quoteId, 2)
        await openFooterDialog(returningPage)
        await returningPage.keyboard.press('ControlOrMeta+Enter')
        await waitForVisitCount(tracked.quoteId, 0)
        await expect(returningPage.getByText(QUOTE_VIEW_UI.footerOff)).toBeVisible()
        expect(await readObjectionRows(tracked.quoteId)).toHaveLength(1)
      })
    } finally {
      await visitorContext.close()
      await sellerContext.close()
      await deleteQuoteViewData([quoteId])
      await deleteQuoteQuietly(request, adminToken, quoteId)
    }
  })
})
