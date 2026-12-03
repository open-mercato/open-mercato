import { expect, test, type Page } from '@playwright/test'
import { PDFDocument } from 'pdf-lib'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createHumanLikeContext } from '@open-mercato/core/helpers/integration/humanLikeContext'
import { openPdfDocument } from '@open-mercato/core/modules/attachments/lib/pdfJsLoader'
import {
  appOrigin,
  createOrganizationInTenant,
  createQuoteWithLines,
  createTrackedQuote,
  createVisitorRequest,
  deleteOrganizationQuietly,
  deleteQuoteQuietly,
  deleteQuoteViewData,
  getPublicQuote,
  getViewTracking,
  markQuoteSent,
  QUOTE_VIEW_UI,
  readVisitRows,
  scopeCookie,
  simulateReading,
  waitForVisitCount,
  withQuoteCustomerSettings,
} from './helpers/quoteViews'

export const integrationMeta = { dependsOnModules: ['sales'] }

/**
 * TC-SALES-QV-009: the customer-facing quote document (Phase 2).
 * Spec: .ai/specs/2026-12-02-sales-quote-view-tracking-and-pdf.md
 * (API Contracts › Phase 2, UI/UX › Public quote page › Phase 2 document, Print rules)
 *
 * Covers: `seller` in the public response; an `https:` logoUrl renders; an `/api/attachments/…`
 * or `http:` logoUrl gives `seller.logoUrl: null` and the name only; a broken logo falls back
 * to the name; print emulation hides the actions and the notice and leaves only
 * `[data-quote-document]` visible; `document.title` does not contain the token; a quote with
 * enough lines for 3 pages, rendered with `page.pdf({ preferCSSPageSize: true })`, gives ≥ 3
 * pages and its text contains the organization name and no `/quote/` path or token; with
 * Phase 1 present, `beforeprint` in a human-like context records `printed_at`.
 */
const LOGO_HOST = 'https://qa-logo.example.test'
const PNG_PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

async function setOrganizationLogo(organizationId: string, logoUrl: string | null): Promise<void> {
  await withClient(async (client) => {
    await client.query('update organizations set logo_url = $2, updated_at = now() where id = $1', [organizationId, logoUrl])
  })
}

async function readOrganizationName(organizationId: string): Promise<string> {
  return withClient(async (client) => {
    const result = await client.query<{ name: string }>('select name from organizations where id = $1', [organizationId])
    return result.rows[0]?.name ?? ''
  })
}

async function openQuote(page: Page, publicToken: string): Promise<void> {
  await page.goto(`/quote/${encodeURIComponent(publicToken)}`, { waitUntil: 'domcontentloaded' })
  await expect(page.locator(QUOTE_VIEW_UI.documentSelector)).toBeVisible()
}

async function extractPdfText(pdf: Buffer): Promise<string> {
  const loadingTask = await openPdfDocument(new Uint8Array(pdf))
  const pdfDocument = await loadingTask.promise
  const parts: string[] = []
  for (let pageNumber = 1; pageNumber <= pdfDocument.numPages; pageNumber += 1) {
    const pdfPage = await pdfDocument.getPage(pageNumber)
    const content = await pdfPage.getTextContent()
    for (const item of content.items) {
      if ('str' in item) parts.push(item.str)
    }
  }
  await loadingTask.destroy()
  return parts.join(' ')
}

async function readDocumentBackground(page: Page): Promise<string> {
  return page.evaluate((documentSelector) => {
    const quoteDocument = document.querySelector(documentSelector)
    return quoteDocument ? window.getComputedStyle(quoteDocument).backgroundColor : '<missing quote document>'
  }, QUOTE_VIEW_UI.documentSelector)
}

async function visibleElementsOutsideDocument(page: Page): Promise<string[]> {
  return page.evaluate((documentSelector) => {
    const quoteDocument = document.querySelector(documentSelector)
    if (!quoteDocument) return ['<missing quote document>']
    const offenders: string[] = []
    for (const element of Array.from(document.body.querySelectorAll('*'))) {
      if (quoteDocument.contains(element) || element.contains(quoteDocument)) continue
      if (['SCRIPT', 'STYLE', 'LINK', 'META', 'NOSCRIPT', 'TEMPLATE'].includes(element.tagName)) continue
      if (element.tagName.startsWith('NEXTJS-') || element.tagName === 'NEXT-ROUTE-ANNOUNCER') continue
      const style = window.getComputedStyle(element)
      if (style.display === 'none' || style.visibility === 'hidden') continue
      const box = element.getBoundingClientRect()
      if (box.width === 0 || box.height === 0) continue
      const text = (element.textContent ?? '').trim().slice(0, 60)
      offenders.push(`${element.tagName.toLowerCase()}${text ? `: ${text}` : ''}`)
    }
    return offenders
  }, QUOTE_VIEW_UI.documentSelector)
}

