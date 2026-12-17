import { test, expect, type APIRequestContext, type Page } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'
import { createSalesOrderFixture, deleteSalesEntityIfExists } from '@open-mercato/core/modules/core/__integration__/helpers/salesFixtures'

/**
 * TC-REPORTS-051: record-page embeds at the bottom (spec `2026-12-11-reports-review-feedback-round-2.md`, P3.4).
 *
 *  1. A user without `reports.embed.manage` sees no "Customise analytics" and no empty Analytics
 *     section; when the host has no embeds for them, nothing renders at all.
 *  2. A manager sees "Customise analytics" in the Analytics section (or its one-line empty state).
 *  3. The company page renders its embed in a full-width "Analytics" section below the record
 *     content (after the tabs), not in the sidebar and not after the header.
 *  4. The sales order page renders its embed under the Details section.
 *
 * The embeds use the hosts' identity keys (`detail:<entity>:after-header`), stored with placement `bottom`.
 */

type FolderItem = { id: string; kind: string; parentFolderId?: string | null }
type RenderBody = { host: unknown; canManage: boolean; embeds: Array<{ id: string; condition: unknown }> }

const COMPANY = 'detail:customers.company:after-header'
const ORDER = 'detail:sales.order:after-header'

const analytics = (page: Page) => page.getByTestId('reports-embed-analytics')
const cardTitled = (page: Page, title: string) =>
  page.getByTestId('reports-embed-card').filter({ has: page.getByRole('heading', { name: title, exact: true }) })

