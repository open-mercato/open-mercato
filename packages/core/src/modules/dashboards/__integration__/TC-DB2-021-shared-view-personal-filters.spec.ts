import { expect, test, type APIRequestContext } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { createDealFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-DB2-021: a recipient changes the filters of a shared view for themselves only.
 *
 * Phase 3 of `.ai/specs/2026-11-26-dashboard-v2-filters-and-date-meaning.md`. The admin shares a
 * view narrowed to one owner with the employee. The employee opens it with the admin's filter,
 * removes it for themselves, and returns to the admin's filter with Reset. The admin's view is
 * never changed.
 *
 * Self-contained: the deal, the view and its share are created here; both layouts are written back
 * and the deal deleted in `finally`.
 */

const LAYOUT = '/api/dashboards/layout'
const SHARES = '/api/dashboards/views/shares'
const DEALS = '/api/customers/deals'
const CUSTOM_METRIC = 'dashboards.analytics.customMetric'
const DEALS_BLOCK = 'QA shared deals'

type ViewFilter = { dimension: string; operator: string; values: string[] }
type LayoutItem = { id: string; widgetId: string; order: number; [key: string]: unknown }
type LayoutEnvelope = {
  items?: LayoutItem[]
  preferences?: { filters?: ViewFilter[]; viewFilters?: Record<string, ViewFilter[]>; [key: string]: unknown }
  presets?: Array<{ id: string; name: string; items: LayoutItem[]; preferences?: { filters?: ViewFilter[] } }>
  activePresetId?: string
  homeDefault?: string
}

function userIdFromToken(token: string): string {
  const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { sub?: unknown }
  expect(typeof payload.sub, 'the auth token should carry the user id').toBe('string')
  return payload.sub as string
}

async function readLayout(request: APIRequestContext, token: string): Promise<LayoutEnvelope> {
  const response = await apiRequest(request, 'GET', LAYOUT, { token })
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<{ layout?: LayoutEnvelope | LayoutItem[] }>(response)
  return Array.isArray(body?.layout) ? { items: body.layout } : body?.layout ?? {}
}

function restorePayload(original: LayoutEnvelope): Record<string, unknown> {
  return {
    items: original.items ?? [],
    preferences: { ...(original.preferences ?? {}), viewFilters: original.preferences?.viewFilters ?? {} },
    presets: original.presets ?? [],
    ...(original.activePresetId ? { activePresetId: original.activePresetId } : {}),
    ...(original.homeDefault ? { homeDefault: original.homeDefault } : {}),
  }
}

test.describe('TC-DB2-021: personal filters on a shared view', () => {
  test('TC-DB2-021: the recipient clears the filter for themselves and resets to the owner filter', async ({ page, request }) => {
    test.setTimeout(300_000)
    page.setDefaultTimeout(30_000)
    const adminToken = await getAuthToken(request, 'admin')
    const employeeToken = await getAuthToken(request, 'employee')
    const adminId = userIdFromToken(adminToken)
    const employeeId = userIdFromToken(employeeToken)
    const adminOriginal = await readLayout(request, adminToken)
    const employeeOriginal = await readLayout(request, employeeToken)
    const presetId = randomUUID()
    const viewName = `QA TC-DB2-021 ${Date.now()}`
    const personalKey = `${adminId}:${presetId}`
    const dateRange = { preset: 'last_30_days', compare: 'previous_period' }
    const filters: ViewFilter[] = [{ dimension: 'owner', operator: 'in', values: [adminId] }]
    let dealId: string | null = null
    const items: LayoutItem[] = [{
      id: randomUUID(),
      widgetId: CUSTOM_METRIC,
      order: 0,
      size: 'sm',
      settings: { entityType: 'customers:deals', metricField: 'id', aggregate: 'count', groupByField: null, granularity: null, limit: 10, visualization: 'kpi', title: DEALS_BLOCK, dateRangeMode: 'global', dateRangePreset: null },
    }]

    try {
      dealId = await createDealFixture(request, adminToken, { title: `${viewName} deal`, status: 'open', ownerUserId: adminId })
      const saved = await apiRequest(request, 'PUT', LAYOUT, {
        token: adminToken,
        data: {
          ...restorePayload(adminOriginal),
          presets: [...(adminOriginal.presets ?? []), { id: presetId, name: viewName, items, preferences: { dateRange, filters } }],
        },
      })
      expect(saved.status()).toBe(200)
      const share = await apiRequest(request, 'PUT', SHARES, {
        token: adminToken,
        data: { presetId, userIds: [employeeId], roleIds: [], everyone: false, isDefault: false },
      })
      expect(share.status()).toBe(200)

      await login(page, 'employee')
      await page.goto('/backend', { waitUntil: 'domcontentloaded' })
      const switcher = page.locator('[data-slot=view-switcher]')
      await expect(switcher).toBeVisible({ timeout: 60_000 })
      await switcher.click()
      await page.locator('[data-slot=dropdown-content]').getByRole('option').filter({ hasText: viewName }).first().click()

      const card = page.locator('section').filter({ has: page.getByRole('heading', { name: DEALS_BLOCK, exact: true }) }).first()
      await expect(card).toBeVisible({ timeout: 60_000 })
      const row = page.locator('[data-slot=view-filter-row]')
      const pill = row.locator('[data-slot=filter-pill]')
      const reset = page.locator('[data-slot=view-filters-reset]')
      await expect(pill, 'the shared view opens with the filter its owner set').toHaveCount(1, { timeout: 60_000 })
      await expect(pill).toContainText('Owner')
      await expect(reset, 'nothing to reset before the recipient changes anything').toHaveCount(0)

      await pill.locator('[data-slot=filter-pill-remove]').click()
      await expect(pill).toHaveCount(0)
      await expect(reset, 'the recipient can return to the owner filter').toBeVisible()
      await expect(async () => {
        const employeeLayout = await readLayout(request, employeeToken)
        expect(employeeLayout.preferences?.viewFilters?.[personalKey], 'the cleared set is stored for the recipient').toEqual([])
      }).toPass({ timeout: 30_000 })
      const adminLayout = await readLayout(request, adminToken)
      expect(adminLayout.presets?.find((preset) => preset.id === presetId)?.preferences?.filters, 'the owner view is untouched').toEqual(filters)

      await reset.click()
      await expect(pill).toHaveCount(1)
      await expect(reset).toHaveCount(0)
      await expect(async () => {
        const employeeLayout = await readLayout(request, employeeToken)
        expect(employeeLayout.preferences?.viewFilters ?? {}, 'Reset removes the personal set').not.toHaveProperty(personalKey)
      }).toPass({ timeout: 30_000 })
    } finally {
      await apiRequest(request, 'PUT', LAYOUT, { token: adminToken, data: restorePayload(adminOriginal) })
      await apiRequest(request, 'PUT', LAYOUT, { token: employeeToken, data: restorePayload(employeeOriginal) })
      await deleteEntityIfExists(request, adminToken, DEALS, dealId)
    }
  })
})
