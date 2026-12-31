import { randomUUID } from 'node:crypto'
import { expect, type APIRequestContext } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  expectOperation,
  redoOk,
  skipIfUndoTestsDisabled,
  undoByToken,
  undoOk,
} from '@open-mercato/core/helpers/integration/undoHarness'
import { ordersPath, readOrder, readSalesRecords, test, undoPath, waitForWrite } from './helpers/orderUndoFixtures'

export const integrationMeta = { dependsOnModules: ['sales', 'audit_logs'] }

const quotesPath = '/api/sales/quotes'
const actionsPath = '/api/audit_logs/audit-logs/actions'

type ActionLogItem = {
  id: string
  resourceKind?: string | null
  resourceId?: string | null
  changes?: Record<string, { from?: unknown; to?: unknown }> | null
  undoToken?: string | null
}

async function listDocumentActionLogs(
  request: APIRequestContext,
  token: string,
  resourceId: string,
): Promise<ActionLogItem[]> {
  const response = await apiRequest(
    request,
    'GET',
    `${actionsPath}?resourceId=${encodeURIComponent(resourceId)}&pageSize=50`,
    { token },
  )
  expect(response.status(), 'Read action logs for document').toBe(200)
  const body = await readJsonSafe<{ items?: ActionLogItem[] }>(response)
  return body?.items ?? []
}

for (const doc of [
  { kind: 'order' as const, path: ordersPath, resourceKind: 'sales.order' },
  { kind: 'quote' as const, path: quotesPath, resourceKind: 'sales.quote' },
]) {
  test(`TC-SALES-14993: ${doc.kind} externalReference & customerReference edits log audit history and support undo/redo`, async ({
    request,
    fixtures,
  }) => {
    skipIfUndoTestsDisabled()
    const marker = `ref-14993-${randomUUID().slice(0, 8)}`
    const docId = await fixtures.create(doc.path, {
      currencyCode: 'USD',
      lines: [{ name: marker, currencyCode: 'USD', quantity: 1, unitPriceNet: 15, unitPriceGross: 15 }],
    })

    const readDoc = async () => {
      const items = await readSalesRecords(request, fixtures.admin, `${doc.path}?id=${docId}`)
      expect(items).toHaveLength(1)
      return items[0]
    }

    for (const [field, initialVal, nextVal] of [
      ['externalReference', `EXT-1-${marker}`, `EXT-2-${marker}`],
      ['customerReference', `CUST-1-${marker}`, `CUST-2-${marker}`],
    ] as const) {
      // 1. Update null -> initialVal
      const setRes = await apiRequest(request, 'PUT', doc.path, {
        token: fixtures.admin,
        data: { id: docId, [field]: initialVal },
      })
      expect(setRes.status(), `Update ${doc.kind} ${field}`).toBe(200)
      const setOp = expectOperation(setRes, `${doc.kind} ${field} update`)
      expect((await readDoc())[field]).toBe(initialVal)

      const logsAfterSet = await listDocumentActionLogs(request, fixtures.admin, docId)
      const setEntry = logsAfterSet.find((entry) => entry.id === setOp.logId)
      expect(setEntry, `Audit log entry for ${doc.kind} ${field}`).toBeTruthy()
      expect(setEntry?.resourceKind).toBe(doc.resourceKind)
      expect(setEntry?.changes?.[field]).toEqual({ from: null, to: initialVal })

      // 2. No-op re-save with surrounding whitespace must NOT create a new audit entry
      const logCountBeforeNoop = logsAfterSet.length
      const noopRes = await apiRequest(request, 'PUT', doc.path, {
        token: fixtures.admin,
        data: { id: docId, [field]: `  ${initialVal}  ` },
      })
      expect(noopRes.status(), `No-op ${doc.kind} ${field} save`).toBe(200)
      expect(noopRes.headers()['x-om-operation'], 'No-op save omits x-om-operation').toBeUndefined()
      expect((await listDocumentActionLogs(request, fixtures.admin, docId)).length).toBe(logCountBeforeNoop)

      // 3. Undo restores null; Redo re-applies initialVal
      await undoOk(request, fixtures.admin, setOp.undoToken, `${doc.kind} ${field} undo`)
      expect((await readDoc())[field]).toBeNull()

      const redone = await redoOk(request, fixtures.admin, setOp.logId, `${doc.kind} ${field} redo`)
      expect((await readDoc())[field]).toBe(initialVal)
      expect(redone.undoToken, `${doc.kind} ${field} redo returns a fresh undoToken`).toBeTruthy()

      // 4. Superseded undo token: a later edit by the same actor invalidates an earlier token (400)
      const secondRes = await apiRequest(request, 'PUT', doc.path, {
        token: fixtures.admin,
        data: { id: docId, [field]: nextVal },
      })
      expect(secondRes.status(), `Second ${doc.kind} ${field} update`).toBe(200)
      const secondOp = expectOperation(secondRes, `${doc.kind} second ${field} update`)
      expect((await readDoc())[field]).toBe(nextVal)

      const staleAttempt = await undoByToken(request, fixtures.admin, redone.undoToken!)
      expect(staleAttempt.status(), `Superseded undo token rejected for ${doc.kind} ${field}`).toBe(400)
      expect((await readDoc())[field]).toBe(nextVal)

      // Undo latest change cleanly restores initialVal
      await undoOk(request, fixtures.admin, secondOp.undoToken, `${doc.kind} second ${field} undo`)
      expect((await readDoc())[field]).toBe(initialVal)
    }

    // 5. Delete + undo preserves both externalReference and customerReference
    const deleteRes = await apiRequest(request, 'DELETE', `${doc.path}?id=${docId}`, {
      token: fixtures.admin,
    })
    expect(deleteRes.status(), `Delete ${doc.kind}`).toBe(200)
    const deleteOp = expectOperation(deleteRes, `${doc.kind} delete`)

    await undoOk(request, fixtures.admin, deleteOp.undoToken, `${doc.kind} delete undo`)
    const restored = await readDoc()
    expect(restored.externalReference).toBe(`EXT-1-${marker}`)
    expect(restored.customerReference).toBe(`CUST-1-${marker}`)
  })
}

