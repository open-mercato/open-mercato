import { expect } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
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
  const employee = await getAuthToken(request, 'employee')
  const adminScope = getTokenScope(admin)
  const employeeScope = getTokenScope(employee)
  expect(employeeScope.tenantId === adminScope.tenantId && employeeScope.organizationId === adminScope.organizationId).toBe(true)
  expect(employeeScope.userId === adminScope.userId).toBe(false)

  const orderId = await createSalesOrderFixture(request, admin)
  fixtures.own(ordersPath, orderId)
  const lineId = await createOrderLineFixture(request, admin, orderId, { name: 'QA line under test' })
  fixtures.own(linesPath, lineId, { orderId })

  const deletion = await apiRequest(request, 'DELETE', linesPath, {
    token: admin, data: { id: lineId, orderId },
  })
  expect(deletion.status()).toBe(200)
  const action = expectOperation(deletion, 'order line deletion')
  const current = await readOrder(request, employee, orderId)
  expect(typeof current.updatedAt).toBe('string')
  const comment = 'QA later editor comment'
  const edit = await putWithLock(request, employee, ordersPath, { id: orderId, comment }, String(current.updatedAt))
  expect(edit.status()).toBe(200)
  const linesBeforeUndo = await readSalesRecords(request, admin, linesPath + '?orderId=' + orderId)
  expect(linesBeforeUndo.some((line) => line.id === lineId)).toBe(false)

  await login(page, 'admin')
  await page.goto('/backend/audit-logs')
  const row = page.getByRole('row').filter({ hasText: orderId }).filter({ hasText: 'Delete order line' })
  const undo = row.getByRole('button', { name: /^Undo this action(?:$|:)/ })
  await expect(undo).toBeEnabled()
  const [response] = await Promise.all([waitForWrite(page, undoPath, 'POST'), undo.click()])
  expect(response.request().postDataJSON()?.undoToken === action.undoToken, 'Undo uses the deletion token').toBe(true)
  expect(response.status()).toBe(409)

  const alert = page.getByText(staleUndo, { exact: true })
  await expect(alert).toBeVisible()
  expect((await readOrder(request, admin, orderId)).comments).toBe(comment)
  expect(await readSalesRecords(request, admin, linesPath + '?orderId=' + orderId)).toEqual(linesBeforeUndo)
  await alert.screenshot({ path: testInfo.outputPath('undo-preserves-later-comment.png') })
})
