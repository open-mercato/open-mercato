import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createSalesOrderFixture, deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'
import { expectOperation, undoByToken } from '@open-mercato/core/helpers/integration/undoHarness'

export const integrationMeta = { dependsOnModules: ['sales', 'audit_logs'] }

const invoicePath = '/api/sales/invoices'
const redoPath = '/api/audit_logs/audit-logs/actions/redo'
const documents = [
  { path: invoicePath, idField: 'invoiceId', numberField: 'invoice_number', title: 'invoice' },
  { path: '/api/sales/credit-memos', idField: 'creditMemoId', numberField: 'credit_memo_number', title: 'credit memo' },
] as const

for (const document of documents) {
  test('TC-SALES-13493: Audit logs redoes ' + document.title + ' creation with the same ID and number', async ({ page, request }, testInfo) => {
    const token = await getAuthToken(request, 'admin')
    const lines = [{ name: 'QA service', quantity: 1, currencyCode: 'USD', unitPriceNet: 10, unitPriceGross: 12.30 }]
    let orderId: string | null = null
    let supportingInvoiceId: string | null = null
    let documentId: string | null = null
    let redoneId: string | null = null

    try {
      orderId = await createSalesOrderFixture(request, token)
      const input = { orderId, currencyCode: 'USD', lines }
      if (document.path !== invoicePath) {
        const supportingInvoice = await apiRequest(request, 'POST', invoicePath, { token, data: input })
        expect(supportingInvoice.status()).toBe(201)
        const invoice = await readJsonSafe<{ id?: string; invoiceId?: string }>(supportingInvoice)
        supportingInvoiceId = expectId(invoice?.invoiceId ?? invoice?.id, 'created supporting invoice')
      }

      const response = await apiRequest(request, 'POST', document.path, {
        token, data: supportingInvoiceId ? { ...input, invoiceId: supportingInvoiceId } : input,
      })
      expect(response.status()).toBe(201)
      const result = await readJsonSafe<Record<string, unknown>>(response)
      documentId = expectId(result?.[document.idField] ?? result?.id, 'created billing document')
      const creation = expectOperation(response, 'billing document creation')
      const readDocuments = async () => {
        const list = await apiRequest(request, 'GET', document.path + '?orderId=' + orderId, { token })
        expect(list.status()).toBe(200)
        const data = await readJsonSafe<{ items: Array<Record<string, unknown>> }>(list)
        expect(data?.items).toBeDefined()
        return data!.items
      }
      const before = await readDocuments()
      expect(before).toEqual([expect.objectContaining({ id: documentId, [document.numberField]: expect.any(String) })])
      const originalNumber = before[0][document.numberField]

      const undo = await undoByToken(request, token, creation.undoToken)
      expect(undo.status()).toBe(200)
      expect(await readDocuments()).toEqual([])

      await login(page, 'admin')
      await page.goto('/backend/audit-logs')
      const rows = page.getByRole('row').filter({ hasText: documentId })
        .filter({ has: page.getByText('Create ' + document.title, { exact: true }) })
      const redo = rows.getByRole('button', { name: /^Redo this action(?:$|:)/ })
      await expect(redo).toBeEnabled()
      const [replay] = await Promise.all([
        page.waitForResponse((response) => new URL(response.url()).pathname === redoPath && response.request().method() === 'POST'),
        redo.click(),
      ])
      expect(replay.status()).toBe(200)
      const after = await readDocuments()
      redoneId = typeof after[0]?.id === 'string' ? after[0].id : null
      expect(after).toEqual([expect.objectContaining({ id: documentId, [document.numberField]: originalNumber })])
      await rows.first().screenshot({ path: testInfo.outputPath('redone-' + document.title.replace(' ', '-') + '.png') })
    } finally {
      if (redoneId && redoneId !== documentId) await deleteSalesEntityIfExists(request, token, document.path, redoneId)
      await deleteSalesEntityIfExists(request, token, document.path, documentId)
      await deleteSalesEntityIfExists(request, token, invoicePath, supportingInvoiceId)
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
    }
  })
}
