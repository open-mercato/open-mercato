import type { CommunicationChannel, CommunicationChannelStatus } from '../data/entities'

export type ChannelLifecycleFields = {
  status?: CommunicationChannelStatus
  isActive?: boolean
  deletedAt?: Date | null
  credentialsRef?: string | null
}

function sameDate(a: Date | null | undefined, b: Date | null | undefined): boolean {
  const aMs = a instanceof Date ? a.getTime() : null
  const bMs = b instanceof Date ? b.getTime() : null
  return aMs === bMs
}

function sameNullableString(a: string | null | undefined, b: string | null | undefined): boolean {
  return (a ?? null) === (b ?? null)
}

/**
 * Apply channel lifecycle fields (`status`, `isActive`, `deletedAt`, `credentialsRef`)
 * and increment `lifecycleGeneration` whenever at least one of those four fields changes,
 * or unconditionally when `options.force` is `true` (used by reconnect / `applyConnectionState`,
 * where credentials may be replaced without changing the column values).
 *
 * Returns `true` when `lifecycleGeneration` was incremented.
 */
export function bumpChannelLifecycleGeneration(
  channel: CommunicationChannel,
  nextFields: ChannelLifecycleFields,
  options?: { force?: boolean },
): boolean {
  let changed = false

  if (nextFields.status !== undefined && channel.status !== nextFields.status) {
    changed = true
  }
  if (nextFields.isActive !== undefined && channel.isActive !== nextFields.isActive) {
    changed = true
  }
  if (nextFields.deletedAt !== undefined && !sameDate(channel.deletedAt, nextFields.deletedAt)) {
    changed = true
  }
  if (nextFields.credentialsRef !== undefined && !sameNullableString(channel.credentialsRef, nextFields.credentialsRef)) {
    changed = true
  }

  if (nextFields.status !== undefined) channel.status = nextFields.status
  if (nextFields.isActive !== undefined) channel.isActive = nextFields.isActive
  if (nextFields.deletedAt !== undefined) channel.deletedAt = nextFields.deletedAt
  if (nextFields.credentialsRef !== undefined) channel.credentialsRef = nextFields.credentialsRef

  if (changed || options?.force === true) {
    const current = BigInt(channel.lifecycleGeneration ?? '0')
    channel.lifecycleGeneration = (current + 1n).toString()
    return true
  }
  return false
}
