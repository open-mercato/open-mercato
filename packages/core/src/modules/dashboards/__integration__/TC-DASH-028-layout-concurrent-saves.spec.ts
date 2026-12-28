import { expect, test, type APIRequestContext } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMinimalRoleUser } from '@open-mercato/core/helpers/integration/scopedActorFixtures'

/**
 * TC-DASH-028: two overlapping saves of the same dashboard layout version.
 *
 * PUT /api/dashboards/layout replaces every saved view at once. Both saves carry the version
 * the client loaded; the version check runs on the locked layout row, so exactly one save wins
 * and the other answers 409 instead of silently replacing it.
 *
 * A fresh user ensures the version comes from the first GET, before any PUT has run.
 */

const LAYOUT = '/api/dashboards/layout'
const LOCK_HEADER = 'x-om-ext-optimistic-lock-expected-updated-at'
const ORDERS_KPI = 'dashboards.analytics.ordersKpi'

type LayoutItem = { id: string; widgetId: string; order: number; [key: string]: unknown }
type Preset = { id: string; name: string; items: LayoutItem[] }
type LayoutEnvelope = { items?: LayoutItem[]; presets?: Preset[]; activePresetId?: string; homeDefault?: string }
type LayoutResponse = { layout?: LayoutEnvelope | LayoutItem[]; updatedAt?: string | null }

async function readLayout(request: APIRequestContext, token: string): Promise<{ layout: LayoutEnvelope; updatedAt: string }> {
  const response = await apiRequest(request, 'GET', LAYOUT, { token })
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<LayoutResponse>(response)
  const layout = Array.isArray(body?.layout) ? { items: body.layout } : body?.layout ?? {}
  const updatedAt = body?.updatedAt
  if (!updatedAt) throw new Error('GET must return the stored layout version even before the first save')
  return { layout, updatedAt }
}

function viewsPayload(name: string, presetId: string): Record<string, unknown> {
  const items: LayoutItem[] = [{ id: randomUUID(), widgetId: ORDERS_KPI, order: 0, size: 'sm' }]
  return { items, presets: [{ id: presetId, name, items }], activePresetId: presetId, homeDefault: presetId }
}

test.describe('TC-DASH-028: concurrent dashboard layout saves', () => {
  test('TC-DASH-028: only one of two saves of the same version is stored, the other gets 409', async ({ request }) => {
    const actor = await createMinimalRoleUser(request, {
      label: 'tc-dash-028',
      features: ['dashboards.view', 'dashboards.configure', 'analytics.view', 'sales.orders.view'],
    })
    const { token } = actor
    const presetId = randomUUID()
    const stamp = Date.now()

    try {
      const [first, second] = await Promise.all([readLayout(request, token), readLayout(request, token)])
      expect(second.updatedAt).toBe(first.updatedAt)
      const version = first.updatedAt
      const names = [`QA TC-DASH-028 first ${stamp}`, `QA TC-DASH-028 second ${stamp}`]
      const responses = await Promise.all(names.map((name) => apiRequest(request, 'PUT', LAYOUT, {
        token,
        data: viewsPayload(name, presetId),
        headers: { [LOCK_HEADER]: version },
        retryTransport: false,
      })))
      const statuses = responses.map((response) => response.status())
      expect([...statuses].sort(), `one save wins and one conflicts, got ${statuses.join(', ')}`).toEqual([200, 409])

      const conflict = await readJsonSafe<{ code?: string }>(responses[statuses.indexOf(409)])
      expect(conflict?.code).toBe('optimistic_lock_conflict')
      const stored = await readLayout(request, token)
      expect(stored.layout.presets?.find((preset) => preset.id === presetId)?.name, 'the winning save is the one stored').toBe(names[statuses.indexOf(200)])
      expect(stored.updatedAt).not.toBe(version)

      const itemId = stored.layout.items?.[0]?.id
      if (!itemId) throw new Error('The saved view must have an orders widget')
      const patch = await apiRequest(request, 'PATCH', `${LAYOUT}/${itemId}`, {
        token, data: { size: 'lg' }, headers: { [LOCK_HEADER]: stored.updatedAt },
      })
      expect(patch.status()).toBe(200)
      const patched = await readLayout(request, token)
      expect(patched.layout.items?.[0]?.size).toBe('lg')
      expect(patched.layout.homeDefault).toBe(presetId)
      expect(patched.layout.activePresetId).toBe(presetId)
      expect(patched.layout.presets).toEqual(stored.layout.presets)
      expect(patched.updatedAt).not.toBe(stored.updatedAt)
      expect(await readJsonSafe<{ updatedAt: string }>(patch)).toMatchObject({ updatedAt: patched.updatedAt })

      const stalePatch = await apiRequest(request, 'PATCH', `${LAYOUT}/${itemId}`, {
        token, data: { size: 'sm' }, headers: { [LOCK_HEADER]: stored.updatedAt }, retryTransport: false,
      })
      expect(stalePatch.status()).toBe(409)

      const stale = await apiRequest(request, 'PUT', LAYOUT, {
        token,
        data: stored.layout,
        headers: { [LOCK_HEADER]: stored.updatedAt },
        retryTransport: false,
      })
      expect(stale.status(), 'a stale full save must not overwrite the legacy edit').toBe(409)
    } finally {
      await actor.cleanup()
    }
  })
})
