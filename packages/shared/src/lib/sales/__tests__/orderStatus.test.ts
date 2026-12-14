import { isCancelledOrderStatus } from '../orderStatus'

describe('isCancelledOrderStatus', () => {
  it('accepts both spellings, ignoring surrounding whitespace', () => {
    expect(isCancelledOrderStatus('canceled')).toBe(true)
    expect(isCancelledOrderStatus('cancelled')).toBe(true)
    expect(isCancelledOrderStatus(' cancelled ')).toBe(true)
  })

  it('rejects live statuses, empty values and other casing', () => {
    expect(isCancelledOrderStatus('confirmed')).toBe(false)
    expect(isCancelledOrderStatus('on_hold')).toBe(false)
    expect(isCancelledOrderStatus('Canceled')).toBe(false)
    expect(isCancelledOrderStatus('   ')).toBe(false)
    expect(isCancelledOrderStatus(null)).toBe(false)
    expect(isCancelledOrderStatus(undefined)).toBe(false)
  })
})
