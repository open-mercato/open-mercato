jest.mock('@open-mercato/ui/backend/DataTable', () => ({ DataTable: () => null }))
import { resolveBalanceStatus } from '../WmsSkuDetailPage'

const now = Date.parse('2026-12-01T00:00:00Z')

function balance(onHand: number, reserved: number, allocated = 0, available = onHand - reserved) {
  return {
    id: 'balance-1',
    quantity_on_hand: onHand,
    quantity_reserved: reserved,
    quantity_allocated: allocated,
    quantity_available: available,
  }
}

describe('resolveBalanceStatus', () => {
  it('reports Empty for an all-zero bucket, ahead of other checks', () => {
    const status = resolveBalanceStatus(balance(0, 0, 0, 0), undefined, 0, now)
    expect(status).toEqual({
      variant: 'neutral',
      labelKey: 'wms.backend.sku.distribution.status.empty',
      labelFallback: 'Empty',
    })
  })

  it('reports Empty even when the bucket has an expired lot', () => {
    const status = resolveBalanceStatus(
      balance(0, 0, 0, 0),
      { id: 'lot-1', status: 'expired' },
      0,
      now,
    )
    expect(status.labelKey).toBe('wms.backend.sku.distribution.status.empty')
  })

  it('does not report Empty when any quantity is non-zero', () => {
    expect(resolveBalanceStatus(balance(1, 0, 0, 1), undefined, 0, now).labelKey).not.toBe(
      'wms.backend.sku.distribution.status.empty',
    )
    expect(resolveBalanceStatus(balance(0, 1, 0, -1), undefined, 0, now).labelKey).not.toBe(
      'wms.backend.sku.distribution.status.empty',
    )
    expect(resolveBalanceStatus(balance(0, 0, 1, 0), undefined, 0, now).labelKey).not.toBe(
      'wms.backend.sku.distribution.status.empty',
    )
  })

  it('still reports Available for a stocked bucket with no other condition', () => {
    const status = resolveBalanceStatus(balance(5, 0, 0, 5), undefined, 0, now)
    expect(status.labelKey).toBe('wms.backend.sku.distribution.status.available')
  })
})
