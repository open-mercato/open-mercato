export type ReservationBucketState = 'reserved' | 'allocated'
export type ReservationAllocationState = 'reserved' | 'partial' | 'allocated'

export type ReservationAllocationBucket = {
  balanceId?: string
  locationId: string
  lotId: string | null
  serialNumber: string | null
  quantity: number
  state?: ReservationBucketState
}

export function bucketLedgerState(
  bucket: { state?: ReservationBucketState },
  allocationState: ReservationAllocationState | undefined,
): ReservationBucketState {
  if (bucket.state === 'reserved' || bucket.state === 'allocated') return bucket.state
  if (allocationState === 'allocated') return 'allocated'
  return 'reserved'
}

export function recomputeAllocationState(
  buckets: Array<{ state?: ReservationBucketState; quantity: number }>,
): ReservationAllocationState {
  let reserved = false
  let allocated = false
  for (const bucket of buckets) {
    if (!(bucket.quantity > 0)) continue
    if (bucket.state === 'allocated') allocated = true
    else reserved = true
  }
  if (reserved && allocated) return 'partial'
  if (allocated) return 'allocated'
  return 'reserved'
}
