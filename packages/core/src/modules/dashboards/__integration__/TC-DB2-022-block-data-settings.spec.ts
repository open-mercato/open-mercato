import { expect, test, type APIRequestContext } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { createDealFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-DB2-022: a block's filters, order and date are set in its settings and the block names its date.
 *
 * Phase 2 of `.ai/specs/2026-11-26-dashboard-v2-filters-and-date-meaning.md`. Opens a saved view
 * with a deals block, narrows it to one status, orders it from the smallest group, counts by the
 * expected close date, saves the view and checks what was stored and what the block shows after a reload.
 *
 * Self-contained: the view and the deal are created here; the caller's layout is written back and
 * the deal deleted in `finally`.
 */

const LAYOUT = '/api/dashboards/layout'
const DEALS = '/api/customers/deals'
const CUSTOM_METRIC = 'dashboards.analytics.customMetric'
const BLOCK_TITLE = 'QA deals by status'

type LayoutItem = { id: string; widgetId: string; order: number; query?: unknown; [key: string]: unknown }
type LayoutEnvelope = {
  items?: LayoutItem[]
  preferences?: unknown
  presets?: Array<{ id: string; name: string; items: LayoutItem[] }>
  activePresetId?: string
  homeDefault?: string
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
    ...(original.preferences ? { preferences: original.preferences } : {}),
    presets: original.presets ?? [],
    ...(original.activePresetId ? { activePresetId: original.activePresetId } : {}),
    ...(original.homeDefault ? { homeDefault: original.homeDefault } : {}),
  }
}

test.describe('TC-DB2-022: block data settings', () => {
  test('TC-DB2-022: filter, order and date set on a block are saved and the block names its date', async ({ page, request }) => {
    test.setTimeout(240_000)
    page.setDefaultTimeout(30_000)
    const token = await getAuthToken(request, 'admin')
    const original = await readLayout(request, token)
    const presetId = randomUUID()
    const blockId = randomUUID()
    let dealId: string | null = null

    const block: LayoutItem = {
      id: blockId,
      widgetId: CUSTOM_METRIC,
      order: 0,
      size: 'md',
      settings: {
        entityType: 'customers:deals',
        metricField: 'id',
        aggregate: 'count',
        groupByField: 'status',
        granularity: null,
        limit: 10,
        visualization: 'bar',
        title: BLOCK_TITLE,
        dateRangeMode: 'global',
        dateRangePreset: null,
      },
    }

    try {
      dealId = await createDealFixture(request, token, { title: `QA TC-DB2-022 ${Date.now()}`, status: 'open' })
      const saved = await apiRequest(request, 'PUT', LAYOUT, {
        token,
        data: {
          ...restorePayload(original),
          items: [block],
          presets: [...(original.presets ?? []), { id: presetId, name: `QA TC-DB2-022 ${Date.now()}`, items: [block] }],
          activePresetId: presetId,
          homeDefault: presetId,
        },
      })
      expect(saved.status()).toBe(200)

      await login(page, 'admin')
      await page.goto('/backend', { waitUntil: 'domcontentloaded' })

      const card = page.locator('section').filter({ has: page.getByRole('heading', { name: BLOCK_TITLE, exact: true }) }).first()
      await expect(card).toBeVisible({ timeout: 60_000 })
      await expect(card.locator('[data-slot=tile-date]'), 'the block names the date it counts by').toHaveText('Created date', { timeout: 30_000 })

      await card.getByRole('button', { name: /customize/i }).first().click()
      const dataSection = page.locator('[data-slot=block-data-section]')
      await expect(dataSection).toBeVisible({ timeout: 30_000 })

      const popover = page.locator('[data-radix-popper-content-wrapper]').last()
      await dataSection.locator('[data-slot=filter-add]').click()
      await popover.getByRole('button', { name: 'Deal status' }).click()
      await popover.locator('label').filter({ hasText: /^Open$/ }).click()
      await page.keyboard.press('Escape')
      const pill = dataSection.locator('[data-slot=filter-pill]')
      await expect(pill, 'the applied filter stays visible as a pill').toHaveCount(1)
      await expect(pill).toContainText('Deal status')
      await expect(pill).toContainText('Open')

      await dataSection.getByRole('combobox', { name: 'Order' }).click()
      await page.getByRole('option', { name: 'Smallest first' }).click()
      await dataSection.getByRole('combobox', { name: 'Date' }).click()
      await page.getByRole('option', { name: 'Expected close date' }).click()

      await page.getByRole('button', { name: 'Done', exact: true }).click()
      await page.getByRole('button', { name: 'Save', exact: true }).click()

      await expect(async () => {
        const stored = await readLayout(request, token)
        expect(stored.items?.find((item) => item.id === blockId)?.query).toEqual({
          entityType: 'customers:deals',
          filters: [{ filterId: 'status', operator: 'in', values: ['open'] }],
          dateField: 'expectedCloseAt',
          sort: { by: 'value', direction: 'asc' },
        })
      }).toPass({ timeout: 30_000 })

      await page.reload({ waitUntil: 'domcontentloaded' })
      await expect(card.locator('[data-slot=tile-date]')).toHaveText('Expected close date', { timeout: 60_000 })
      await expect(card.locator('[data-slot=block-filter-count]'), 'the block shows that it has its own filter').toContainText('1')

      // Observe only the legacy page. A late v2 request must not satisfy this assertion.
      const legacyPage = await page.context().newPage()
      type DealsBatch = { requests: Array<{ request: { entityType: string } }> }
      const legacyBatch = legacyPage.waitForRequest((request) => {
        if (request.method() !== 'POST' || !request.url().includes('/api/dashboards/widgets/data/batch')) return false
        const batch = request.postDataJSON() as DealsBatch
        return batch.requests.some(({ request }) => request.entityType === 'customers:deals')
      })
      await legacyPage.goto('/backend/dashboard/legacy', { waitUntil: 'domcontentloaded' })
      const payload = (await legacyBatch).postDataJSON() as DealsBatch
      await legacyPage.close()
      expect(payload.requests.find(({ request }) => request.entityType === 'customers:deals')?.request).toMatchObject({
        fieldFilters: [{ filterId: 'status', operator: 'in', values: ['open'] }],
        dateRange: { field: 'expectedCloseAt' },
        groupBy: { field: 'status', sort: { by: 'value', direction: 'asc' } },
      })
    } finally {
      await apiRequest(request, 'PUT', LAYOUT, { token, data: restorePayload(original) })
      await deleteEntityIfExists(request, token, DEALS, dealId)
    }
  })
})