test.describe('TC-SALES-QV-009: printable quote with the organization logo', () => {
  test('seller block and the public logo rule', async ({ page, request, browser }) => {
    test.slow()
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenContext(adminToken)
    const organizationName = `QA QV-009 Org ${Date.now()}`
    let organizationId: string | null = null
    let quoteId: string | null = null
    let cookie = ''
    const visitor = await createVisitorRequest(browser)
    try {
      organizationId = await createOrganizationInTenant(request, superadminToken, tenantId, organizationName)
      cookie = scopeCookie(tenantId, organizationId)
      quoteId = await createQuoteWithLines(request, superadminToken, { cookie })
      const publicToken = await markQuoteSent(quoteId)

      const logoUrl = `${LOGO_HOST}/brand/logo.png`
      const cases: Array<[string, string | null, string | null]> = [
        ['an https logo is public', logoUrl, logoUrl],
        ['an absolute attachment URL stays private', `${appOrigin().replace(/^http:/, 'https:')}/api/attachments/image/${quoteId}`, null],
        ['a plain http logo is never exposed', 'http://qa-logo.example.test/brand/logo.png', null],
        ['no logo', null, null],
      ]
      for (const [label, stored, expected] of cases) {
        await setOrganizationLogo(organizationId, stored)
        const { status, body } = await getPublicQuote(visitor, publicToken)
        expect(status).toBe(200)
        expect(body.seller?.name, label).toBe(organizationName)
        expect(body.seller?.logoUrl ?? null, label).toBe(expected)
        expect(typeof body.seller?.logoPreserveAspectRatio, label).toBe('boolean')
      }

      await page.route(`${LOGO_HOST}/**`, (route) => route.fulfill({ status: 200, contentType: 'image/png', body: PNG_PIXEL }))
      await setOrganizationLogo(organizationId, logoUrl)
      await openQuote(page, publicToken)
      const logo = page.locator(`${QUOTE_VIEW_UI.documentSelector} img`)
      await expect(logo).toHaveAttribute('src', logoUrl)
      await expect(logo).toHaveAttribute('alt', organizationName)
      await expect(logo).toHaveAttribute('referrerpolicy', 'no-referrer')
      await expect(logo).toBeVisible()

      await page.unroute(`${LOGO_HOST}/**`)
      await page.route(`${LOGO_HOST}/**`, (route) => route.abort())
      await page.reload({ waitUntil: 'domcontentloaded' })
      await expect(page.locator(QUOTE_VIEW_UI.documentSelector)).toBeVisible()
      await expect(page.locator(`${QUOTE_VIEW_UI.documentSelector} img`), 'a broken logo is hidden').toBeHidden()
      await expect(page.locator(QUOTE_VIEW_UI.documentSelector).getByText(organizationName).first()).toBeVisible()

      await setOrganizationLogo(organizationId, 'http://qa-logo.example.test/brand/logo.png')
      await page.reload({ waitUntil: 'domcontentloaded' })
      await expect(page.locator(QUOTE_VIEW_UI.documentSelector)).toBeVisible()
      await expect(page.locator(`${QUOTE_VIEW_UI.documentSelector} img`), 'no logo without a public URL').toHaveCount(0)
      await expect(page.locator(QUOTE_VIEW_UI.documentSelector).getByText(organizationName).first()).toBeVisible()
    } finally {
      await visitor.dispose()
      await deleteQuoteQuietly(request, superadminToken, quoteId, cookie)
      await deleteOrganizationQuietly(request, superadminToken, organizationId)
    }
  })

  test('print layout, document title and a multi-page PDF', async ({ request, browser }) => {
    test.setTimeout(180_000)
    const adminToken = await getAuthToken(request, 'admin')
    const { organizationId } = getTokenContext(adminToken)
    let quoteId: string | null = null
    const context = await createHumanLikeContext(browser)
    try {
      await withQuoteCustomerSettings(request, adminToken, { trackingMode: 'notice' }, async () => {
        const tracked = await createTrackedQuote(request, adminToken, {
          lineCount: 60,
          lineDescription: 'QA multi-page print fixture line with a description long enough to wrap onto a second row.',
        })
        quoteId = tracked.quoteId
        const organizationName = await readOrganizationName(organizationId)
        const page = await context.newPage()
        await openQuote(page, tracked.publicToken)
        await expect(page.getByText(QUOTE_VIEW_UI.barText)).toBeVisible()
        await expect(page.getByRole('button', { name: QUOTE_VIEW_UI.saveAsPdfButton })).toBeVisible()

        const title = await page.title()
        expect(title, 'the title never carries the bearer token').not.toContain(tracked.publicToken)
        expect(title).toContain(organizationName)

        await page.emulateMedia({ media: 'print', colorScheme: 'light' })
        await expect(page.locator(QUOTE_VIEW_UI.documentSelector)).toBeVisible()
        await expect(page.getByRole('button', { name: QUOTE_VIEW_UI.saveAsPdfButton }), 'actions are not printed').toBeHidden()
        await expect(page.getByText(QUOTE_VIEW_UI.barText), 'the notice is not printed').toBeHidden()
        expect(await visibleElementsOutsideDocument(page), 'only the quote document is visible in print').toEqual([])

        const pdf = await page.pdf({ preferCSSPageSize: true, printBackground: true })
        const lightPrintBackground = await readDocumentBackground(page)

        await page.emulateMedia({ media: 'screen', colorScheme: 'dark' })
        await expect(page.locator('html'), 'the app follows the dark system theme').toHaveClass(/(^|\s)dark(\s|$)/)
        const darkScreenBackground = await readDocumentBackground(page)
        expect(darkScreenBackground, 'the on-screen document uses the dark theme').not.toBe(lightPrintBackground)
        await page.emulateMedia({ media: 'print', colorScheme: 'dark' })
        await expect(page.locator('html')).toHaveClass(/(^|\s)dark(\s|$)/)
        expect(await readDocumentBackground(page), 'a dark-mode print keeps the light document background').toBe(lightPrintBackground)
        await page.emulateMedia({ media: 'screen', colorScheme: 'light' })
        const pageCount = (await PDFDocument.load(pdf)).getPageCount()
        expect(pageCount, 'a 60-line quote spans at least 3 pages').toBeGreaterThanOrEqual(3)
        const text = await extractPdfText(pdf)
        expect(text).toContain(organizationName)
        expect(text, 'the PDF carries no link path').not.toContain('/quote/')
        expect(text, 'the PDF carries no token').not.toContain(tracked.publicToken)
      })
    } finally {
      await context.close()
      await deleteQuoteViewData([quoteId])
      await deleteQuoteQuietly(request, adminToken, quoteId)
    }
  })

  test('beforeprint records printed_at on the visit', async ({ request, browser }) => {
    test.setTimeout(120_000)
    const adminToken = await getAuthToken(request, 'admin')
    let quoteId: string | null = null
    const context = await createHumanLikeContext(browser)
    const visitor = await createVisitorRequest(browser)
    try {
      await withQuoteCustomerSettings(request, adminToken, { trackingMode: 'notice' }, async () => {
        const tracked = await createTrackedQuote(request, adminToken)
        quoteId = tracked.quoteId
        expect((await getViewTracking(visitor, tracked.publicToken)).mode).toBe('notice')
        const page = await context.newPage()
        await openQuote(page, tracked.publicToken)
        await simulateReading(page, 5)
        const [visit] = await waitForVisitCount(tracked.quoteId, 1)
        expect(visit.printed_at).toBeNull()

        await page.evaluate(() => window.dispatchEvent(new Event('beforeprint')))
        await page.evaluate(() => window.dispatchEvent(new Event('afterprint')))
        for (let attempt = 0; attempt < 15; attempt += 1) {
          if ((await readVisitRows(tracked.quoteId))[0]?.printed_at) break
          await simulateReading(page, 2)
        }
        const [printed] = await readVisitRows(tracked.quoteId)
        expect(printed?.printed_at, 'the next pulse records the print').not.toBeNull()
      })
    } finally {
      await visitor.dispose()
      await context.close()
      await deleteQuoteViewData([quoteId])
      await deleteQuoteQuietly(request, adminToken, quoteId)
    }
  })
})
