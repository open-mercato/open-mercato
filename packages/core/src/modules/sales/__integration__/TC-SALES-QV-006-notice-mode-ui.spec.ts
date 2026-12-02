import { expect, test, type Page } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { createHumanLikeContext } from '@open-mercato/core/helpers/integration/humanLikeContext'
import {
  appOrigin,
  createTrackedQuote,
  createVisitorRequest,
  deleteQuoteQuietly,
  deleteQuoteViewData,
  getQuoteCustomerSettings,
  getViewTracking,
  isRejectedPulse,
  isStartCall,
  listQuoteViewsOk,
  noticeControl,
  QUOTE_CUSTOMER_SETTINGS_PATH,
  QUOTE_VIEW_OBJECTIONS_PATH,
  QUOTE_VIEW_UI,
  readObjectionRows,
  readVisitRows,
  recordTrackingCalls,
  saveQuoteCustomerSettings,
  setLastActiveSecondsAgo,
  simulateReading,
  startVisitOk,
  type TrackingCall,
  waitForVisitCount,
  withQuoteCustomerSettings,
} from './helpers/quoteViews'

export const integrationMeta = { dependsOnModules: ['sales'] }

/**
 * TC-SALES-QV-006: public quote page in `notice` mode, objections and the settings section.
 * Spec: .ai/specs/2026-12-02-sales-quote-view-tracking-and-pdf.md
 * (Privacy › Transparency and Objection; UI/UX › Sales configuration, Customer views tab, Public quote page)
 *
 * Covers: "Don't record visits of this quote" removes the visit and a reload records nothing
 * (objection stored); the tab shows the objection alert and "Allow recording again"
 * re-enables recording; the settings section persists the mode and retention, and saving it
 * does not 409 the other sections of the page; `GET public/[token]` returns `controllerName`,
 * `privacyPolicyUrl`, `retentionDays` (shown in the notice) and `objected: true` after the
 * objection; with two tabs open, objecting in one makes the other's next pulse
 * `{ accepted:false }` and removes its visit; switching notice → consent makes pulses of the
 * open notice visit `{ accepted:false }`; an objection via `POST …/objections` in tab A (before
 * its start) makes tab B's next pulse `{ accepted:false }` and removes B's row; "Viewing now"
 * turns false once `last_active_at` is older than 40 s while the visit stays; OK collapses the
 * bar into "View statistics: on · change" and the bar returns after a reload; after an objection
 * the fixed line reads "View statistics: off" and its dialog offers no re-enable action, only the
 * ask-the-organization text; the first layer and the Details dialog state the same purpose.
 */
const RETENTION_DAYS = 45
const PRIVACY_POLICY_URL = 'https://example.com/qa-quote-views-privacy'

async function openQuote(page: Page, publicToken: string): Promise<void> {
  await page.goto(`/quote/${encodeURIComponent(publicToken)}`, { waitUntil: 'domcontentloaded' })
  await expect(page.locator(QUOTE_VIEW_UI.documentSelector)).toBeVisible()
}

async function waitForRejectedPulse(page: Page, calls: TrackingCall[], seconds = 25): Promise<void> {
  for (let elapsed = 0; elapsed < seconds; elapsed += 2) {
    if (calls.some(isRejectedPulse)) return
    await simulateReading(page, 2)
  }
  expect(calls.some(isRejectedPulse), 'the next pulse of the open visit answers { accepted: false }').toBe(true)
}

