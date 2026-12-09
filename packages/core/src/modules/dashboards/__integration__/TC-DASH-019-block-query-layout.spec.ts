import { expect, test, type APIRequestContext } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-DASH-019: a block's own query (filters, order, date) is stored with its layout item.
 *
 * Phase 2 of `.ai/specs/2026-11-26-dashboard-v2-filters-and-date-meaning.md`. Drives
 * PUT and GET /api/dashboards/layout: a well formed query round trips on the open view and on a
 * saved view, a query that narrows nothing is not stored, and a malformed one is refused.
 *
 * Self-contained: the caller's layout is read first and written back in `finally`.
 */

const LAYOUT = '/api/dashboards/layout'
const ORDERS_KPI = 'dashboards.analytics.ordersKpi'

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

test.describe('TC-DASH-019: block query in the dashboard layout', () => {
  test('TC-DASH-019: a block query round trips, an empty one is not stored and a malformed one is refused', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const original = await readLayout(request, token)
    const presetId = randomUUID()
    const query = {
      entityType: 'sales:orders',
      filters: [{ filterId: 'paymentStatus', operator: 'not_in', values: ['paid'], includeEmpty: true }],
      dateField: 'placedAt',
      sort: { by: 'label', direction: 'asc' },
    }
    const narrowed: LayoutItem = { id: randomUUID(), widgetId: ORDERS_KPI, order: 0, size: 'sm', query }
    const empty: LayoutItem = { id: randomUUID(), widgetId: ORDERS_KPI, order: 1, size: 'sm', query: { entityType: 'sales:orders' } }
    const plain: LayoutItem = { id: randomUUID(), widgetId: ORDERS_KPI, order: 2, size: 'sm' }
    const items = [narrowed, empty, plain]
    const presets = [...(original.presets ?? []), { id: presetId, name: `QA TC-DASH-019 ${Date.now()}`, items }]

    try {
      const saved = await apiRequest(request, 'PUT', LAYOUT, {
        token,
        data: { ...restorePayload(original), items, presets, activePresetId: presetId },
      })
      expect(saved.status(), `PUT layout should accept a block query, got ${JSON.stringify(await readJsonSafe(saved))}`).toBe(200)

      const stored = await readLayout(request, token)
      const byId = new Map((stored.items ?? []).map((item) => [item.id, item]))
      expect(byId.get(narrowed.id)?.query, 'the open view keeps the block query').toEqual(query)
      expect(byId.get(empty.id)?.query, 'a query that narrows, orders and dates nothing is not stored').toBeUndefined()
      expect(byId.get(plain.id)?.query).toBeUndefined()

      const storedPreset = stored.presets?.find((preset) => preset.id === presetId)
      expect(storedPreset?.items.find((item) => item.id === narrowed.id)?.query, 'the saved view keeps the block query').toEqual(query)

      const malformed = await apiRequest(request, 'PUT', LAYOUT, {
        token,
        data: {
          ...restorePayload(original),
          items: [{ ...narrowed, query: { ...query, filters: [{ filterId: 'paymentStatus', operator: 'like', values: ['paid'] }] } }],
        },
      })
      expect(malformed.status(), 'an unknown filter operator is refused').toBe(400)

      const afterRefusal = await readLayout(request, token)
      expect(afterRefusal.items?.find((item) => item.id === narrowed.id)?.query, 'a refused write changes nothing').toEqual(query)
    } finally {
      await apiRequest(request, 'PUT', LAYOUT, { token, data: restorePayload(original) })
    }
  })
})
