import type { CheckoutSession } from '../../data/entities'
import { clearQuotedTotalsAfterCartChange } from '../quotedTotalsInvalidation'

const eur = (amount: string) => ({ amount, currencyCode: 'EUR', currencyDecimalPlaces: 2 })

function session(quotedTotals: unknown): CheckoutSession {
  return {
    id: 'session-1',
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    quotedTotals,
    invalidationReason: null,
    updatedAt: new Date('2026-12-22T10:00:00.000Z'),
  } as unknown as CheckoutSession
}

const totals = (cartUpdatedAt: string) => ({
  goodsGross: eur('1'), deliveryCost: eur('1'), deliveryDiscount: eur('0'), payableGross: eur('2'),
  currencyCode: 'EUR', appliedPromotionIds: [], cartUpdatedAt, evaluatedAt: '2026-12-22T10:00:00.000Z',
})

describe('clearQuotedTotalsAfterCartChange (§5.2 cart change)', () => {
  it('clears stale totals pinned to the stale cart version and returns a copy, leaving the entity alone', async () => {
    const execute = jest.fn(async () => ({ affectedRows: 1 }))
    const row = session(totals('2026-12-22T09:00:00.000Z'))

    const shown = await clearQuotedTotalsAfterCartChange({ execute } as never, row, new Date('2026-12-22T09:05:00.000Z'))

    expect(shown.quotedTotals).toBeNull()
    expect(shown.invalidationReason).toBe('cart_changed')
    expect(shown.updatedAt).toEqual(row.updatedAt)
    expect(row.quotedTotals).toEqual(totals('2026-12-22T09:00:00.000Z'))
    expect(execute).toHaveBeenCalledWith(expect.stringContaining("quoted_totals->>'cartUpdatedAt' = ?"), ['session-1', 'tenant-1', 'org-1', '2026-12-22T09:00:00.000Z'], 'run')
  })

  it('compares the cart versions as instants, not as strings', async () => {
    const execute = jest.fn()
    const row = session(totals('2026-12-22T09:00:00.000Z'))

    await expect(clearQuotedTotalsAfterCartChange({ execute } as never, row, '2026-12-22T10:00:00+01:00')).resolves.toBe(row)
    expect(execute).not.toHaveBeenCalled()
  })

  it('does nothing without stored totals or with a stored value of another shape', async () => {
    const execute = jest.fn()
    for (const value of [null, { cartUpdatedAt: 'x' }]) {
      const row = session(value)
      await expect(clearQuotedTotalsAfterCartChange({ execute } as never, row, '2026-12-22T09:05:00.000Z')).resolves.toBe(row)
    }
    expect(execute).not.toHaveBeenCalled()
  })
})
