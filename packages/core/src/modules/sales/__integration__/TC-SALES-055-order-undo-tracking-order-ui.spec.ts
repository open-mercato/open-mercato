import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { createUserFixture, deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  canManageSalesOrders,
  createOrderLineFixture,
  createSalesOrderFixture,
  createShipmentFixture,
  deleteSalesEntityIfExists,
} from '@open-mercato/core/helpers/integration/salesFixtures'
import { fillControlledInput } from '@open-mercato/core/helpers/integration/ui'
import { skipIfUndoTestsDisabled } from '@open-mercato/core/helpers/integration/undoHarness'

/**
 * TC-SALES-055: the order Version History panel refuses to undo a change once another
 * user only reordered the shipment tracking numbers afterwards.
 *
 * The browser counterpart of TC-SALES-050. Actor A, a fresh employee-role user, edits the
 * order comment and later presses "Undo last action" in the Version History panel. A sees
 * only their own history rows, so the button targets A's order update rather than B's
 * later shipment update. In between, actor B (admin) reorders the shipment's tracking
 * numbers through `PUT /api/sales/shipments`. B uses the API because a save from the Edit
 * shipment dialog also recreates the shipment items and, by default, posts an order note,
 * either of which would make the undo stale on its own. The panel must show the
 * stale-order message and keep both edits. When B saves the tracking numbers in the same
 * order, the same undo must succeed and clear the comment.
 */

export const integrationMeta = { dependsOnModules: ['sales', 'audit_logs'] }

type JsonMap = Record<string, unknown>

const STALE_ORDER_MESSAGE = 'This change can no longer be undone because the order was changed afterwards.'

type Fixture = { actorId: string | null; orderId: string | null; shipmentId: string | null }

type Actor = { email: string; password: string; token: string }

async function setTrackingNumbers(
  request: APIRequestContext,
  token: string,
  fixture: Fixture,
  trackingNumbers: string[],
): Promise<void> {
  const response = await apiRequest(request, 'PUT', '/api/sales/shipments', {
    token,
    data: { id: fixture.shipmentId, orderId: fixture.orderId, trackingNumbers },
  })
  expect(response.status(), 'PUT /api/sales/shipments should be 200').toBe(200)
}

async function createFixture(
  request: APIRequestContext,
  adminToken: string,
  fixture: Fixture,
  stamp: number,
  lineName: string,
): Promise<Actor> {
  const { organizationId } = getTokenContext(adminToken)
  const email = `qa-sales-055-${stamp}@acme.com`
  const password = `QaSales1!${stamp}`
  const [actorId, orderId] = await Promise.all([
    createUserFixture(request, adminToken, {
      email,
      password,
      organizationId,
      roles: ['employee'],
      name: `QA TC-SALES-055 ${stamp}`,
    }),
    createSalesOrderFixture(request, adminToken, 'USD'),
  ])
  fixture.actorId = actorId
  fixture.orderId = orderId

  const [token, orderLineId] = await Promise.all([
    withCredentialIsolatedRequest((login) => getAuthToken(login, email, password)),
    createOrderLineFixture(request, adminToken, fixture.orderId, {
      quantity: 2,
      name: lineName,
    }),
  ])
  const [employeeCanManage, shipmentId] = await Promise.all([
    canManageSalesOrders(request, token),
    createShipmentFixture(request, adminToken, fixture.orderId, [
      { orderLineId, quantity: 1 },
    ]),
  ])
  fixture.shipmentId = shipmentId
  test.skip(!employeeCanManage, 'the employee role lacks sales.orders.manage on this tenant')
  await setTrackingNumbers(request, adminToken, fixture, ['TRACK-1', 'TRACK-2'])
  return { email, password, token }
}

async function readOrderComment(request: APIRequestContext, token: string, orderId: string): Promise<unknown> {
  const response = await apiRequest(request, 'GET', `/api/sales/orders?id=${encodeURIComponent(orderId)}`, { token })
  expect(response.status(), 'GET /api/sales/orders should be 200').toBe(200)
  const body = await readJsonSafe<{ items?: JsonMap[] }>(response)
  const order = body?.items?.find((item) => item.id === orderId)
  expect(order, 'the order should be listed').toHaveProperty('comment')
  return order?.comment ?? null
}

async function readTrackingNumbers(request: APIRequestContext, token: string, fixture: Fixture): Promise<unknown> {
  const response = await apiRequest(
    request,
    'GET',
    `/api/sales/shipments?orderId=${encodeURIComponent(fixture.orderId as string)}`,
    { token },
  )
  expect(response.status(), 'GET /api/sales/shipments should be 200').toBe(200)
  const body = await readJsonSafe<{ items?: JsonMap[] }>(response)
  const shipment = body?.items?.find((item) => item.id === fixture.shipmentId)
  return shipment?.trackingNumbers ?? shipment?.tracking_numbers
}

async function cleanupFixture(request: APIRequestContext, token: string, fixture: Fixture): Promise<void> {
  await Promise.all([
    deleteSalesEntityIfExists(request, token, '/api/sales/orders', fixture.orderId).catch(() => {}),
    deleteUserIfExists(request, token, fixture.actorId).catch(() => {}),
  ])
}

