import { expect, test, type APIResponse } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'
import { expectOperation, redoByLogId, undoByToken } from '@open-mercato/core/helpers/integration/undoHarness'

/**
 * TC-SALES-032: Invoice create / read / update / delete and totals verification via API.
 *
 * Issue #2459 scenario "TC-SALES-031 — Invoice Creation and Totals Verification via API" (P0).
 * Renumbered to 032: TC-SALES-030 is already taken (read-model totals, #2455/#2457).
 *
 * Invoices are a standalone sales document (`/api/sales/invoices`, gated by
 * `sales.invoices.manage`). The create command returns `{ invoiceId }`, so fields are read
 * back via GET. This spec snapshots the order grand total, creates an invoice with the same
 * totals, and verifies the invoice persists them (the totals-verification intent), and that
 * an invoice created from an order keeps that order link.
 */

type JsonRecord = Record<string, unknown>

const NONEXISTENT_UUID = '00000000-0000-4000-8000-000000000000'

async function readJson(response: APIResponse): Promise<JsonRecord> {
  const raw = await response.text()
  if (!raw) return {}
  try {
    return JSON.parse(raw) as JsonRecord
  } catch {
    return {}
  }
}

function listItems(body: JsonRecord): JsonRecord[] {
  expect(body.items).toEqual(expect.any(Array))
  return body.items as JsonRecord[]
}

function num(value: unknown): number {
  if (typeof value === 'number') return value
  if (typeof value === 'string' && value.trim().length) return Number(value)
  return Number.NaN
}

test.describe('TC-SALES-032 invoice create/read/update/delete + totals', () => {
  test('creates, reads, updates, and deletes an invoice preserving totals', async ({ request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    let orderId: string | null = null
    let invoiceId: string | null = null

    try {
      const orderResponse = await apiRequest(request, 'POST', '/api/sales/orders', {
        token,
        data: { currencyCode: 'USD' , lines: [{ currencyCode: 'USD', quantity: 1, name: 'QA seed line', unitPriceNet: 0, unitPriceGross: 0 }] },
      })
      expect(orderResponse.status()).toBe(201)
      orderId = (await readJson(orderResponse)).id as string
      expect(orderId).toBeTruthy()

      const lineResponse = await apiRequest(request, 'POST', '/api/sales/order-lines', {
        token,
        data: { orderId, currencyCode: 'USD', quantity: 1, name: `Invoice line ${Date.now()}`, unitPriceNet: 100, unitPriceGross: 100 },
      })
      expect(lineResponse.status()).toBe(201)

      const order = listItems(
        await readJson(await apiRequest(request, 'GET', `/api/sales/orders?id=${encodeURIComponent(orderId)}`, { token })),
      ).find((row) => row.id === orderId) ?? {}
      const orderGross = num(order.grandTotalGrossAmount)
      expect(orderGross).toBe(100)

      const createResponse = await apiRequest(request, 'POST', '/api/sales/invoices', {
        token,
        data: {
          orderId,
          currencyCode: 'USD',
          grandTotalNetAmount: 100,
          grandTotalGrossAmount: 100,
          lines: [{
            currencyCode: 'USD', quantity: 1, name: 'Invoice line',
            unitPriceNet: 100, unitPriceGross: 100, totalNetAmount: 100, totalGrossAmount: 100,
          }],
        },
      })
      expect(createResponse.status(), 'POST /api/sales/invoices should be 201').toBe(201)
      invoiceId = (await readJson(createResponse)).invoiceId as string
      expect(invoiceId, 'create response should carry invoiceId').toBeTruthy()

      const created = listItems(
        await readJson(await apiRequest(request, 'GET', `/api/sales/invoices?id=${encodeURIComponent(invoiceId)}`, { token })),
      ).find((row) => row.id === invoiceId) ?? {}
      expect(created.id).toBe(invoiceId)
      expect(created.created_at).toEqual(expect.any(String))
      expect(created.currency_code).toBe('USD')
      expect(typeof created.invoice_number).toBe('string')
      expect((created.invoice_number as string).length).toBeGreaterThan(0)
      // The invoice preserves the totals it was created with (matching the order).
      expect(num(created.grand_total_gross_amount)).toBe(orderGross)
      expect(created.order_id).toBe(orderId)

      const updatedDueDate = '2030-06-15T00:00:00.000Z'
      const updatedGrossTotal = 125.5
      const updateResponse = await apiRequest(request, 'PUT', '/api/sales/invoices', {
        token,
        data: { id: invoiceId, dueDate: updatedDueDate, grandTotalGrossAmount: updatedGrossTotal },
      })
      expect(updateResponse.status(), 'PUT /api/sales/invoices should be 200').toBe(200)
      expect((await readJson(updateResponse)).invoiceId).toBe(invoiceId)

      const updated = listItems(
        await readJson(await apiRequest(request, 'GET', `/api/sales/invoices?id=${encodeURIComponent(invoiceId)}`, { token })),
      ).find((row) => row.id === invoiceId) ?? {}
      expect(updated.id).toBe(invoiceId)
      expect(new Date(String(updated.due_date)).toISOString()).toBe(updatedDueDate)
      expect(num(updated.grand_total_gross_amount)).toBe(updatedGrossTotal)

      const deleteResponse = await apiRequest(
        request,
        'DELETE',
        `/api/sales/invoices?id=${encodeURIComponent(invoiceId)}`,
        { token },
      )
      expect(deleteResponse.status(), 'DELETE /api/sales/invoices should be 200').toBe(200)
      const deleted = await apiRequest(request, 'GET', `/api/sales/invoices?id=${encodeURIComponent(invoiceId)}`, { token })
      expect(deleted.status()).toBe(200)
      const afterDelete = listItems(await readJson(deleted))
      expect(afterDelete.some((row) => row.id === invoiceId)).toBeFalsy()
      const operation = expectOperation(deleteResponse, 'invoice deletion')
      expect(operation.commandId).toBe('sales.invoices.delete')

      const undo = await undoByToken(request, token, operation.undoToken)
      expect(undo.status(), await undo.text()).toBe(200)
      const restored = await apiRequest(request, 'GET', `/api/sales/invoices?id=${encodeURIComponent(invoiceId)}`, { token })
      expect(restored.status()).toBe(200)
      expect(listItems(await readJson(restored))).toEqual([
        expect.objectContaining({ id: invoiceId, order_id: orderId, created_at: created.created_at }),
      ])

      const redo = await redoByLogId(request, token, operation.logId)
      expect(redo.status(), await redo.text()).toBe(200)
      const staleUndo = await undoByToken(request, token, operation.undoToken)
      expect(staleUndo.status()).toBe(400)
      const repeatDelete = await apiRequest(request, 'DELETE', `/api/sales/invoices?id=${encodeURIComponent(invoiceId)}`, { token })
      expect(repeatDelete.status(), await repeatDelete.text()).toBe(404)
      const stillDeleted = await apiRequest(request, 'GET', `/api/sales/invoices?id=${encodeURIComponent(invoiceId)}`, { token })
      expect(stillDeleted.status()).toBe(200)
      expect(listItems(await readJson(stillDeleted))).toEqual([])
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/invoices', invoiceId)
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
    }
  })

  test('rejects an invoice that references an unknown order', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const response = await apiRequest(request, 'POST', '/api/sales/invoices', {
      token,
      data: { orderId: NONEXISTENT_UUID, currencyCode: 'USD' },
    })
    expect(response.status(), 'unknown order reference should be rejected with 400').toBe(400)
  })
})
