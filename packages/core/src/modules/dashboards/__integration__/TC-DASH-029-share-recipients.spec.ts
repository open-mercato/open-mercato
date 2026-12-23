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
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-DASH-029: sharing a dashboard view with only the share permission.
 *
 * A person whose role grants `dashboards.views.share` but not the user or role administration
 * looks recipients up through GET /api/dashboards/views/share-recipients (search and paging), and
 * two overlapping replacements of the same recipient list through PUT /api/dashboards/views/shares
 * end with one stored list and one 409, never the union of both.
 *
 * Self-contained: creates a role and two users, and removes the view, the users and the role in
 * `finally`.
 */

const LAYOUT = '/api/dashboards/layout'
const SHARES = '/api/dashboards/views/shares'
const RECIPIENTS = '/api/dashboards/views/share-recipients'
const LOCK_HEADER = 'x-om-ext-optimistic-lock-expected-updated-at'
const ORDERS_KPI = 'dashboards.analytics.ordersKpi'
const PASSWORD = 'StrongSecret123!'

type RecipientPage = { items?: Array<{ id: string; label: string }>; total?: number; page?: number; pageSize?: number }

async function lookUp(request: APIRequestContext, token: string, query: string): Promise<RecipientPage> {
  const response = await apiRequest(request, 'GET', `${RECIPIENTS}?${query}`, { token })
  expect(response.status(), `GET ${RECIPIENTS}?${query} should pass`).toBe(200)
  return (await readJsonSafe<RecipientPage>(response)) ?? {}
}

test.describe('TC-DASH-029: share recipients with the share permission only', () => {
  test('TC-DASH-029: looks up people and roles without admin lists, and two writers never merge recipients', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenContext(adminToken)
    const stamp = randomUUID().slice(0, 8)
    const marker = `Tcdashshare${stamp.replace(/[^a-z0-9]/gi, '')}`
    let roleId: string | null = null
    let sharerId: string | null = null
    let firstId: string | null = null
    let secondId: string | null = null
    let sharerToken: string | null = null

    try {
      roleId = await createRoleFixture(request, adminToken, { name: `qa-tc-dash-029-${stamp}`, tenantId })
      await setRoleAclFeatures(request, adminToken, {
        roleId,
        features: ['dashboards.view', 'dashboards.configure', 'dashboards.views.share'],
        organizations: null,
      })
      const sharerEmail = `qa-tc-dash-029-sharer-${stamp}@example.com`
      sharerId = await createUserFixture(request, adminToken, { email: sharerEmail, password: PASSWORD, organizationId, roles: [roleId] })
      firstId = await createUserFixture(request, adminToken, {
        email: `qa-tc-dash-029-first-${stamp}@example.com`, password: PASSWORD, organizationId, roles: [roleId], name: `${marker} First`,
      })
      secondId = await createUserFixture(request, adminToken, {
        email: `qa-tc-dash-029-second-${stamp}@example.com`, password: PASSWORD, organizationId, roles: [roleId], name: `${marker} Second`,
      })
      sharerToken = await getAuthToken(request, sharerEmail, PASSWORD)

      const adminUsers = await apiRequest(request, 'GET', '/api/auth/users?page=1&pageSize=10', { token: sharerToken })
      expect(adminUsers.status(), 'the sharer has no access to the user administration list').toBe(403)

      const roles = await lookUp(request, sharerToken, `kind=role&q=${encodeURIComponent(`qa-tc-dash-029-${stamp}`)}`)
      expect(roles.items?.map((item) => item.id)).toEqual([roleId])

      const people = await lookUp(request, sharerToken, `kind=user&q=${encodeURIComponent(marker)}`)
      expect(people.items?.map((item) => item.id).sort()).toEqual([firstId, secondId].sort())
      expect(people.pageSize).toBe(20)
      const everyone = await lookUp(request, sharerToken, 'kind=user&page=1')
      expect(everyone.items?.some((item) => item.id === sharerId), 'the caller is not offered as a recipient').toBe(false)

      const presetId = randomUUID()
      const items = [{ id: randomUUID(), widgetId: ORDERS_KPI, order: 0, size: 'sm' }]
      const saved = await apiRequest(request, 'PUT', LAYOUT, {
        token: sharerToken,
        data: { items, presets: [{ id: presetId, name: `QA TC-DASH-029 ${stamp}`, items }], activePresetId: presetId },
      })
      expect(saved.status(), `the sharer can save a view, got ${JSON.stringify(await readJsonSafe(saved))}`).toBe(200)

      const loaded = await apiRequest(request, 'GET', `${SHARES}?presetId=${presetId}`, { token: sharerToken })
      expect(loaded.status()).toBe(200)
      const version = (await readJsonSafe<{ version?: string }>(loaded))?.version
      expect(typeof version, 'the recipient list has a version').toBe('string')

      const writers = [firstId, secondId]
      const responses = await Promise.all(writers.map((userId) => apiRequest(request, 'PUT', SHARES, {
        token: sharerToken as string,
        data: { presetId, userIds: [userId], roleIds: [] },
        headers: { [LOCK_HEADER]: version as string },
        retryTransport: false,
      })))
      const statuses = responses.map((response) => response.status())
      expect([...statuses].sort(), `one replacement wins and one conflicts, got ${statuses.join(', ')}`).toEqual([200, 409])

      const stored = await apiRequest(request, 'GET', `${SHARES}?presetId=${presetId}`, { token: sharerToken })
      const body = await readJsonSafe<{ userIds?: string[] }>(stored)
      expect(body?.userIds, 'the stored list is the winner, not the union').toEqual([writers[statuses.indexOf(200)]])
    } finally {
      if (sharerToken) {
        await apiRequest(request, 'PUT', LAYOUT, { token: sharerToken, data: { items: [], presets: [] } }).catch(() => undefined)
      }
      await deleteUserIfExists(request, adminToken, firstId)
      await deleteUserIfExists(request, adminToken, secondId)
      await deleteUserIfExists(request, adminToken, sharerId)
      await deleteRoleIfExists(request, adminToken, roleId)
    }
  })
})
