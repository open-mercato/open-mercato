import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-DB2-12085: Dashboard "Dodaj widżet" drawer localizes staff timesheets and EUDR widget names (#12085).
 *
 * Verifies that in Polish locale, the Add Widget drawer renders localized Polish names
 * ("Godziny wg projektów", "Raportowanie czasu", "Zgodność EUDR") rather than English
 * fallbacks ("Hours by Project", "Time Reporting", "EUDR compliance"), while English keeps
 * the original English widget names.
 */

type DashboardSize = 'sm' | 'md' | 'lg' | 'full'
type DashboardLayoutItem = { id: string; widgetId: string; order: number; priority?: number; size?: DashboardSize; settings?: unknown }
type DashboardView = { id: string; name: string; items: DashboardLayoutItem[] }
type DashboardLayoutPayload = {
  items: DashboardLayoutItem[]
  preferences?: Record<string, unknown>
  presets?: DashboardView[]
  activePresetId?: string
  homeDefault?: string
}
type DashboardLayoutState = { layout?: DashboardLayoutPayload | DashboardLayoutItem[] }

const API = { layout: '/api/dashboards/layout' }
const SEED_WIDGET_IDS = ['dashboards.analytics.ordersKpi', 'dashboards.analytics.revenueKpi']

function normalizeLayoutPayload(state: DashboardLayoutState): DashboardLayoutPayload {
  if (Array.isArray(state.layout)) return { items: state.layout, presets: [] }
  const layout = state.layout ?? { items: [] }
  return {
    items: layout.items ?? [],
    ...(layout.preferences ? { preferences: layout.preferences } : {}),
    presets: layout.presets ?? [],
    ...(layout.activePresetId ? { activePresetId: layout.activePresetId } : {}),
    ...(layout.homeDefault ? { homeDefault: layout.homeDefault } : {}),
  }
}

function qaViewPayload(original: DashboardLayoutPayload): DashboardLayoutPayload {
  const viewId = randomUUID()
  const items: DashboardLayoutItem[] = SEED_WIDGET_IDS.map((widgetId, index) => ({
    id: randomUUID(),
    widgetId,
    order: index,
    priority: index,
    size: 'sm',
    settings: null,
  }))
  return {
    ...original,
    items,
    presets: [...(original.presets ?? []), { id: viewId, name: `QA ${viewId.slice(0, 8)}`, items }],
    activePresetId: viewId,
    homeDefault: viewId,
  }
}

async function readLayout(request: APIRequestContext, token: string): Promise<DashboardLayoutState> {
  const response = await apiRequest(request, 'GET', API.layout, { token })
  expect(response.status()).toBe(200)
  return (await readJsonSafe<DashboardLayoutState>(response)) ?? {}
}

async function putLayout(request: APIRequestContext, token: string, payload: DashboardLayoutPayload): Promise<void> {
  const response = await apiRequest(request, 'PUT', API.layout, { token, data: payload })
  expect(response.status(), 'PUT /api/dashboards/layout should return 200').toBe(200)
}

test.describe('TC-DB2-12085: Dashboard Add Widget catalog localization (PL & EN)', () => {
  test('shows Polish widget titles in Dodaj widżet drawer and preserves English titles in en', async ({ page, context, request, baseURL }) => {
    test.skip(Boolean(process.env.OM_FORCE_LOCALE), 'Requires switching browser locale cookie to pl and en')
    test.setTimeout(120_000)

    const adminToken = await getAuthToken(request, 'admin')
    const originalLayout = normalizeLayoutPayload(await readLayout(request, adminToken))
    let origin: string | null = null

    try {
      await putLayout(request, adminToken, qaViewPayload(originalLayout))

      await setAuthSessionCookies(page, adminToken, { locale: 'pl', baseUrl: baseURL })
      await page.goto('/backend', { waitUntil: 'domcontentloaded' })
      origin = baseURL ?? new URL(page.url()).origin

      const plToolbar = page.getByRole('toolbar', { name: /^Narzędzia widoku$/i })
      await expect(plToolbar).toBeVisible({ timeout: 30_000 })
      await plToolbar.getByRole('button', { name: /^Dodaj widżet$/i }).click()

      const plDrawer = page.getByRole('dialog', { name: /^Dodaj widżet$/i })
      await expect(plDrawer).toBeVisible({ timeout: 15_000 })

      await expect(plDrawer.getByRole('button', { name: 'Godziny wg projektów', exact: true })).toBeVisible()
      await expect(plDrawer.getByRole('button', { name: 'Raportowanie czasu', exact: true })).toBeVisible()
      await expect(plDrawer.getByRole('button', { name: 'Zgodność EUDR', exact: true })).toBeVisible()

      await expect(plDrawer.getByRole('button', { name: 'Hours by Project', exact: true })).toHaveCount(0)
      await expect(plDrawer.getByRole('button', { name: 'Time Reporting', exact: true })).toHaveCount(0)
      await expect(plDrawer.getByRole('button', { name: 'EUDR compliance', exact: true })).toHaveCount(0)

      await context.addCookies([{ name: 'locale', value: 'en', url: origin }])
      await page.goto('/backend', { waitUntil: 'domcontentloaded' })

      const enToolbar = page.getByRole('toolbar', { name: /^View tools$/i })
      await expect(enToolbar).toBeVisible({ timeout: 30_000 })
      await enToolbar.getByRole('button', { name: /^Add widget$/i }).click()

      const enDrawer = page.getByRole('dialog', { name: /^Add widget$/i })
      await expect(enDrawer).toBeVisible({ timeout: 15_000 })

      await expect(enDrawer.getByRole('button', { name: 'Hours by Project', exact: true })).toBeVisible()
      await expect(enDrawer.getByRole('button', { name: 'Time Reporting', exact: true })).toBeVisible()
      await expect(enDrawer.getByRole('button', { name: 'EUDR compliance', exact: true })).toBeVisible()
    } finally {
      await putLayout(request, adminToken, originalLayout).catch(() => {})
      if (origin) {
        await context.addCookies([{ name: 'locale', value: 'en', url: origin }]).catch(() => {})
      }
    }
  })
})
