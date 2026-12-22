import { randomUUID } from 'node:crypto'
import { expect } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createRoleFixture, createUserFixture, setRoleAclFeatures } from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import { putWithLock } from '@open-mercato/core/helpers/integration/optimisticLockUi'
import { createOrderLineFixture, createSalesOrderFixture } from '@open-mercato/core/helpers/integration/salesFixtures'
import { expectOperation } from '@open-mercato/core/helpers/integration/undoHarness'
import { ordersPath, readOrder, readSalesRecords, test, undoPath, waitForWrite } from './helpers/orderUndoFixtures'

export const integrationMeta = { dependsOnModules: ['sales', 'audit_logs'] }

const linesPath = '/api/sales/order-lines'
const staleUndo = 'This change can no longer be undone because the order was changed afterwards.'

test('TC-SALES-13494: Audit logs keeps a later order comment when it refuses line deletion undo', async ({ page, request, fixtures }, testInfo) => {
  const admin = fixtures.admin
  const { tenantId, organizationId, userId: adminId } = getTokenScope(admin)
  const actor = 'sales-undo-' + randomUUID()
  const email = actor + '@example.com'
  const password = 'QaOrder1!' + actor
  const roleId = await createRoleFixture(request, admin, { name: actor, tenantId })
  fixtures.own('/api/auth/roles', roleId)
  await setRoleAclFeatures(request, admin, {
    roleId,
    features: ['sales.orders.view', 'sales.orders.manage', 'sales.channels.view', 'audit_logs.view_self', 'audit_logs.undo_self'],
    organizations: [organizationId],
  })
  const editorId = await createUserFixture(request, admin, { email, password, organizationId, roles: [roleId] })
  fixtures.own('/api/auth/users', editorId)
  const editor = await getAuthToken(page.request, email, password)
  expect(getTokenScope(editor)).toEqual({ tenantId, organizationId, userId: editorId })
  expect(editorId).not.toBe(adminId)

  const orderId = await createSalesOrderFixture(request, admin)
  fixtures.own(ordersPath, orderId)
  const lineId = await createOrderLineFixture(request, admin, orderId, { name: 'QA line under test' })

  const deletion = await apiRequest(request, 'DELETE', linesPath, {
    token: editor, data: { id: lineId, orderId },
  })
  expect(deletion.status()).toBe(200)
  const action = expectOperation(deletion, 'order line deletion')
  const current = await readOrder(request, admin, orderId)
  expect(typeof current.updatedAt).toBe('string')
  const comment = 'QA later editor comment'
  const edit = await putWithLock(request, admin, ordersPath, { id: orderId, comment }, String(current.updatedAt))
  expect(edit.status()).toBe(200)
  expect((await readOrder(request, admin, orderId)).comment).toBe(comment)
  const linesBeforeUndo = await readSalesRecords(request, admin, linesPath + '?orderId=' + orderId)
  expect(linesBeforeUndo.some((line) => line.id === lineId)).toBe(false)

  await page.goto('/backend/audit-logs')
  const row = page.getByRole('row').filter({ hasText: orderId }).filter({ hasText: 'Delete order line' })
  const undo = row.getByRole('button', { name: /^Undo this action(?:$|:)/ })
  await expect(undo).toBeEnabled()
  const [response] = await Promise.all([waitForWrite(page, undoPath, 'POST'), undo.click()])
  expect(response.request().postDataJSON()?.undoToken === action.undoToken, 'Undo uses the deletion token').toBe(true)
  expect(response.status()).toBe(409)

  const alert = page.getByText(staleUndo, { exact: true })
  await expect(alert).toBeVisible()
  expect((await readOrder(request, admin, orderId)).comment).toBe(comment)
  expect(await readSalesRecords(request, admin, linesPath + '?orderId=' + orderId)).toEqual(linesBeforeUndo)
  await alert.screenshot({ path: testInfo.outputPath('undo-preserves-later-comment.png') })
})
