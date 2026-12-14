import { test, expect, type APIRequestContext, type Page } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/modules/core/__integration__/helpers/authFixtures'
import { getTokenContext } from '@open-mercato/core/modules/core/__integration__/helpers/generalFixtures'

/**
 * TC-REPORTS-047: grouped Details (spec `2026-12-11-reports-review-feedback-round-2.md`, P2.4–P2.6).
 *
 *  1. API: `details: true` on preview and run returns the records of every returned group; each record
 *     sits under the group it belongs to, a NULL group gets its records too, subtotal / total rows get none.
 *  2. API: a restricted Details field (`primary_email`, `customers.view_pii`) is hidden for a user without the
 *     feature (`details.hiddenFields`); the report still runs and the other Details columns stay.
 *  3. UI: the builder's Details zone adds a field to `definition.fields`; the result has no per-row
 *     "Show records" button; "Show details" lists the records indented under each group with record links,
 *     is kept in `?details=1` and survives a reload.
 */

type FolderItem = { id: string; kind: string; ownedByViewer?: boolean }
type Row = Record<string, unknown>
type Details = { rows: Row[]; fields: string[]; truncated: boolean; cap: number; hiddenFields?: string[] }
type RunBody = { rows?: Row[]; details?: Details; error?: unknown }

test.describe('TC-REPORTS-047: grouped Details', () => {
  test.describe.configure({ timeout: 180_000, retries: 0 })
  const source = `qa-det-047-${Date.now().toString(36)}`
  const name = (key: string) => `TC047 ${key} ${source}`
  const restricted = { email: `tc047-restricted-${Date.now().toString(36)}@example.com`, password: 'Tc047-Passw0rd!' }
  let token = ''
  let restrictedToken = ''
  let folderId = ''
  let roleId = ''
  let userId = ''
  const reportIds: string[] = []
  const dealIds: string[] = []
  const companyIds: Record<string, string> = {}

  const COMPANIES = [
    { key: 'alpha-1', stage: 'qa-047-alpha' },
    { key: 'alpha-2', stage: 'qa-047-alpha' },
    { key: 'beta-1', stage: 'qa-047-beta' },
    { key: 'none-1', stage: null },
  ] as const
  const DEALS = [
    { key: 'open-1', status: 'open', valueAmount: 100 },
    { key: 'open-2', status: 'open', valueAmount: 200 },
    { key: 'won-1', status: 'won', valueAmount: 300 },
  ] as const

  test.beforeAll(async ({ request }) => {
    test.setTimeout(180_000)
    token = await getAuthToken(request)
    const { organizationId, tenantId } = getTokenContext(token)
    const folders = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })
    folderId = ((await folders.json()) as { items: FolderItem[] }).items.find((folder) => folder.kind === 'private' && folder.ownedByViewer)!.id

    for (const company of COMPANIES) {
      const response = await apiRequest(request, 'POST', '/api/customers/companies', {
        token,
        data: {
          displayName: name(company.key),
          source,
          primaryEmail: `${company.key}-${source}@example.com`,
          ...(company.stage ? { lifecycleStage: company.stage } : {}),
        },
      })
      expect(response.ok(), `company ${company.key}: ${await response.text()}`).toBe(true)
      companyIds[company.key] = ((await response.json()) as { id: string }).id
    }
    for (const deal of DEALS) {
      const { key, ...data } = deal
      const response = await apiRequest(request, 'POST', '/api/customers/deals', { token, data: { title: name(key), source, valueCurrency: 'USD', ...data } })
      expect(response.ok(), `deal ${key}: ${await response.text()}`).toBe(true)
      dealIds.push(((await response.json()) as { id: string }).id)
    }

    // Reads companies and authors reports, but may not see personal data (`customers.view_pii`).
    const roleName = `TC047 restricted ${source}`
    roleId = await createRoleFixture(request, token, { name: roleName, tenantId })
    await setRoleAclFeatures(request, token, {
      roleId,
      features: ['reports.view', 'reports.author', 'customers.people.view', 'customers.companies.view'],
    })
    userId = await createUserFixture(request, token, { email: restricted.email, password: restricted.password, organizationId, roles: [roleName] })
    restrictedToken = await getAuthToken(request, restricted.email, restricted.password)
  })

  test.afterAll(async ({ request }) => {
    for (const id of reportIds) await deleteEntityByBody(request, token, '/api/reports/reports', id).catch(() => undefined)
    for (const id of dealIds) await deleteEntityByBody(request, token, '/api/customers/deals', id).catch(() => undefined)
    for (const id of Object.values(companyIds)) await deleteEntityByBody(request, token, '/api/customers/companies', id).catch(() => undefined)
    if (userId) await deleteUserIfExists(request, token, userId)
    if (roleId) await deleteRoleIfExists(request, token, roleId)
  })

  const SRC = () => ({ kind: 'literal', field: 'source', op: 'eq', value: source })

  const create = async (request: APIRequestContext, key: string, datasetId: string, definition: Record<string, unknown>) => {
    const response = await apiRequest(request, 'POST', '/api/reports/reports', {
      token,
      data: { folderId, name: name(key), type: definition.type, datasetId, definition },
    })
    expect(response.status(), await response.text()).toBe(201)
    const id = ((await response.json()) as { id: string }).id
    reportIds.push(id)
    return id
  }
  const preview = async (request: APIRequestContext, as: string, datasetId: string, definition: Record<string, unknown>) => {
    const response = await apiRequest(request, 'POST', '/api/reports/preview', {
      token: as,
      data: { datasetId, definition, limit: 100, details: true, timeZone: 'UTC' },
    })
    return { status: response.status(), body: (await response.json().catch(() => ({}))) as RunBody }
  }
  const run = async (request: APIRequestContext, id: string, details: boolean) => {
    const response = await apiRequest(request, 'POST', `/api/reports/reports/${id}/run`, { token, data: { mode: 'sync', details, timeZone: 'UTC' } })
    return { status: response.status(), body: (await response.json().catch(() => ({}))) as RunBody }
  }
  const stageOf = (displayName: unknown): string | null | undefined => {
    const company = COMPANIES.find((entry) => name(entry.key) === displayName)
    return company ? company.stage : undefined
  }

  const byStage = {
    type: 'grouped',
    fields: ['display_name', 'primary_email'],
    groupBy: ['lifecycle_stage'],
    measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
    filters: [SRC(), { kind: 'literal', field: 'kind', op: 'eq', value: 'company' }],
    sort: [],
  }

  test('details rows match group membership, NULL group included, none for subtotal and total rows', async ({ request }) => {
    const out = await preview(request, token, 'customers.entities', byStage)
    expect(out.status, JSON.stringify(out.body)).toBe(200)
    const rows = out.body.rows!
    const details = out.body.details!
    expect(details.fields).toEqual(['display_name', 'primary_email'])
    expect(details.truncated).toBe(false)
    expect(details.rows).toHaveLength(COMPANIES.length)
    for (const detail of details.rows) {
      const group = rows[Number(detail._group)]
      expect(group, `group of ${String(detail.display_name)}`).toBeTruthy()
      expect(group.lifecycle_stage ?? null).toBe(stageOf(detail.display_name))
      expect(typeof detail.id).toBe('string')
      expect(String(detail.primary_email)).toContain(source)
    }
    expect(new Set(details.rows.map((row) => row.display_name))).toEqual(new Set(COMPANIES.map((company) => name(company.key))))

    // Subtotals and the grand total get no Details rows.
    const twoKeys = { ...byStage, groupBy: ['lifecycle_stage', 'kind'], showSubtotals: true, showGrandTotal: true }
    const rolled = await preview(request, token, 'customers.entities', twoKeys)
    expect(rolled.status, JSON.stringify(rolled.body)).toBe(200)
    expect(rolled.body.rows!.some((row) => row._level === -1)).toBe(true)
    expect(rolled.body.details!.rows).toHaveLength(COMPANIES.length)
    for (const detail of rolled.body.details!.rows) {
      const group = rolled.body.rows![Number(detail._group)]
      expect(group._level === undefined || group._level === 0, 'details sit under innermost groups only').toBe(true)
    }

    // A saved report: run with and without details.
    const id = await create(request, 'by stage', 'customers.entities', byStage)
    const aggregated = await run(request, id, false)
    expect(aggregated.status, JSON.stringify(aggregated.body)).toBe(200)
    expect(aggregated.body.details).toBeUndefined()
    const detailed = await run(request, id, true)
    expect(detailed.status, JSON.stringify(detailed.body)).toBe(200)
    expect(detailed.body.details!.rows).toHaveLength(COMPANIES.length)
    expect(detailed.body.details!.cap).toBeGreaterThan(0)
  })

  test('a restricted Details field is hidden, the report still runs', async ({ request }) => {
    const out = await preview(request, restrictedToken, 'customers.entities', byStage)
    expect(out.status, JSON.stringify(out.body)).toBe(200)
    const details = out.body.details!
    expect(details.hiddenFields).toEqual(['primary_email'])
    expect(details.fields).toEqual(['display_name'])
    expect(details.rows).toHaveLength(COMPANIES.length)
    for (const detail of details.rows) expect(detail).not.toHaveProperty('primary_email')
    expect(JSON.stringify(out.body)).not.toContain(`@example.com`)
    // A group key the user may not see is still refused: only Details degrade.
    const refused = await preview(request, restrictedToken, 'customers.entities', { ...byStage, groupBy: ['primary_email'] })
    expect(refused.status).toBe(403)
  })

  const openBuilder = async (page: Page, id: string) => {
    await page.goto(`/backend/reports/${id}?view=configure`)
    await page.getByRole('combobox', { name: 'Report type' }).waitFor()
  }
  const save = async (page: Page) => {
    const saved = page.waitForResponse((response) => response.url().includes('/api/reports/reports') && response.request().method() === 'PUT')
    await page.locator('main').getByRole('button', { name: 'Save', exact: true }).first().click()
    expect((await saved).status()).toBe(200)
    await expect(page.getByText('Report saved.').last()).toBeVisible()
  }

  test('builder Details zone, "Show details" toggle, ?details=1 and no per-row "Show records"', async ({ page, request }) => {
    const id = await create(request, 'deals by status', 'customers.deals', {
      type: 'grouped',
      fields: [],
      groupBy: ['status'],
      measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
      filters: [SRC()],
      sort: [],
    })
    await login(page, 'admin')
    await openBuilder(page, id)
    const zone = page.getByTestId('reports-details-zone')
    await expect(zone).toBeVisible()
    await zone.getByRole('button', { name: 'Add field', exact: true }).click()
    await page.locator('button').filter({ hasText: /^.*title · / }).first().click()
    await expect(zone).toContainText('title')
    await save(page)
    const stored = await apiRequest(request, 'GET', `/api/reports/reports?id=${id}&pageSize=1`, { token })
    expect(((await stored.json()) as { items: Array<{ definition: { fields: string[] } }> }).items[0].definition.fields).toEqual(['title'])

    await page.getByRole('button', { name: 'Run', exact: true }).first().click()
    await expect(page.getByRole('tab', { name: 'Report', exact: true })).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByTestId('reports-result-row')).toHaveCount(2, { timeout: 30_000 })
    await expect(page.getByTestId('reports-show-records')).toHaveCount(0)
    await expect(page.getByTestId('reports-result-detail-row')).toHaveCount(0)

    await page.getByTestId('reports-show-details-toggle').click()
    await expect(page).toHaveURL(/[?&]details=1/)
    const detailRows = page.getByTestId('reports-result-detail-row')
    await expect(detailRows).toHaveCount(DEALS.length, { timeout: 30_000 })
    for (const deal of DEALS) await expect(detailRows.filter({ hasText: name(deal.key) })).toHaveCount(1)
    const link = page.getByTestId('reports-result-detail-link').first()
    await expect(link).toHaveAttribute('href', /^\/backend\/customers\/deals\/[0-9a-f-]{36}$/)

    // The URL keeps the toggle: a reload shows the Details rows again.
    await page.goto(`/backend/reports/${id}?details=1`)
    await expect(page.getByTestId('reports-result-detail-row')).toHaveCount(DEALS.length, { timeout: 30_000 })
    await expect(page.getByTestId('reports-show-details-toggle')).toHaveAttribute('aria-checked', 'true')
  })
})
