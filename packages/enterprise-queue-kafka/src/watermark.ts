export type PendingPartitionCommit = {
  offset: bigint
  leaderEpoch: number
}

type TrackedEntry = {
  offset: bigint
  leaderEpoch: number
  settled: boolean
}

/**
 * Tracks in-flight records for a single Kafka partition in strictly monotonic
 * offset order and advances the committable offset strictly to
 * `highestContiguousSettledOffset + 1`.
 */
export class PartitionWatermarkTracker {
  private readonly entries: TrackedEntry[] = []
  private contiguousCommit: PendingPartitionCommit | null = null
  private lastCommittedOffset: bigint | null = null
  private lastAdmittedOffset: bigint | null = null

  get inFlightCount(): number {
    return this.entries.length
  }

  admit(offset: bigint, leaderEpoch: number): boolean {
    if (this.lastAdmittedOffset !== null && offset <= this.lastAdmittedOffset) {
      return false
    }
    if (this.lastCommittedOffset !== null && offset < this.lastCommittedOffset) {
      return false
    }
    this.lastAdmittedOffset = offset
    this.entries.push({ offset, leaderEpoch, settled: false })
    return true
  }

  settle(offset: bigint): PendingPartitionCommit | null {
    const entry = this.entries.find((item) => item.offset === offset)
    if (!entry) return this.getPendingCommit()
    entry.settled = true
    while (this.entries.length > 0 && this.entries[0].settled) {
      const head = this.entries.shift()!
      this.contiguousCommit = {
        offset: head.offset + 1n,
        leaderEpoch: head.leaderEpoch,
      }
    }
    return this.getPendingCommit()
  }

  getPendingCommit(): PendingPartitionCommit | null {
    if (!this.contiguousCommit) return null
    if (this.lastCommittedOffset !== null && this.contiguousCommit.offset <= this.lastCommittedOffset) {
      return null
    }
    return this.contiguousCommit
  }

  markCommitted(offset: bigint): void {
    if (this.lastCommittedOffset === null || offset > this.lastCommittedOffset) {
      this.lastCommittedOffset = offset
    }
  }

  reset(): void {
    this.entries.length = 0
    this.contiguousCommit = null
    this.lastCommittedOffset = null
    this.lastAdmittedOffset = null
  }
}