async function editOrderComment(page: Page, orderId: string, lineName: string, comment: string): Promise<void> {
  await page.goto(`/backend/sales/orders/${encodeURIComponent(orderId)}`, { waitUntil: 'domcontentloaded' })
  await expect(page.getByText(lineName, { exact: true }).first()).toBeVisible({ timeout: 10_000 })
  const commentButton = page.getByRole('button', { name: 'Comment Not set', exact: true })
  const editor = page.getByPlaceholder('Add comment', { exact: true })
  const openDeadline = Date.now() + 8_000
  while (Date.now() < openDeadline) {
    if (await editor.isVisible().catch(() => false)) break
    await commentButton.click({ timeout: 2_000 }).catch(() => {})
    if (await expect(editor).toBeVisible({ timeout: 1_500 }).then(() => true).catch(() => false)) break
  }
  await expect(editor).toBeVisible({ timeout: 5_000 })
  await fillControlledInput(editor, comment)
  const updateResponse = page.waitForResponse(
    (response) => response.request().method() === 'PUT' && new URL(response.url()).pathname === '/api/sales/orders',
    { timeout: 10_000 },
  )
  await editor.press('ControlOrMeta+Enter')
  expect((await updateResponse).ok(), 'PUT /api/sales/orders should succeed').toBeTruthy()
  await expect(page.getByText('Document updated.').first()).toBeVisible({ timeout: 5_000 })
}

async function undoOwnOrderChange(page: Page, expectedStatus: number): Promise<Locator> {
  const trigger = page.getByRole('button', { name: 'Version History', exact: true }).first()
  const panel = page.getByRole('dialog', { name: 'Version History' })
  const actionsLoaded = page.waitForResponse(
    (response) => response.request().method() === 'GET' && new URL(response.url()).pathname === '/api/audit_logs/audit-logs/actions',
    { timeout: 10_000 },
  )
  const permsLoaded = page.waitForResponse(
    (response) => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/auth/feature-check',
    { timeout: 10_000 },
  ).catch(() => null)
  await trigger.click()
  await expect(panel).toBeVisible({ timeout: 5_000 })
  await Promise.all([actionsLoaded, permsLoaded])
  const undoButton = panel.getByRole('button', { name: 'Undo last action' })
  await expect(undoButton).toHaveCount(1, { timeout: 5_000 })
  await expect(panel.getByText('Update sales order')).toHaveCount(1, { timeout: 5_000 })
  const undoResponse = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/audit_logs/audit-logs/actions/undo' &&
      response.request().method() === 'POST',
    { timeout: 10_000 },
  )
  await undoButton.click()
  expect((await undoResponse).status(), 'undo response status').toBe(expectedStatus)
  return panel
}

test.describe('TC-SALES-055: Version History undo keeps a later tracking-number reorder', () => {
  let adminToken = ''
  let adminCanManage = false

  test.beforeAll(async ({ request }) => {
    skipIfUndoTestsDisabled()
    adminToken = await getAuthToken(request, 'admin')
    adminCanManage = await canManageSalesOrders(request, adminToken)
  })

  test('refuses actor A undo after actor B only reordered the tracking numbers', async ({ page, request, baseURL }) => {
    skipIfUndoTestsDisabled()
    test.skip(!adminCanManage, 'sales.orders.manage not granted on this tenant')
    const stamp = Date.now()
    const lineName = `TC-SALES-055 line ${stamp}`
    const comment = `TC-SALES-055 actor A ${stamp}`
    const fixture: Fixture = { actorId: null, orderId: null, shipmentId: null }
    try {
      const actor = await createFixture(request, adminToken, fixture, stamp, lineName)
      await setAuthSessionCookies(page, actor.token, { baseUrl: baseURL, locale: 'en' })
      await editOrderComment(page, fixture.orderId as string, lineName, comment)

      await setTrackingNumbers(request, adminToken, fixture, ['TRACK-2', 'TRACK-1'])

      const panel = await undoOwnOrderChange(page, 409)
      await expect(panel.getByText(STALE_ORDER_MESSAGE)).toBeVisible({ timeout: 5_000 })

      const [savedComment, savedTracking] = await Promise.all([
        readOrderComment(request, adminToken, fixture.orderId as string),
        readTrackingNumbers(request, adminToken, fixture),
      ])
      expect(savedComment).toBe(comment)
      expect(savedTracking).toEqual(['TRACK-2', 'TRACK-1'])
    } finally {
      await cleanupFixture(request, adminToken, fixture)
    }
  })

  test('undoes actor A change when actor B saved the tracking numbers unchanged', async ({ page, request, baseURL }) => {
    skipIfUndoTestsDisabled()
    test.skip(!adminCanManage, 'sales.orders.manage not granted on this tenant')
    const stamp = Date.now()
    const lineName = `TC-SALES-055 ok line ${stamp}`
    const fixture: Fixture = { actorId: null, orderId: null, shipmentId: null }
    try {
      const actor = await createFixture(request, adminToken, fixture, stamp, lineName)
      await setAuthSessionCookies(page, actor.token, { baseUrl: baseURL, locale: 'en' })
      await editOrderComment(page, fixture.orderId as string, lineName, `TC-SALES-055 actor A ${stamp}`)

      await setTrackingNumbers(request, adminToken, fixture, ['TRACK-1', 'TRACK-2'])

      await undoOwnOrderChange(page, 200)
      await expect(page.getByRole('button', { name: 'Comment Not set', exact: true })).toBeVisible({ timeout: 10_000 })

      const [savedComment, savedTracking] = await Promise.all([
        readOrderComment(request, adminToken, fixture.orderId as string),
        readTrackingNumbers(request, adminToken, fixture),
      ])
      expect(savedComment).toBeNull()
      expect(savedTracking).toEqual(['TRACK-1', 'TRACK-2'])
    } finally {
      await cleanupFixture(request, adminToken, fixture)
    }
  })
})
