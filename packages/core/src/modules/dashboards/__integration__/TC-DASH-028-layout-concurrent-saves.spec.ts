import { expect, test, type APIRequestContext } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-DASH-028: two overlapping saves of the same dashboard layout version.
 *
 * PUT /api/dashboards/layout replaces every saved view at once. Both saves carry the version
 * the client loaded; the version check runs on the locked layout row, so exactly one save wins
 * and the other answers 409 instead of silently replacing it.
 *
 * Self-contained: the caller's layout is read first and written back in `finally`.
 */

const LAYOUT = '/api/dashboards/layout'
const LOCK_HEADER = 'x-om-ext-optimistic-lock-expected-updated-at'
const ORDERS_KPI = 'dashboards.analytics.ordersKpi'

type LayoutItem = { id: string; widgetId: string; order: number; [key: string]: unknown }
type Preset = { id: string; name: string; items: LayoutItem[]; preferences?: Record<string, unknown> }
type LayoutEnvelope = { items?: LayoutItem[]; preferences?: Record<string, unknown>; presets?: Preset[]; activePresetId?: string; homeDefault?: string }
type LayoutResponse = { layout?: LayoutEnvelope | LayoutItem[]; updatedAt?: string | null }

async function readLayout(request: APIRequestContext, token: string): Promise<{ layout: LayoutEnvelope; updatedAt: string | null }> {
  const response = await apiRequest(request, 'GET', LAYOUT, { token })
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<LayoutResponse>(response)
  const layout = Array.isArray(body?.layout) ? { items: body.layout } : body?.layout ?? {}
  return { layout, updatedAt: body?.updatedAt ?? null }
}

function viewsPayload(name: string, presetId: string): Record<string, unknown> {
  const items: LayoutItem[] = [{ id: randomUUID(), widgetId: ORDERS_KPI, order: 0, size: 'sm' }]
  return { items, presets: [{ id: presetId, name, items }], activePresetId: presetId }
}

test.describe('TC-DASH-028: concurrent dashboard layout saves', () => {
  test('TC-DASH-028: only one of two saves of the same version is stored, the other gets 409', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const original = await readLayout(request, token)
    const presetId = randomUUID()
    const stamp = Date.now()

    try {
      const baseline = await apiRequest(request, 'PUT', LAYOUT, { token, data: viewsPayload(`QA TC-DASH-028 base ${stamp}`, presetId) })
      expect(baseline.status(), `the baseline save should pass, got ${JSON.stringify(await readJsonSafe(baseline))}`).toBe(200)
      const version = (await readJsonSafe<{ updatedAt?: string }>(baseline))?.updatedAt
      expect(typeof version, 'the save returns the stored version').toBe('string')

      const names = [`QA TC-DASH-028 first ${stamp}`, `QA TC-DASH-028 second ${stamp}`]
      const responses = await Promise.all(names.map((name) => apiRequest(request, 'PUT', LAYOUT, {
        token,
        data: viewsPayload(name, presetId),
        headers: { [LOCK_HEADER]: version as string },
        retryTransport: false,
      })))
      const statuses = responses.map((response) => response.status())
      expect([...statuses].sort(), `one save wins and one conflicts, got ${statuses.join(', ')}`).toEqual([200, 409])

      const conflict = await readJsonSafe<{ code?: string }>(responses[statuses.indexOf(409)])
      expect(conflict?.code).toBe('optimistic_lock_conflict')
      const stored = await readLayout(request, token)
      expect(stored.layout.presets?.find((preset) => preset.id === presetId)?.name, 'the winning save is the one stored').toBe(names[statuses.indexOf(200)])
    } finally {
      const restore = await apiRequest(request, 'PUT', LAYOUT, {
        token,
        data: {
          items: original.layout.items ?? [],
          preferences: { ...(original.layout.preferences ?? {}), viewFilters: (original.layout.preferences?.viewFilters as Record<string, unknown> | undefined) ?? {} },
          presets: original.layout.presets ?? [],
          ...(original.layout.activePresetId ? { activePresetId: original.layout.activePresetId } : {}),
          ...(original.layout.homeDefault ? { homeDefault: original.layout.homeDefault } : {}),
        },
      })
      expect(restore.status(), 'the original layout is written back').toBe(200)
    }
  })
})
