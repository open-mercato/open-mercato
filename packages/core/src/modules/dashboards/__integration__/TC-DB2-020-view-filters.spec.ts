import { expect, test, type APIRequestContext } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { createDealFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-DB2-020: a filter of the whole view narrows the blocks that can apply it and marks the rest.
 *
 * Phase 3 of `.ai/specs/2026-11-26-dashboard-v2-filters-and-date-meaning.md`. Opens a saved view
 * with a deals block, an orders block and a deals list, narrows the view to one owner and checks
 * that the deals number equals the governed count for that owner, that the blocks the filter cannot
 * reach say so, that the filter stays visible as a pill, is stored with the view, survives a reload,
 * can be turned into an exclusion and can be removed.
 *
 * Self-contained: the deals and the view are created here; the caller's layout is written back and
 * the deals deleted in `finally`.
 */

const LAYOUT = '/api/dashboards/layout'
const DEALS = '/api/customers/deals'
const WIDGET_DATA = '/api/dashboards/widgets/data'
const FILTER_VALUES = '/api/dashboards/analytics/filter-values'
const CUSTOM_METRIC = 'dashboards.analytics.customMetric'
const ORDERS_KPI = 'dashboards.analytics.ordersKpi'
const NEW_DEALS = 'customers.dashboard.newDeals'
const DEALS_BLOCK = 'QA owned deals'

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

test.describe('TC-DB2-020: view filters', () => {
  test('TC-DB2-020: an owner filter narrows the deals block, marks the others and is stored with the view', async ({ page, request }) => {
    test.setTimeout(300_000)
    page.setDefaultTimeout(30_000)
    const token = await getAuthToken(request, 'admin')
    const adminId = userIdFromToken(token)
    const original = await readLayout(request, token)
    const presetId = randomUUID()
    const dealIds: string[] = []
    const stamp = Date.now()
    const dateRange = { preset: 'last_30_days', compare: 'previous_period' }
    const items: LayoutItem[] = [
      {
        id: randomUUID(),
        widgetId: CUSTOM_METRIC,
        order: 0,
        size: 'sm',
        settings: { entityType: 'customers:deals', metricField: 'id', aggregate: 'count', groupByField: null, granularity: null, limit: 10, visualization: 'kpi', title: DEALS_BLOCK, dateRangeMode: 'global', dateRangePreset: null },
      },
      { id: randomUUID(), widgetId: ORDERS_KPI, order: 1, size: 'sm' },
      { id: randomUUID(), widgetId: NEW_DEALS, order: 2, size: 'md' },
    ]

    try {
      dealIds.push(await createDealFixture(request, token, { title: `QA TC-DB2-020 owned a ${stamp}`, status: 'open', ownerUserId: adminId }))
      dealIds.push(await createDealFixture(request, token, { title: `QA TC-DB2-020 owned b ${stamp}`, status: 'open', ownerUserId: adminId }))
      dealIds.push(await createDealFixture(request, token, { title: `QA TC-DB2-020 unowned ${stamp}`, status: 'open' }))

      const saved = await apiRequest(request, 'PUT', LAYOUT, {
        token,
        data: {
          items,
          preferences: { dateRange, viewFilters: original.preferences?.viewFilters ?? {} },
          presets: [...(original.presets ?? []), { id: presetId, name: `QA TC-DB2-020 ${stamp}`, items, preferences: { dateRange } }],
          activePresetId: presetId,
          homeDefault: presetId,
        },
      })
      expect(saved.status()).toBe(200)

      const ownedResponse = await apiRequest(request, 'POST', WIDGET_DATA, {
        token,
        data: {
          entityType: 'customers:deals',
          metric: { field: 'id', aggregate: 'count' },
          dateRange: { field: 'createdAt', preset: 'last_30_days' },
          viewFilters: [{ dimension: 'owner', operator: 'in', values: [adminId] }],
        },
      })
      const ownedCount = (await readJsonSafe<{ value?: number }>(ownedResponse))?.value
      expect(typeof ownedCount === 'number' && ownedCount >= 2, 'the governed count includes the two owned deals').toBeTruthy()

      await login(page, 'admin')
      await page.goto('/backend', { waitUntil: 'domcontentloaded' })

      const card = (title: string) => page.locator('section').filter({ has: page.getByRole('heading', { name: title, exact: true }) }).first()
      await expect(card(DEALS_BLOCK)).toBeVisible({ timeout: 60_000 })

      const valuesResponse = await apiRequest(request, 'POST', FILTER_VALUES, {
        token,
        data: { entityTypes: ['customers:deals'], dimension: 'owner' },
      })
      const ownerLabel = (await readJsonSafe<{ items?: Array<{ value: string; label: string }> }>(valuesResponse))?.items?.find((item) => item.value === adminId)?.label
      expect(ownerLabel, 'the admin is offered as an owner').toBeTruthy()

      const row = page.locator('[data-slot=view-filter-row]')
      const popover = page.locator('[data-radix-popper-content-wrapper]').last()
      await expect(row.locator('[data-slot=filter-add]'), 'the view offers filters once its blocks have loaded').toBeVisible({ timeout: 60_000 })
      await row.locator('[data-slot=filter-add]').click()
      await popover.getByRole('button', { name: 'Owner' }).click()
      await popover.locator('label').filter({ hasText: ownerLabel as string }).first().click()
      await page.keyboard.press('Escape')

      const pill = row.locator('[data-slot=filter-pill]')
      await expect(pill, 'the applied filter is visible in the bar').toHaveCount(1)
      await expect(pill).toContainText('Owner')
      await expect(pill).toContainText(ownerLabel as string)
      await expect(card(DEALS_BLOCK), 'the deals block shows the governed count for the chosen owner').toContainText(String(ownedCount), { timeout: 30_000 })
      await expect(card('Orders').locator('[data-slot=block-filter-skipped]'), 'orders have no owner field').toBeVisible()
      await expect(card('New Deals').locator('[data-slot=block-filter-skipped]'), 'a block with its own endpoint is not narrowed').toBeVisible()
      await expect(card(DEALS_BLOCK).locator('[data-slot=block-filter-skipped]'), 'a narrowed block carries no mark').toHaveCount(0)

      await expect(async () => {
        const stored = await readLayout(request, token)
        expect(stored.presets?.find((preset) => preset.id === presetId)?.preferences?.filters).toEqual([
          { dimension: 'owner', operator: 'in', values: [adminId] },
        ])
      }).toPass({ timeout: 30_000 })

      await page.reload({ waitUntil: 'domcontentloaded' })
      await expect(pill, 'the filter is still shown after a reload').toContainText(ownerLabel as string, { timeout: 60_000 })
      await expect(card(DEALS_BLOCK)).toContainText(String(ownedCount), { timeout: 30_000 })

      await pill.locator('[data-slot=filter-pill-condition]').click()
      await popover.getByRole('button', { name: 'is not', exact: true }).click()
      await expect(async () => {
        const stored = await readLayout(request, token)
        expect(stored.presets?.find((preset) => preset.id === presetId)?.preferences?.filters).toEqual([
          { dimension: 'owner', operator: 'not_in', values: [adminId] },
        ])
      }).toPass({ timeout: 30_000 })

      await pill.locator('[data-slot=filter-pill-remove]').click()
      await expect(pill).toHaveCount(0)
      await expect(card('Orders').locator('[data-slot=block-filter-skipped]')).toHaveCount(0)
      await expect(async () => {
        const stored = await readLayout(request, token)
        expect(stored.presets?.find((preset) => preset.id === presetId)?.preferences?.filters ?? []).toEqual([])
      }).toPass({ timeout: 30_000 })
    } finally {
      await apiRequest(request, 'PUT', LAYOUT, { token, data: restorePayload(original) })
      for (const dealId of dealIds) await deleteEntityIfExists(request, token, DEALS, dealId)
    }
  })
})
