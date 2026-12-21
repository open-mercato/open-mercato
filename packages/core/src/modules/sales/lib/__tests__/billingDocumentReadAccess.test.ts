import { canReadBillingDocuments } from '../billingDocumentDetail'

function grants(...granted: string[]) {
  return (features: string[]) => features.every((feature) => granted.includes(feature))
}

describe('canReadBillingDocuments', () => {
  it('accepts the view feature', async () => {
    await expect(canReadBillingDocuments('invoice', grants('sales.invoices.view'))).resolves.toBe(true)
    await expect(canReadBillingDocuments('credit_memo', grants('sales.credit_memos.view'))).resolves.toBe(true)
  })

  it('accepts the legacy manage feature', async () => {
    await expect(canReadBillingDocuments('invoice', grants('sales.invoices.manage'))).resolves.toBe(true)
    await expect(canReadBillingDocuments('credit_memo', grants('sales.credit_memos.manage'))).resolves.toBe(true)
  })

  it('refuses users with only the other document type or orders', async () => {
    await expect(canReadBillingDocuments('invoice', grants('sales.credit_memos.view', 'sales.orders.view'))).resolves.toBe(false)
    await expect(canReadBillingDocuments('credit_memo', grants('sales.invoices.manage'))).resolves.toBe(false)
  })
})
