import { expect, test, type APIRequestContext } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-DASH-022: a user who can see deals starts on the CRM view.
 *
 * Drives GET and PUT /api/dashboards/layout as users created for the test. A new layout starts with
 * the CRM view as the one that opens; a layout the user never changed gets the CRM view in front
 * and keeps its widgets as the next view; the view is offered once, so deleting it is final; a user
 * without access to deals keeps the plain list of default widgets.
 *
 * Self-contained: the role and both users are created here and removed in `finally`.
 */

const LAYOUT = '/api/dashboards/layout'
const CUSTOM_METRIC = 'dashboards.analytics.customMetric'
const BASE_FEATURES = [
  'dashboards.view',
  'dashboards.configure',
  'customers.widgets.todos',
  'customers.widgets.next-interactions',
  'customers.widgets.new-customers',
  'customers.widgets.new-deals',
]
const CRM_FEATURES = [...BASE_FEATURES, 'dashboards.catalog.view', 'analytics.view', 'customers.deals.view', 'customers.people.view']

type LayoutItem = { id: string; widgetId: string; size?: string; settings?: { title?: string } | null; query?: { filters?: Array<{ filterId: string }> } }
type Preset = { id: string; name: string; items: LayoutItem[] }
type LayoutEnvelope = { items?: LayoutItem[]; presets?: Preset[]; activePresetId?: string; homeDefault?: string }
type LayoutResponse = { layout?: LayoutEnvelope; context?: { organizationId?: string | null; tenantId?: string | null } }

async function readLayoutResponse(request: APIRequestContext, token: string): Promise<LayoutResponse> {
  const response = await apiRequest(request, 'GET', LAYOUT, { token })
  expect(response.status()).toBe(200)
  return (await readJsonSafe<LayoutResponse>(response)) ?? {}
}

async function readLayout(request: APIRequestContext, token: string): Promise<LayoutEnvelope> {
  return (await readLayoutResponse(request, token)).layout ?? {}
}

test.describe('TC-DASH-022: CRM view as the starting view', () => {
  test('a new layout starts with it, an unchanged layout gets it in front, and it is offered once', async ({ request }) => {
    test.setTimeout(120_000)
    const stamp = Date.now()
    const password = `Qa-${randomUUID()}`
    const newUserEmail = `qa-tc-dash-022-new-${stamp}@example.com`
    const laterUserEmail = `qa-tc-dash-022-later-${stamp}@example.com`
    let superadminToken: string | null = null
    let crmRoleId: string | null = null
    let laterRoleId: string | null = null
    let newUserId: string | null = null
    let laterUserId: string | null = null

    try {
      superadminToken = await getAuthToken(request, 'superadmin')
      const scope = (await readLayoutResponse(request, superadminToken)).context ?? {}
      const organizationId = scope.organizationId ?? ''
      const tenantId = scope.tenantId ?? ''
      expect(organizationId, 'the caller should have an organization').not.toBe('')

      crmRoleId = await createRoleFixture(request, superadminToken, { name: `QA TC-DASH-022 crm ${stamp}`, tenantId })
      await setRoleAclFeatures(request, superadminToken, { roleId: crmRoleId, features: CRM_FEATURES })
      laterRoleId = await createRoleFixture(request, superadminToken, { name: `QA TC-DASH-022 later ${stamp}`, tenantId })
      await setRoleAclFeatures(request, superadminToken, { roleId: laterRoleId, features: BASE_FEATURES })

      newUserId = await createUserFixture(request, superadminToken, { email: newUserEmail, password, organizationId, roles: [crmRoleId], name: 'QA TC-DASH-022 New' })
      laterUserId = await createUserFixture(request, superadminToken, { email: laterUserEmail, password, organizationId, roles: [laterRoleId], name: 'QA TC-DASH-022 Later' })

      const newUserToken = await getAuthToken(request, newUserEmail, password)
      const first = await readLayout(request, newUserToken)
      expect(first.presets, 'a new layout holds the CRM view alone').toHaveLength(1)
      const crmView = first.presets?.[0]
      expect(first.homeDefault, 'the CRM view opens first').toBe(crmView?.id)
      expect(first.activePresetId).toBe(crmView?.id)
      expect(first.items?.map((item) => item.id)).toEqual(crmView?.items.map((item) => item.id))
      const metrics = (crmView?.items ?? []).filter((item) => item.widgetId === CUSTOM_METRIC)
      expect(metrics, 'four composed blocks read deals').toHaveLength(4)
      expect(metrics.every((item) => (item.settings?.title ?? '').length > 0), 'each composed block is titled').toBe(true)
      expect(metrics[0].query?.filters?.map((filter) => filter.filterId)).toEqual(['closureOutcome', 'status'])
      expect(crmView?.items.map((item) => item.widgetId)).toEqual(expect.arrayContaining([
        'dashboards.analytics.pipelineSummary',
        'customers.dashboard.nextInteractions',
        'customers.dashboard.newDeals',
      ]))

      const second = await readLayout(request, newUserToken)
      expect(second.presets?.map((preset) => preset.id), 'a second read adds nothing').toEqual([crmView?.id])

      const removed = await apiRequest(request, 'PUT', LAYOUT, { token: newUserToken, data: { items: [], presets: [] } })
      expect(removed.status()).toBe(200)
      const afterRemoval = await readLayout(request, newUserToken)
      expect(afterRemoval.presets ?? [], 'a deleted CRM view does not come back').toHaveLength(0)
      expect(afterRemoval.homeDefault).toBeUndefined()

      const laterUserToken = await getAuthToken(request, laterUserEmail, password)
      const plain = await readLayout(request, laterUserToken)
      expect(plain.presets ?? [], 'without access to deals there is no CRM view').toHaveLength(0)
      expect(plain.homeDefault).toBeUndefined()
      const plainWidgetIds = (plain.items ?? []).map((item) => item.widgetId)
      expect(plainWidgetIds.length, 'the default widgets are placed').toBeGreaterThan(0)

      await setRoleAclFeatures(request, superadminToken, { roleId: laterRoleId, features: CRM_FEATURES })
      await expect.poll(
        async () => (await readLayout(request, laterUserToken)).presets?.length ?? 0,
        { message: 'once the user can see deals, the unchanged layout gets the CRM view', timeout: 30_000 },
      ).toBe(2)
      const upgraded = await readLayout(request, laterUserToken)
      expect(upgraded.homeDefault).toBe(upgraded.presets?.[0].id)
      expect(upgraded.presets?.[0].items.some((item) => item.widgetId === CUSTOM_METRIC)).toBe(true)
      expect(upgraded.presets?.[1].items.map((item) => item.widgetId), 'the earlier widgets stay as the next view').toEqual(plainWidgetIds)
    } finally {
      await deleteUserIfExists(request, superadminToken, newUserId)
      await deleteUserIfExists(request, superadminToken, laterUserId)
      await deleteRoleIfExists(request, superadminToken, crmRoleId)
      await deleteRoleIfExists(request, superadminToken, laterRoleId)
    }
  })
})