test.describe('TC-REPORTS-051: Analytics section at the bottom of record pages', () => {
  test.describe.configure({ timeout: 180_000, retries: 0, mode: 'serial' })
  test.use({ viewport: { width: 1440, height: 900 } })
  const stamp = Date.now().toString(36)
  let token = ''
  let folderId = ''
  let companyId = ''
  let orderId = ''
  const reportIds: Record<string, string> = {}
  const embedIds: string[] = []

  const createReport = async (request: APIRequestContext, key: string, datasetId: string, param: string) => {
    const response = await apiRequest(request, 'POST', '/api/reports/reports', {
      token,
      data: {
        folderId,
        name: `TC051 ${key} ${stamp}`,
        type: 'summary',
        datasetId,
        parameters: [{ key: param, kind: 'fk' }],
        definition: {
          type: 'summary',
          measures: [{ field: 'id', aggregation: 'count', alias: 'records' }],
          filters: [{ kind: 'parameter', field: 'id', op: 'eq', parameter: param }],
        },
      },
    })
    expect(response.status(), await response.text()).toBe(201)
    reportIds[key] = ((await response.json()) as { id: string }).id
  }

  const createEmbed = async (request: APIRequestContext, data: Record<string, unknown>) => {
    const response = await apiRequest(request, 'POST', '/api/reports/embeds', { token, data: { artifactType: 'report', ...data } })
    expect(response.status(), await response.text()).toBe(201)
    const body = (await response.json()) as { id: string }
    embedIds.push(body.id)
    return body.id
  }

  const renderAs = async (request: APIRequestContext, viewerToken: string, spot: string, recordId: string): Promise<RenderBody> => {
    const response = await apiRequest(request, 'GET', `/api/reports/embeds/render?spot=${encodeURIComponent(spot)}&placement=bottom&recordId=${recordId}`, { token: viewerToken })
    expect(response.status()).toBe(200)
    return (await response.json()) as RenderBody
  }

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request)
    const folders = ((await (await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })).json()) as { items: FolderItem[] }).items
    folderId = folders.find((folder) => folder.kind === 'public' && !folder.parentFolderId)!.id
    const company = await apiRequest(request, 'POST', '/api/customers/companies', { token, data: { displayName: `TC051 company ${stamp}` } })
    expect(company.ok(), await company.text()).toBe(true)
    const companyBody = (await company.json()) as { id?: string; entityId?: string }
    companyId = (companyBody.id ?? companyBody.entityId)!
    orderId = await createSalesOrderFixture(request, token)
    await createReport(request, 'company', 'customers.entities', 'recordId')
    await createReport(request, 'order', 'sales.orders', 'orderId')
  })

  test.afterAll(async ({ request }) => {
    for (const id of embedIds) await deleteEntityByBody(request, token, '/api/reports/embeds', id)
    for (const id of Object.values(reportIds)) await deleteEntityByBody(request, token, '/api/reports/reports', id)
    await deleteEntityByBody(request, token, '/api/customers/companies', companyId)
    await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
  })

  test('a non-manager never sees Customise analytics; with no embeds nothing renders', async ({ page, request }) => {
    const employee = await getAuthToken(request, 'employee')
    const rendered = await renderAs(request, employee, COMPANY, companyId)
    expect(rendered.canManage).toBe(false)
    const unconditional = rendered.embeds.filter((embed) => !embed.condition)

    await login(page, 'employee')
    await page.goto(`/backend/customers/companies-v2/${companyId}`)
    await expect(page.getByRole('heading', { name: `TC051 company ${stamp}` }).first()).toBeVisible({ timeout: 30_000 })
    await page.waitForTimeout(2_000)
    await expect(page.getByTestId('reports-embed-customise')).toHaveCount(0)
    await expect(page.getByTestId('reports-embed-analytics-empty')).toHaveCount(0)
    if (rendered.embeds.length === 0) {
      await expect(analytics(page), 'no embeds for the viewer: no section at all').toHaveCount(0)
    } else if (unconditional.length > 0) {
      await expect(analytics(page)).toBeVisible()
    }
  })

  test('a manager sees Customise analytics in the Analytics section or its empty state', async ({ page }) => {
    await login(page, 'admin')
    await page.goto(`/backend/customers/companies-v2/${companyId}`)
    const customise = page.getByTestId('reports-embed-customise')
    await expect(customise).toBeVisible({ timeout: 30_000 })
    await expect(customise).toHaveText('Customise analytics')
    const empty = page.getByTestId('reports-embed-analytics-empty')
    if (await empty.count()) await expect(empty).toContainText('No analytics on this page yet.')
    else await expect(analytics(page).getByRole('heading', { name: 'Analytics', exact: true })).toBeVisible()
  })

  test('the company page shows its embed in the bottom Analytics section', async ({ page, request }) => {
    const title = `TC051 company card ${stamp}`
    await createEmbed(request, {
      hostSpotId: COMPANY,
      artifactId: reportIds.company,
      paramBindings: { recordId: { source: 'record-field', recordField: 'company.id' } },
      displayTitle: title,
    })
    await login(page, 'admin')
    await page.goto(`/backend/customers/companies-v2/${companyId}`)
    const section = analytics(page)
    await expect(section).toBeVisible({ timeout: 30_000 })
    await expect(section.getByRole('heading', { name: 'Analytics', exact: true })).toBeVisible()
    await expect(section.getByTestId('reports-embed-customise')).toBeVisible()
    const card = section.getByTestId('reports-embed-card').filter({ has: page.getByRole('heading', { name: title, exact: true }) })
    await card.scrollIntoViewIfNeeded()
    await expect(card.locator('dd')).toHaveText('1', { timeout: 30_000 })
    await expect(page.getByRole('complementary').getByRole('heading', { name: title })).toHaveCount(0)

    const placement = await section.evaluate((node) => {
      const tabs = document.querySelector('[role="tablist"]')
      const heading = document.querySelector('main h1') ?? document.querySelector('h1')
      const follows = (other: Element | null) => Boolean(other && other.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING)
      const inside = (other: Element | null) => Boolean(other && other.contains(node))
      return { afterTabs: tabs ? follows(tabs) && !inside(tabs) : null, afterHeading: follows(heading), width: (node as HTMLElement).getBoundingClientRect().width }
    })
    expect(placement.afterHeading).toBe(true)
    if (placement.afterTabs !== null) expect(placement.afterTabs, 'the section sits below the record tabs').toBe(true)
    const mainWidth = await page.locator('main').first().evaluate((node) => (node as HTMLElement).getBoundingClientRect().width)
    expect(placement.width, 'the Analytics section spans the page width').toBeGreaterThan(mainWidth * 0.6)
  })

  test('the sales order page shows its embed under Details', async ({ page, request }) => {
    const title = `TC051 order card ${stamp}`
    await createEmbed(request, {
      hostSpotId: ORDER,
      artifactId: reportIds.order,
      paramBindings: { orderId: { source: 'record-field', recordField: 'id' } },
      displayTitle: title,
    })
    await login(page, 'admin')
    await page.goto(`/backend/sales/orders/${orderId}`)
    const card = cardTitled(page, title)
    await expect(card).toBeVisible({ timeout: 30_000 })
    await card.scrollIntoViewIfNeeded()
    await expect(card.locator('dd')).toHaveText('1', { timeout: 30_000 })
    const underDetails = await analytics(page).evaluate((node) => {
      const heading = Array.from(document.querySelectorAll('p')).find((element) => element.textContent?.trim() === 'Details')
      return Boolean(heading?.parentElement?.contains(node) && (heading.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING))
    })
    expect(underDetails, 'the Analytics section renders inside the Details block, below its fields').toBe(true)
  })
})
