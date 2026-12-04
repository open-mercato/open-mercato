/** @jest-environment node */

import { bucketLedgerState, recomputeAllocationState } from '../reservationBuckets'

describe('reservation bucket ledger state', () => {
  it('keeps an explicit bucket state ahead of the reservation allocation state', () => {
    expect(bucketLedgerState({ state: 'reserved' }, 'allocated')).toBe('reserved')
    expect(bucketLedgerState({ state: 'allocated' }, 'reserved')).toBe('allocated')
  })

  it('treats a missing state as reserved unless the reservation is fully allocated', () => {
    expect(bucketLedgerState({}, 'reserved')).toBe('reserved')
    expect(bucketLedgerState({}, 'partial')).toBe('reserved')
    expect(bucketLedgerState({}, undefined)).toBe('reserved')
    expect(bucketLedgerState({}, 'allocated')).toBe('allocated')
  })

  it('recomputes partial when live buckets disagree', () => {
    expect(
      recomputeAllocationState([
        { state: 'allocated', quantity: 2 },
        { state: 'reserved', quantity: 3 },
      ]),
    ).toBe('partial')
    expect(recomputeAllocationState([{ state: 'allocated', quantity: 2 }, { state: 'reserved', quantity: 0 }])).toBe(
      'allocated',
    )
    expect(recomputeAllocationState([{ state: 'reserved', quantity: 2 }])).toBe('reserved')
  })
})