test.describe('TC-SALES-QV-006: notice mode on the public quote page', () => {
  test('notice layers, OK, objection, objected footer and allowing recording again', async ({ request, browser }) => {
    test.setTimeout(240_000)
    const adminToken = await getAuthToken(request, 'admin')
    let quoteId: string | null = null
    const visitorContext = await createHumanLikeContext(browser)
    const sellerContext = await browser.newContext({ baseURL: appOrigin() })
    const visitorRequest = await createVisitorRequest(browser)
    try {
      await withQuoteCustomerSettings(
        request,
        adminToken,
        { trackingMode: 'notice', retentionDays: RETENTION_DAYS, privacyPolicyUrl: PRIVACY_POLICY_URL },
        async () => {
          const tracked = await createTrackedQuote(request, adminToken)
          quoteId = tracked.quoteId
          const block = await getViewTracking(visitorRequest, tracked.publicToken)
          expect(block.mode).toBe('notice')
          expect(typeof block.controllerName).toBe('string')
          expect(block.controllerName.length).toBeGreaterThan(0)
          expect(block.privacyPolicyUrl).toBe(PRIVACY_POLICY_URL)
          expect(block.retentionDays).toBe(RETENTION_DAYS)
          expect(block.objected).toBe(false)

          const page = await visitorContext.newPage()
          const calls = recordTrackingCalls(page)
          await openQuote(page, tracked.publicToken)
          const bar = page.getByText(QUOTE_VIEW_UI.barText)
          await expect(bar).toBeVisible()
          await expect(bar, 'the first layer names the controller').toContainText(block.controllerName)
          await expect(page.getByText(QUOTE_VIEW_UI.purposeText).first(), 'the first layer states the purpose').toBeVisible()
          await expect(page.getByRole('button', { name: QUOTE_VIEW_UI.acknowledgeButton })).toBeVisible()
          await expect(page.getByRole('button', { name: QUOTE_VIEW_UI.objectButton })).toBeVisible()

          await noticeControl(page, QUOTE_VIEW_UI.detailsButton).click()
          const details = page.getByRole('dialog')
          await expect(details).toBeVisible()
          await expect(details).toContainText(block.controllerName)
          await expect(details, 'the Details dialog states the same purpose').toContainText(QUOTE_VIEW_UI.purposeText)
          await expect(details).toContainText(QUOTE_VIEW_UI.retentionText(RETENTION_DAYS))
          await expect(details.locator(`a[href="${PRIVACY_POLICY_URL}"]`)).toHaveCount(1)
          await page.keyboard.press('Escape')
          await expect(details).toBeHidden()

          await page.getByRole('button', { name: QUOTE_VIEW_UI.acknowledgeButton }).click()
          await expect(page.getByText(QUOTE_VIEW_UI.footerOn)).toBeVisible()
          await expect(noticeControl(page, QUOTE_VIEW_UI.changeButton)).toBeVisible()
          await expect(bar).toBeHidden()

          await page.reload({ waitUntil: 'domcontentloaded' })
          await expect(page.getByText(QUOTE_VIEW_UI.barText), 'OK is not stored, the bar returns').toBeVisible()
          await expect(page.getByRole('button', { name: QUOTE_VIEW_UI.acknowledgeButton })).toBeVisible()

          await simulateReading(page, 5)
          await waitForVisitCount(tracked.quoteId, 1)
          await page.getByRole('button', { name: QUOTE_VIEW_UI.objectButton }).click()
          await waitForVisitCount(tracked.quoteId, 0)
          expect(await readObjectionRows(tracked.quoteId)).toHaveLength(1)
          await expect(page.getByText(QUOTE_VIEW_UI.footerOff)).toBeVisible()
          expect((await getViewTracking(visitorRequest, tracked.publicToken)).objected).toBe(true)

          await noticeControl(page, QUOTE_VIEW_UI.detailsButton).click()
          const objectedDialog = page.getByRole('dialog')
          await expect(objectedDialog).toContainText(QUOTE_VIEW_UI.askToRecordAgain)
          for (const name of [QUOTE_VIEW_UI.allowButton, QUOTE_VIEW_UI.objectButton, QUOTE_VIEW_UI.stopRecordingButton]) {
            await expect(objectedDialog.getByRole('button', { name }), 'no re-enable action for the visitor').toHaveCount(0)
          }
          await page.keyboard.press('Escape')

          const callsBeforeReload = calls.length
          await page.reload({ waitUntil: 'domcontentloaded' })
          await expect(page.getByText(QUOTE_VIEW_UI.footerOff)).toBeVisible()
          await expect(page.getByText(QUOTE_VIEW_UI.barText)).toBeHidden()
          await simulateReading(page, 5)
          expect(calls.slice(callsBeforeReload).filter(isStartCall), 'the stored objection stops recording').toHaveLength(0)
          expect(await readVisitRows(tracked.quoteId)).toHaveLength(0)

          const sellerPage = await sellerContext.newPage()
          await login(sellerPage, 'admin')
          await sellerPage.goto(`/backend/sales/quotes/${encodeURIComponent(tracked.quoteId)}`, { waitUntil: 'domcontentloaded' })
          await sellerPage.getByRole('button', { name: QUOTE_VIEW_UI.tabButton, exact: true }).click()
          await expect(sellerPage.getByText(QUOTE_VIEW_UI.objectionAlert)).toBeVisible()
          await sellerPage.getByRole('button', { name: QUOTE_VIEW_UI.allowAgainButton }).click()
          const confirm = sellerPage.getByRole('alertdialog').or(sellerPage.getByRole('dialog')).first()
          await expect(confirm).toBeVisible()
          await sellerPage.keyboard.press('ControlOrMeta+Enter')
          await expect.poll(async () => (await readObjectionRows(tracked.quoteId)).length).toBe(0)
          await expect(sellerPage.getByText(QUOTE_VIEW_UI.objectionAlert)).toBeHidden()

          await page.reload({ waitUntil: 'domcontentloaded' })
          await expect(page.getByText(QUOTE_VIEW_UI.barText)).toBeVisible()
          await simulateReading(page, 5)
          await waitForVisitCount(tracked.quoteId, 1)
        },
      )
    } finally {
      await visitorRequest.dispose()
      await visitorContext.close()
      await sellerContext.close()
      await deleteQuoteViewData([quoteId])
      await deleteQuoteQuietly(request, adminToken, quoteId)
    }
  })

  test('an objection in one tab stops the visit open in another tab', async ({ request, browser }) => {
    test.setTimeout(180_000)
    const adminToken = await getAuthToken(request, 'admin')
    let quoteId: string | null = null
    const contextA = await createHumanLikeContext(browser)
    const contextB = await createHumanLikeContext(browser)
    try {
      await withQuoteCustomerSettings(request, adminToken, { trackingMode: 'notice' }, async () => {
        const tracked = await createTrackedQuote(request, adminToken)
        quoteId = tracked.quoteId
        const pageA = await contextA.newPage()
        const pageB = await contextB.newPage()
        const callsB = recordTrackingCalls(pageB)
        await openQuote(pageA, tracked.publicToken)
        await openQuote(pageB, tracked.publicToken)
        await simulateReading(pageA, 4)
        await simulateReading(pageB, 4)
        await waitForVisitCount(tracked.quoteId, 2)

        await pageA.getByRole('button', { name: QUOTE_VIEW_UI.objectButton }).click()
        await expect(pageA.getByText(QUOTE_VIEW_UI.footerOff)).toBeVisible()
        await waitForVisitCount(tracked.quoteId, 0)
        await waitForRejectedPulse(pageB, callsB)
        expect(await readVisitRows(tracked.quoteId), "tab B's visit is removed").toHaveLength(0)
      })
    } finally {
      await contextA.close()
      await contextB.close()
      await deleteQuoteViewData([quoteId])
      await deleteQuoteQuietly(request, adminToken, quoteId)
    }
  })

  test('an objection before the start in tab A stops the visit of tab B', async ({ request, browser }) => {
    test.setTimeout(180_000)
    const adminToken = await getAuthToken(request, 'admin')
    let quoteId: string | null = null
    const contextA = await createHumanLikeContext(browser)
    const contextB = await createHumanLikeContext(browser)
    try {
      await withQuoteCustomerSettings(request, adminToken, { trackingMode: 'notice' }, async () => {
        const tracked = await createTrackedQuote(request, adminToken)
        quoteId = tracked.quoteId
        const pageB = await contextB.newPage()
        const callsB = recordTrackingCalls(pageB)
        await openQuote(pageB, tracked.publicToken)
        await simulateReading(pageB, 5)
        await waitForVisitCount(tracked.quoteId, 1)

        const pageA = await contextA.newPage()
        const callsA = recordTrackingCalls(pageA)
        await openQuote(pageA, tracked.publicToken)
        const objection = pageA.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === QUOTE_VIEW_OBJECTIONS_PATH && response.request().method() === 'POST',
        )
        await pageA.getByRole('button', { name: QUOTE_VIEW_UI.objectButton }).click()
        expect((await objection).status(), 'tab A objects through the objection route').toBe(204)
        expect(callsA.filter(isStartCall), 'tab A never started a visit').toHaveLength(0)
        await expect(pageA.getByText(QUOTE_VIEW_UI.footerOff)).toBeVisible()

        await waitForRejectedPulse(pageB, callsB)
        expect(await readVisitRows(tracked.quoteId), "tab B's row is removed").toHaveLength(0)
        expect(await readObjectionRows(tracked.quoteId)).toHaveLength(1)
      })
    } finally {
      await contextA.close()
      await contextB.close()
      await deleteQuoteViewData([quoteId])
      await deleteQuoteQuietly(request, adminToken, quoteId)
    }
  })

  test('switching notice to consent stops the open notice visit', async ({ request, browser }) => {
    test.setTimeout(180_000)
    const adminToken = await getAuthToken(request, 'admin')
    let quoteId: string | null = null
    const context = await createHumanLikeContext(browser)
    try {
      await withQuoteCustomerSettings(request, adminToken, { trackingMode: 'notice' }, async () => {
        const tracked = await createTrackedQuote(request, adminToken)
        quoteId = tracked.quoteId
        const page = await context.newPage()
        const calls = recordTrackingCalls(page)
        await openQuote(page, tracked.publicToken)
        await simulateReading(page, 5)
        const [visit] = await waitForVisitCount(tracked.quoteId, 1)
        expect(visit.recording_mode).toBe('notice')

        await saveQuoteCustomerSettings(request, adminToken, { trackingMode: 'consent' })
        await waitForRejectedPulse(page, calls)
        await expect(
          page.getByRole('button', { name: QUOTE_VIEW_UI.allowButton }),
          'the notice re-renders with the consent question',
        ).toBeVisible({ timeout: 15_000 })
        const rows = await readVisitRows(tracked.quoteId)
        expect(rows).toHaveLength(1)
        expect(rows[0].recording_mode).toBe('notice')
      })
    } finally {
      await context.close()
      await deleteQuoteViewData([quoteId])
      await deleteQuoteQuietly(request, adminToken, quoteId)
    }
  })

  test('Viewing now turns false 40 s after the last activity while the visit stays', async ({ request, browser }) => {
    const adminToken = await getAuthToken(request, 'admin')
    let quoteId: string | null = null
    const visitor = await createVisitorRequest(browser)
    try {
      await withQuoteCustomerSettings(request, adminToken, { trackingMode: 'notice' }, async () => {
        const tracked = await createTrackedQuote(request, adminToken)
        quoteId = tracked.quoteId
        const visit = await startVisitOk(visitor, tracked.publicToken, { activeSeconds: 5, tabSeconds: 5, maxScrollPercent: 10 })
        expect((await listQuoteViewsOk(request, adminToken, 'quote', tracked.quoteId)).summary?.viewingNow).toBe(true)

        await setLastActiveSecondsAgo(visit.viewId, 41)
        const idle = await listQuoteViewsOk(request, adminToken, 'quote', tracked.quoteId)
        expect(idle.summary?.viewingNow).toBe(false)
        expect(idle.summary?.visitCount).toBe(1)
        expect(idle.items.map((item) => item.id)).toEqual([visit.viewId])
      })
    } finally {
      await visitor.dispose()
      await deleteQuoteViewData([quoteId])
      await deleteQuoteQuietly(request, adminToken, quoteId)
    }
  })

  test('the settings section persists mode and retention without conflicting with other sections', async ({ page, request }) => {
    test.setTimeout(120_000)
    const adminToken = await getAuthToken(request, 'admin')
    await withQuoteCustomerSettings(request, adminToken, { trackingMode: 'off', retentionDays: 180 }, async () => {
      await login(page, 'admin')
      await page.goto('/backend/config/sales', { waitUntil: 'domcontentloaded' })
      const heading = page.getByRole('heading', { name: QUOTE_VIEW_UI.settingsSectionHeading })
      await expect(heading).toBeVisible()
      const section = heading.locator(
        `xpath=ancestor::*[.//button[starts-with(normalize-space(.), "Save")]][1]`,
      )

      const nativeSelect = section.locator('select').filter({
        has: page.locator('option', { hasText: QUOTE_VIEW_UI.settingsModeOptions.notice }),
      })
      if ((await nativeSelect.count()) > 0) {
        await nativeSelect.first().selectOption({ label: QUOTE_VIEW_UI.settingsModeOptions.notice })
      } else {
        await section.getByRole('combobox').first().click()
        await page.getByRole('option', { name: QUOTE_VIEW_UI.settingsModeOptions.notice }).click()
      }
      await section.getByLabel(QUOTE_VIEW_UI.settingsRetentionLabel).fill('75')

      const quoteCustomerSave = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === QUOTE_CUSTOMER_SETTINGS_PATH && response.request().method() === 'PUT',
      )
      await section.getByRole('button', { name: QUOTE_VIEW_UI.settingsSaveButton }).first().click()
      expect((await quoteCustomerSave).status()).toBe(200)
      const saved = await getQuoteCustomerSettings(request, adminToken)
      expect(saved.trackingMode).toBe('notice')
      expect(saved.retentionDays).toBe(75)

      const orderEditing = page.locator('section').filter({
        has: page.getByRole('heading', { name: QUOTE_VIEW_UI.orderEditingHeading }),
      })
      const orderEditingSave = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === '/api/sales/settings/order-editing' && response.request().method() === 'PUT',
      )
      await orderEditing.getByRole('button', { name: QUOTE_VIEW_UI.orderEditingSaveButton }).click()
      expect((await orderEditingSave).status(), 'saving another section after it does not conflict').toBe(200)

      const secondSave = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === QUOTE_CUSTOMER_SETTINGS_PATH && response.request().method() === 'PUT',
      )
      await section.getByLabel(QUOTE_VIEW_UI.settingsRetentionLabel).fill('80')
      await section.getByRole('button', { name: QUOTE_VIEW_UI.settingsSaveButton }).first().click()
      expect((await secondSave).status(), 'a second save of the section uses the refreshed version').toBe(200)

      await page.reload({ waitUntil: 'domcontentloaded' })
      const reloadedSection = page
        .getByRole('heading', { name: QUOTE_VIEW_UI.settingsSectionHeading })
        .locator(`xpath=ancestor::*[.//button[starts-with(normalize-space(.), "Save")]][1]`)
      await expect(reloadedSection.getByLabel(QUOTE_VIEW_UI.settingsRetentionLabel)).toHaveValue('80')
      expect((await getQuoteCustomerSettings(request, adminToken)).trackingMode).toBe('notice')
    })
  })
})
