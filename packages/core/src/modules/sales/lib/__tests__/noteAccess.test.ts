import { checkFeatureSetsWithLegacy } from '@open-mercato/shared/security/featurePolicy'
import { legacyNoteFeatureSets, requiredNoteFeatures } from '../noteAccess'

async function canRead(granted: string[], contextType: Parameters<typeof requiredNoteFeatures>[1]) {
  return checkFeatureSetsWithLegacy(
    requiredNoteFeatures('view', contextType),
    legacyNoteFeatureSets('view', contextType),
    (features) => features.every((feature) => granted.includes(feature)),
  )
}

describe('sales note access', () => {
  it('reads invoice and credit memo notes with the view features', async () => {
    await expect(canRead(['sales.invoices.view'], 'invoice')).resolves.toBe(true)
    await expect(canRead(['sales.credit_memos.view'], 'credit_memo')).resolves.toBe(true)
  })

  it('keeps accepting the manage features for reading invoice and credit memo notes', async () => {
    await expect(canRead(['sales.invoices.manage'], 'invoice')).resolves.toBe(true)
    await expect(canRead(['sales.credit_memos.manage'], 'credit_memo')).resolves.toBe(true)
  })

  it('refuses reading without either feature', async () => {
    await expect(canRead(['sales.orders.view'], 'invoice')).resolves.toBe(false)
    await expect(canRead(['sales.invoices.view'], 'credit_memo')).resolves.toBe(false)
  })

  it('reads notes of every kind with either the view or the legacy manage set', async () => {
    const base = ['sales.orders.view', 'sales.quotes.view']
    await expect(canRead([...base, 'sales.invoices.view', 'sales.credit_memos.view'], null)).resolves.toBe(true)
    await expect(canRead([...base, 'sales.invoices.manage', 'sales.credit_memos.manage'], null)).resolves.toBe(true)
    await expect(canRead(base, null)).resolves.toBe(false)
  })

  it('adds no alternative for writes or for order and quote notes', () => {
    expect(legacyNoteFeatureSets('manage', 'invoice')).toBeUndefined()
    expect(legacyNoteFeatureSets('view', 'order')).toBeUndefined()
    expect(requiredNoteFeatures('manage', 'invoice')).toEqual(['sales.invoices.manage'])
  })
})
