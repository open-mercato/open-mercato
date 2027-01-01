import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CommunicationChannel } from '../data/entities'
import { isCredentialCleanupLeaseKey } from './credential-revocation-fence'
import { isPushStateKey } from './push-state'

export function syncState(
  state: Record<string, unknown> | null | undefined,
  extraPushStateKeys?: readonly string[],
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(state ?? {}).filter(([key]) =>
    !isPushStateKey(key, extraPushStateKeys) && !isCredentialCleanupLeaseKey(key),
  ))
}

export function sameSyncState(
  previous: Record<string, unknown>,
  current: Record<string, unknown> | null | undefined,
  extraPushStateKeys?: readonly string[],
): boolean {
  return serializeState(previous) === serializeState(syncState(current, extraPushStateKeys))
}

export async function withLockedChannel<Result>(
  em: EntityManager,
  channel: Pick<CommunicationChannel, 'id' | 'tenantId' | 'organizationId'>,
  update: (current: CommunicationChannel, transaction: EntityManager) => Promise<Result>,
  options: { beforeLock?: (transaction: EntityManager) => Promise<void> } = {},
): Promise<Result | undefined> {
  return em.fork({ clear: true }).transactional(async (transaction) => {
    if (options.beforeLock) await options.beforeLock(transaction)
    const scope = { tenantId: channel.tenantId, organizationId: channel.organizationId ?? null }
    const current = await findOneWithDecryption(transaction, CommunicationChannel, {
      id: channel.id,
      ...scope,
      deletedAt: null,
    }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, scope)
    if (!current) return undefined
    return update(current, transaction)
  })
}

function serializeState(state: Record<string, unknown>): string {
  return JSON.stringify(state, (_key, value: unknown) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)))
    }
    return value
  })
}
