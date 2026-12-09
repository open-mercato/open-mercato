import { expect, test, type APIRequestContext } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-DASH-021: the filters of a saved view and a user's personal filter sets are stored with the layout.
 *
 * Phase 3 of `.ai/specs/2026-11-26-dashboard-v2-filters-and-date-meaning.md`. Drives
 * PUT and GET /api/dashboards/layout and GET /api/dashboards/views/shared: the filters of a view
 * travel in its preferences and reach the people it is shared with; the personal sets survive a
 * write that does not mention them and are replaced by one that does.
 *
 * Self-contained: the caller's layout is read first and written back in `finally`; removing the
 * view removes its share.
 */

const LAYOUT = '/api/dashboards/layout'
const SHARES = '/api/dashboards/views/shares'
const SHARED = '/api/dashboards/views/shared'
const ORDERS_KPI = 'dashboards.analytics.ordersKpi'

type ViewFilter = { dimension: string; operator: 'in' | 'not_in'; values: string[]; includeEmpty?: boolean }
type Preferences = { dateRange?: unknown; filters?: ViewFilter[]; viewFilters?: Record<string, ViewFilter[]> }
type LayoutItem = { id: string; widgetId: string; order: number; [key: string]: unknown }
type Preset = { id: string; name: string; items: LayoutItem[]; preferences?: Preferences }
type LayoutEnvelope = { items?: LayoutItem[]; preferences?: Preferences; presets?: Preset[]; activePresetId?: string; homeDefault?: string }
type SharedViews = { views?: Array<{ ownerUserId: string; presetId: string; preferences?: Preferences | null }> }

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

test.describe('TC-DASH-021: view filters in the dashboard layout', () => {
  test('TC-DASH-021: view filters travel with the view and personal sets survive unrelated writes', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const employeeToken = await getAuthToken(request, 'employee')
    const adminId = userIdFromToken(adminToken)
    const employeeId = userIdFromToken(employeeToken)
    const original = await readLayout(request, adminToken)
    const presetId = randomUUID()
    const dateRange = { preset: 'last_30_days', compare: 'previous_period' }
    const filters: ViewFilter[] = [{ dimension: 'owner', operator: 'in', values: [adminId] }]
    const items: LayoutItem[] = [{ id: randomUUID(), widgetId: ORDERS_KPI, order: 0, size: 'sm' }]
    const presets: Preset[] = [...(original.presets ?? []), { id: presetId, name: `QA TC-DASH-021 ${Date.now()}`, items, preferences: { dateRange, filters } }]
    const personalKey = `${randomUUID()}:${randomUUID()}`
    const personal: Record<string, ViewFilter[]> = { [personalKey]: [{ dimension: 'salesChannel', operator: 'in', values: [randomUUID()] }] }

    try {
      const saved = await apiRequest(request, 'PUT', LAYOUT, {
        token: adminToken,
        data: { items, preferences: { dateRange, filters, viewFilters: personal }, presets, activePresetId: presetId },
      })
      expect(saved.status(), `PUT layout should accept view filters, got ${JSON.stringify(await readJsonSafe(saved))}`).toBe(200)

      const stored = await readLayout(request, adminToken)
      expect(stored.presets?.find((preset) => preset.id === presetId)?.preferences?.filters, 'the view keeps its filters').toEqual(filters)
      expect(stored.preferences?.filters, 'the open view is mirrored in the top-level preferences').toEqual(filters)
      expect(stored.preferences?.viewFilters, 'the personal sets are stored').toEqual(personal)

      const withoutPersonal = await apiRequest(request, 'PUT', LAYOUT, {
        token: adminToken,
        data: { items, preferences: { dateRange, filters }, presets, activePresetId: presetId },
      })
      expect(withoutPersonal.status()).toBe(200)
      expect((await readLayout(request, adminToken)).preferences?.viewFilters, 'a write that does not mention the personal sets keeps them').toEqual(personal)

      const share = await apiRequest(request, 'PUT', SHARES, {
        token: adminToken,
        data: { presetId, userIds: [employeeId], roleIds: [], everyone: false, isDefault: false },
      })
      expect(share.status(), `sharing the view should succeed, got ${JSON.stringify(await readJsonSafe(share))}`).toBe(200)

      const sharedResponse = await apiRequest(request, 'GET', SHARED, { token: employeeToken })
      expect(sharedResponse.status()).toBe(200)
      const shared = await readJsonSafe<SharedViews>(sharedResponse)
      const received = shared?.views?.find((view) => view.presetId === presetId && view.ownerUserId === adminId)
      expect(received, 'the employee receives the shared view').toBeTruthy()
      expect(received?.preferences?.filters, 'the shared view carries the filters its owner set').toEqual(filters)

      const cleared = await apiRequest(request, 'PUT', LAYOUT, {
        token: adminToken,
        data: { items, preferences: { dateRange, filters, viewFilters: {} }, presets, activePresetId: presetId },
      })
      expect(cleared.status()).toBe(200)
      expect((await readLayout(request, adminToken)).preferences?.viewFilters ?? {}, 'an empty map clears the personal sets').toEqual({})

      const malformed = await apiRequest(request, 'PUT', LAYOUT, {
        token: adminToken,
        data: { items, preferences: { dateRange, filters: [{ dimension: 'owner', operator: 'like', values: ['x'] }] } },
      })
      expect(malformed.status(), 'an unknown filter operator is refused').toBe(400)
    } finally {
      await apiRequest(request, 'PUT', LAYOUT, { token: adminToken, data: restorePayload(original) })
    }
  })
})
