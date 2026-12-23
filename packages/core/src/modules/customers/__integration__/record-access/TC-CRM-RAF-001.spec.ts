import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { createDealFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-CRM-RAF-001: record access seams enforced end-to-end
 * Source: .ai/specs/2026-12-10-record-access-extension-seams.md → Testing (integration).
 *
 * Needs the app AND the Playwright process started with `OM_ENABLE_TEST_RECORD_ACCESS_FIXTURE=1`
 * (folder `meta.ts` excludes the spec otherwise). The fixture provider
 * (`customers/lib/testing/recordAccessFixture.ts`) governs only users holding a role named
 * `RAF-GOVERNED-*`: they read deals that are unassigned or their own, and `value_amount` is masked
 * and cannot be filtered or sorted on. Every other principal stays unrestricted.
 */

const PASSWORD = 'QaValid1!Pass'
const MASK = '••••'
const GOVERNED_ROLE_PREFIX = 'RAF-GOVERNED-'
const VISIBLE_AMOUNT = 424242.17
const HIDDEN_AMOUNT = 535353.29
const LINE_AMOUNT = '313.37'
const SEARCH_POLL_TIMEOUT_MS = 30_000

type DealRow = {
  id?: string; title?: string; updatedAt?: string; value_amount?: unknown; valueAmount?: unknown
  calculated_value_amount?: unknown; calculatedValue?: unknown
}
type ListBody = { items?: DealRow[] }
type DetailBody = { deal?: DealRow & { _access?: { fields?: Record<string, string> } } }
type SearchBody = { results?: Array<{ entityId?: string; recordId?: string }> }

type Fixture = {
  stamp: string
  adminToken: string
  governedToken: string
  governedEmail: string
  visibleDealId: string
  hiddenDealId: string
}

async function listDeals(request: APIRequestContext, token: string, query: Record<string, string>) {
  const params = new URLSearchParams({ pageSize: '100', ...query })
  const response = await apiRequest(request, 'GET', `/api/customers/deals?${params.toString()}`, { token })
  return { status: response.status(), body: (await readJsonSafe<ListBody>(response)) ?? {}, response }
}

function idsOf(rows: DealRow[] | undefined): string[] {
  return (rows ?? []).map((row) => String(row.id ?? '')).filter((id) => id.length > 0).sort()
}

async function searchDealIds(request: APIRequestContext, token: string, query: string): Promise<string[] | null> {
  const params = new URLSearchParams({ q: query, limit: '50', entityTypes: 'customers:customer_deal', strategies: 'tokens' })
  const response = await apiRequest(request, 'GET', `/api/search/search?${params.toString()}`, { token })
  if (response.status() !== 200) return null
  const body = (await readJsonSafe<SearchBody>(response)) ?? {}
  return (body.results ?? []).map((result) => String(result.recordId ?? '')).filter((id) => id.length > 0)
}

async function createFixture(request: APIRequestContext, cleanup: Array<() => Promise<void>>): Promise<Fixture> {
  const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`
  const adminToken = await getAuthToken(request, 'admin')
  const superadminToken = await getAuthToken(request, 'superadmin')
  const { tenantId, organizationId, userId: adminUserId } = getTokenScope(adminToken)

  const visibleDealId = await createDealFixture(request, adminToken, {
    title: `RAF visible ${stamp}`,
    valueAmount: VISIBLE_AMOUNT,
    valueCurrency: 'USD',
  })
  cleanup.push(() => deleteEntityIfExists(request, adminToken, '/api/customers/deals', visibleDealId))
  const hiddenDealId = await createDealFixture(request, adminToken, {
    title: `RAF hidden ${stamp}`,
    valueAmount: HIDDEN_AMOUNT,
    valueCurrency: 'USD',
    ownerUserId: adminUserId,
  })
  cleanup.push(() => deleteEntityIfExists(request, adminToken, '/api/customers/deals', hiddenDealId))

  const roleId = await createRoleFixture(request, superadminToken, { tenantId, name: `${GOVERNED_ROLE_PREFIX}${stamp}` })
  cleanup.push(() => deleteRoleIfExists(request, superadminToken, roleId))
  await setRoleAclFeatures(request, superadminToken, {
    roleId,
    features: [
      'customers.deals.view',
      'customers.deals.manage',
      'customers.people.view',
      'customers.companies.view',
      'customers.widgets.new-deals',
      'dashboards.view',
      'search.view',
    ],
    organizations: null,
  })
  const governedEmail = `raf-${stamp}@test.invalid`
  const governedUserId = await createUserFixture(request, superadminToken, {
    email: governedEmail,
    password: PASSWORD,
    organizationId,
    roles: [roleId],
    name: `RAF governed ${stamp}`,
  })
  cleanup.unshift(() => deleteUserIfExists(request, superadminToken, governedUserId))
  const governedToken = await getAuthToken(request, governedEmail, PASSWORD)

  return { stamp, adminToken, governedToken, governedEmail, visibleDealId, hiddenDealId }
}

async function runCleanup(cleanup: Array<() => Promise<void>>): Promise<void> {
  for (const step of cleanup) {
    await step().catch(() => undefined)
  }
}

async function loginWithCredentials(page: Page, email: string, token: string): Promise<void> {
  const baseUrl = process.env.BASE_URL || 'http://localhost:3000'
  const { tenantId, organizationId } = getTokenScope(token)
  await page.context().addCookies([
    { name: 'om_demo_notice_ack', value: 'ack', url: baseUrl, sameSite: 'Lax' },
    { name: 'om_cookie_notice_ack', value: 'ack', url: baseUrl, sameSite: 'Lax' },
    { name: 'om_feedback_suppress', value: '1', url: baseUrl, sameSite: 'Lax' },
    { name: 'om_selected_tenant', value: tenantId, url: baseUrl, sameSite: 'Lax' },
    { name: 'om_selected_org', value: organizationId, url: baseUrl, sameSite: 'Lax' },
  ])
  const form = new URLSearchParams({ email, password: PASSWORD })
  const response = await page.request.post('/api/auth/login', {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    data: form.toString(),
  })
  expect(response.ok(), `POST /api/auth/login returned ${response.status()}`).toBe(true)
}

test.describe('TC-CRM-RAF-001: record access provider enforced on customers deals', () => {
  test.describe.configure({ timeout: 120_000 })

  test('list, detail, export, search and dashboard widget honour row and field decisions', async ({ request }) => {
    const cleanup: Array<() => Promise<void>> = []
    try {
      const fixture = await createFixture(request, cleanup)
      const scopedQuery = { search: fixture.stamp }
      const linesPath = '/api/customers/deal-line-items'
      const reviewed = await readJsonSafe<DetailBody>(
        await apiRequest(request, 'GET', `/api/customers/deals/${fixture.visibleDealId}`, { token: fixture.adminToken }),
      )
      const line = await apiRequest(request, 'POST', linesPath, { token: fixture.adminToken, data: {
        dealId: fixture.visibleDealId, clientMutationId: randomUUID(), expectedDealUpdatedAt: reviewed?.deal?.updatedAt,
        name: 'RAF line', quantity: '1', unitPrice: { amount: LINE_AMOUNT, currencyCode: 'USD' },
      } })
      expect(line.status(), await line.text()).toBe(201)

      const adminList = await listDeals(request, fixture.adminToken, scopedQuery)
      expect(adminList.status).toBe(200)
      expect(idsOf(adminList.body.items)).toEqual([fixture.visibleDealId, fixture.hiddenDealId].sort())
      const adminVisibleRow = (adminList.body.items ?? []).find((row) => row.id === fixture.visibleDealId)
      expect(String(adminVisibleRow?.value_amount ?? '')).not.toBe(MASK)
      expect(Number(adminVisibleRow?.calculated_value_amount)).toBe(Number(LINE_AMOUNT))

      const governedList = await listDeals(request, fixture.governedToken, scopedQuery)
      expect(governedList.status).toBe(200)
      expect(idsOf(governedList.body.items)).toEqual([fixture.visibleDealId])
      expect(governedList.body.items?.[0]?.value_amount).toBe(MASK)
      expect(JSON.stringify(governedList.body), 'line totals must not reveal a masked amount').not.toContain(LINE_AMOUNT)
      const governedLines = await apiRequest(request, 'GET', `${linesPath}?dealId=${fixture.visibleDealId}`, { token: fixture.governedToken })
      expect(governedLines.status()).toBe(404)

      const hiddenDetail = await apiRequest(request, 'GET', `/api/customers/deals/${fixture.hiddenDealId}`, { token: fixture.governedToken })
      expect(hiddenDetail.status(), 'an unreadable deal must answer 404').toBe(404)
      const visibleDetail = await apiRequest(request, 'GET', `/api/customers/deals/${fixture.visibleDealId}`, { token: fixture.governedToken })
      expect(visibleDetail.status()).toBe(200)
      const visibleBody = (await readJsonSafe<DetailBody>(visibleDetail)) ?? {}
      expect(visibleBody.deal?.valueAmount).toBe(MASK)
      expect(visibleBody.deal?.calculatedValue).toBeNull()
      expect(visibleBody.deal?._access?.fields?.valueAmount).toBe('masked')
      const adminDetail = await apiRequest(request, 'GET', `/api/customers/deals/${fixture.hiddenDealId}`, { token: fixture.adminToken })
      expect(adminDetail.status(), 'an ungoverned principal keeps reading the deal').toBe(200)

      const governedExport = await listDeals(request, fixture.governedToken, { ...scopedQuery, format: 'json' })
      expect(governedExport.status).toBe(200)
      const exportText = await governedExport.response.text()
      expect(exportText).toContain(fixture.visibleDealId)
      expect(exportText).not.toContain(fixture.hiddenDealId)
      expect(exportText).not.toContain(String(VISIBLE_AMOUNT))
      expect(exportText).not.toContain(LINE_AMOUNT)
      const fullExport = await listDeals(request, fixture.governedToken, { format: 'json', exportScope: 'full' })
      expect(fullExport.status).toBe(200)
      expect(await fullExport.response.text()).not.toContain(fixture.hiddenDealId)

      const filterDenied = await listDeals(request, fixture.governedToken, {
        'filter[conditions][0][field]': 'value_amount',
        'filter[conditions][0][op]': 'greater_than',
        'filter[conditions][0][value]': '0',
      })
      expect(filterDenied.status, 'filtering by a masked field must be rejected').toBe(403)
      expect((filterDenied.body as { code?: string }).code).toBe('ACCESS_FIELD_QUERY_DENIED')
      const calculatedFilter = await listDeals(request, fixture.governedToken, {
        'filter[conditions][0][field]': 'calculated_value_amount',
        'filter[conditions][0][op]': 'greater_than',
        'filter[conditions][0][value]': '0',
      })
      expect(calculatedFilter.status, 'the calculated amount must not be filterable either').toBe(400)
      const sortDenied = await listDeals(request, fixture.governedToken, { sortField: 'value', sortDir: 'desc' })
      expect(sortDenied.status, 'sorting by a masked field must be rejected').toBe(403)
      const adminSort = await listDeals(request, fixture.adminToken, { ...scopedQuery, sortField: 'value', sortDir: 'desc' })
      expect(adminSort.status, 'an ungoverned principal may still sort by the field').toBe(200)

      await expect
        .poll(async () => {
          const ids = await searchDealIds(request, fixture.adminToken, fixture.stamp)
          return ids !== null && ids.includes(fixture.visibleDealId) && ids.includes(fixture.hiddenDealId)
        }, { message: 'admin search should index both deals', timeout: SEARCH_POLL_TIMEOUT_MS })
        .toBe(true)
      const governedSearch = await searchDealIds(request, fixture.governedToken, fixture.stamp)
      expect(governedSearch).not.toBeNull()
      expect(governedSearch).toContain(fixture.visibleDealId)
      expect(governedSearch).not.toContain(fixture.hiddenDealId)

      const widget = await apiRequest(request, 'GET', '/api/customers/dashboard/widgets/new-deals?limit=20', { token: fixture.governedToken })
      expect(widget.status()).toBe(200)
      const widgetBody = (await readJsonSafe<ListBody>(widget)) ?? {}
      const widgetIds = idsOf(widgetBody.items)
      expect(widgetIds).not.toContain(fixture.hiddenDealId)
      const widgetVisible = (widgetBody.items ?? []).find((row) => row.id === fixture.visibleDealId)
      if (widgetVisible) expect(widgetVisible.valueAmount).toBe(MASK)
    } finally {
      await runCleanup(cleanup)
    }
  })

  test('deal edit form renders the masked field read-only from _access', async ({ page, request }) => {
    const cleanup: Array<() => Promise<void>> = []
    try {
      const fixture = await createFixture(request, cleanup)
      await loginWithCredentials(page, fixture.governedEmail, fixture.governedToken)
      await page.goto(`/backend/customers/deals/${fixture.visibleDealId}`, { waitUntil: 'domcontentloaded' })
      await expect(page.getByRole('heading', { name: `RAF visible ${fixture.stamp}` })).toBeVisible({ timeout: 30_000 })
      const expandFormPanel = page.getByRole('button', { name: 'Expand form panel' })
      if (await expandFormPanel.isVisible().catch(() => false)) await expandFormPanel.click()
      const amountInput = page.locator('[data-crud-field-id="valueAmount"]').locator('input').first()
      await expect(amountInput).toBeVisible({ timeout: 30_000 })
      await expect(amountInput).toBeDisabled()
      const titleInput = page.locator('[data-crud-field-id="title"]').locator('input').first()
      await expect(titleInput).toBeEnabled()
      await test.info().attach('deal-form-masked-amount', { body: await page.screenshot({ fullPage: false }), contentType: 'image/png' })
    } finally {
      await runCleanup(cleanup)
    }
  })
})
