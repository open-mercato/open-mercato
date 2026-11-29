import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CommunicationChannel } from '../data/entities'

/**
 * Ingest fence for the inbound-sources setting
 * (.ai/specs/2026-11-29-channel-inbound-sources.md, D7).
 *
 * Workers call this immediately before ingesting each message. The read takes
 * `FOR SHARE` on the channel row and the setting change takes `FOR UPDATE`, so
 * every message is checked against the committed setting: once a change has
 * committed, no worker that started from the previous setting writes another
 * message. The lock is released before the ingest itself runs, because holding
 * it would pin a second pooled connection per in-flight message.
 */
export async function inboundSourcesStillCurrent(
  em: EntityManager,
  channel: Pick<CommunicationChannel, 'id' | 'tenantId' | 'organizationId'>,
  startingVersion: number | null,
): Promise<boolean> {
  const current = await em.fork({ clear: true }).transactional(async (transaction) => {
    const scope = { tenantId: channel.tenantId, organizationId: channel.organizationId ?? null }
    return findOneWithDecryption(
      transaction,
      CommunicationChannel,
      { id: channel.id, ...scope, deletedAt: null },
      { lockMode: LockMode.PESSIMISTIC_READ, refresh: true },
      scope,
    )
  })
  if (!current) return false
  return (current.inboundSourcesUpdatedAt?.getTime() ?? null) === startingVersion
}
