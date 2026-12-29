import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createSalesOrderFixture, deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'
import { expectOperation } from '@open-mercato/core/helpers/integration/undoHarness'

export const integrationMeta = { dependsOnModules: ['sales', 'audit_logs'] }

const invoicePath = '/api/sales/invoices'
const creditMemoPath = '/api/sales/credit-memos'
const undoPath = '/api/audit_logs/audit-logs/actions/undo'

test('TC-SALES-13492: Audit logs restores a deleted credit memo with its original number and totals', async ({ page, request }, testInfo) => {
  const token = await getAuthToken(request, 'admin')
  const fixtureId = randomUUID()
  const creditMemoNumber = 'QA-CM-' + fixtureId
  const lines = [{ name: 'QA service correction', quantity: 1, currencyCode: 'USD', unitPriceNet: 10, unitPriceGross: 12.30 }]
  let orderId: string | null = null
  let invoiceId: string | null = null
  let creditMemoId: string | null = null

  try {
    orderId = await createSalesOrderFixture(request, token)
    const invoice = await apiRequest(request, 'POST', invoicePath, {
      token, data: { orderId, invoiceNumber: 'QA-INV-' + fixtureId, currencyCode: 'USD', lines },
    })
    expect(invoice.status()).toBe(201)
    const invoiceResult = await readJsonSafe<{ id?: string; invoiceId?: string }>(invoice)
    invoiceId = expectId(invoiceResult?.invoiceId ?? invoiceResult?.id, 'created invoice')

    const memo = await apiRequest(request, 'POST', creditMemoPath, {
      token,
      data: {
        orderId, invoiceId, creditMemoNumber, reason: 'QA service correction', currencyCode: 'USD', lines,
        grandTotalNetAmount: '10.00', grandTotalGrossAmount: '12.30',
      },
    })
    expect(memo.status()).toBe(201)
    const memoResult = await readJsonSafe<{ id?: string; creditMemoId?: string }>(memo)
    creditMemoId = expectId(memoResult?.creditMemoId ?? memoResult?.id, 'created credit memo')

    const readMemos = async () => {
      const response = await apiRequest(request, 'GET', creditMemoPath + '?id=' + creditMemoId, { token })
      expect(response.status()).toBe(200)
      const documentList = await readJsonSafe<{ items: Array<Record<string, unknown>> }>(response)
      expect(documentList?.items).toBeDefined()
      return documentList!.items
    }
    const original = {
      id: creditMemoId, invoice_id: invoiceId, credit_memo_number: creditMemoNumber, grand_total_gross_amount: expect.anything(),
    }
    const before = await readMemos()
    expect(before).toEqual([expect.objectContaining(original)])
    expect(String(before[0].grand_total_gross_amount)).toMatch(/^12\.30*$/)

    const deletion = await apiRequest(request, 'DELETE', creditMemoPath, { token, data: { id: creditMemoId } })
    expect(deletion.status()).toBe(200)
    const operation = expectOperation(deletion, 'credit memo deletion')
    expect(await readMemos()).toEqual([])

    await login(page, 'admin')
    await page.goto('/backend/audit-logs')
    const row = page.getByRole('row').filter({ hasText: creditMemoId }).filter({ hasText: 'Delete credit memo' })
    const undo = row.getByRole('button', { name: /^Undo this action(?:$|:)/ })
    await expect(undo).toBeEnabled()
    const [replay] = await Promise.all([
      page.waitForResponse((response) => new URL(response.url()).pathname === undoPath && response.request().method() === 'POST'),
      undo.click(),
    ])
    expect(replay.request().postDataJSON()?.undoToken === operation.undoToken, 'Undo uses the deletion token').toBe(true)
    expect(replay.status()).toBe(200)
    expect(await readMemos()).toEqual([
      expect.objectContaining({ ...original, grand_total_gross_amount: before[0].grand_total_gross_amount }),
    ])
    await expect(undo).toHaveCount(0)
    const undoneRow = row.filter({ has: page.getByRole('button', { name: /^Redo this action(?:$|:)/ }) })
    await expect(undoneRow).toBeVisible()
    await undoneRow.screenshot({ path: testInfo.outputPath('restored-credit-memo.png') })
  } finally {
    await deleteSalesEntityIfExists(request, token, creditMemoPath, creditMemoId)
    await deleteSalesEntityIfExists(request, token, invoicePath, invoiceId)
    await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
  }
})