test('TC-SALES-14993: Order detail UI shows Undo bar, Version History, and Audit Logs for reference edits', async ({
  page,
  request,
  fixtures,
}) => {
  test.slow()
  skipIfUndoTestsDisabled()
  const marker = `ui-14993-${randomUUID().slice(0, 8)}`
  const extValue = `EXT-${marker}`
  const custValue = `CUST-${marker}`

  const orderId = await fixtures.create(ordersPath, {
    currencyCode: 'USD',
    lines: [{ name: marker, currencyCode: 'USD', quantity: 1, unitPriceNet: 25, unitPriceGross: 25 }],
  })

  await login(page, 'admin')
  await page.goto(`/backend/sales/orders/${orderId}`)
  const main = page.getByRole('main')

  // Edit External reference
  const extButton = main.getByRole('button', { name: /^External reference\b/ })
  await expect(extButton).toBeVisible()
  await extButton.click()
  const extInput = main.getByPlaceholder('Add external reference')
  await extInput.fill(extValue)
  const [extSaved] = await Promise.all([
    waitForWrite(page, ordersPath, 'PUT'),
    main.getByRole('button', { name: /^Save\b/ }).click(),
  ])
  expect(extSaved.status(), 'Save external reference').toBe(200)
  const extOpHeader = await extSaved.headerValue('x-om-operation')
  expect(extOpHeader, 'UI external reference update returns x-om-operation').toBeTruthy()
  const extOp = JSON.parse(decodeURIComponent(extOpHeader!.replace(/^omop:/, ''))) as { id?: string }
  expect(typeof extOp.id).toBe('string')
  await expect(extButton).toContainText(extValue)

  // Edit Customer reference
  const custButton = main.getByRole('button', { name: /^Customer reference\b/ })
  await custButton.click()
  const custInput = main.getByPlaceholder('Customer PO or note')
  await custInput.fill(custValue)
  const [custSaved] = await Promise.all([
    waitForWrite(page, ordersPath, 'PUT'),
    main.getByRole('button', { name: /^Save\b/ }).click(),
  ])
  expect(custSaved.status(), 'Save customer reference').toBe(200)
  expect(await custSaved.headerValue('x-om-operation'), 'UI customer reference update returns x-om-operation').toBeTruthy()
  await expect(custButton).toContainText(custValue)

  // Verify Version History lists both reference updates, inspect their Change Details, and undo Customer reference
  await page.getByRole('button', { name: 'Version History', exact: true }).click()
  const history = page.getByRole('dialog', { name: 'Version History' })
  const updateEntries = history.getByRole('button', { name: /Update sales order/ })
  await expect(updateEntries.nth(1)).toBeVisible()

  await updateEntries.nth(0).click()
  await expect(history).toContainText(custValue)
  await history.getByRole('button', { name: 'Back', exact: true }).click()

  await updateEntries.nth(1).click()
  await expect(history).toContainText(extValue)
  await history.getByRole('button', { name: 'Back', exact: true }).click()

  const [undone] = await Promise.all([
    waitForWrite(page, undoPath, 'POST'),
    history.getByRole('button', { name: 'Undo last action', exact: true }).click(),
  ])
  expect(undone.status(), 'Undo customer reference from Version History').toBe(200)
  await expect(history).toBeHidden()
  await expect(custButton).not.toContainText(custValue)
  await expect(extButton).toContainText(extValue)

  const afterUndo = await readOrder(request, fixtures.admin, orderId)
  expect(afterUndo.customerReference).toBeNull()
  expect(afterUndo.externalReference).toBe(extValue)

  // Verify Audit Logs loads the External reference entry and shows its change details
  await page.goto(`/backend/audit-logs?logId=${encodeURIComponent(extOp.id!)}`)
  const detailsDialog = page.getByRole('dialog')
  await expect(detailsDialog).toBeVisible()
  await expect(detailsDialog).toContainText(extValue)
})
