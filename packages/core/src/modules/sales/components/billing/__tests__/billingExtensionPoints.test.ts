import { resolveExtensionPointPattern } from '@open-mercato/shared/modules/widgets/extension-points'
import { extensionPoints } from '../../../extension-points'

describe('billing document extension points', () => {
  it('declares the invoice and credit memo list tables', () => {
    expect(extensionPoints.hosts.invoicesTable.tableId).toBe('sales.invoices')
    expect(extensionPoints.hosts.creditMemosTable.tableId).toBe('sales.credit_memos')
  })

  it('resolves the detail header spot for both document kinds', () => {
    const { pattern } = extensionPoints.hosts.billingDocumentHeader
    expect(resolveExtensionPointPattern(pattern, { kind: 'invoice' })).toBe('detail:sales.invoice:header')
    expect(resolveExtensionPointPattern(pattern, { kind: 'credit_memo' })).toBe('detail:sales.credit_memo:header')
  })
})
