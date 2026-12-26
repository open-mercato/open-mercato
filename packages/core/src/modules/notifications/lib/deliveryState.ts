import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { Notification } from '../data/entities'

const CLAIM_MS = 5 * 60_000
const COMPLETED = 'completed'

async function transitionDelivery(
  em: EntityManager,
  notification: Notification,
  channel: string,
  expected: string | null,
  next: string | null,
): Promise<boolean> {
  const { id, tenantId, recipientUserId } = notification
  const organizationId = notification.organizationId ?? null
  return em.fork().transactional(async (transaction) => {
    const row = await findOneWithDecryption(
      transaction,
      Notification,
      { id, tenantId, organizationId, recipientUserId },
      { lockMode: LockMode.PESSIMISTIC_WRITE, fields: ['id', 'deliveryState'] },
      { tenantId, organizationId },
    )
    if (!row) return false
    const state = row.deliveryState ?? {}
    const current = state[channel]
    if (expected === null) {
      if (current === COMPLETED) return false
      if (current && Date.parse(current) > Date.now()) {
        throw new Error('[internal] Notification channel delivery already in progress')
      }
    } else if (current !== expected) {
      return false
    }
    const updated = { ...state }
    if (next === null) delete updated[channel]
    else updated[channel] = next
    row.deliveryState = updated
    await transaction.flush()
    return true
  })
}

export async function deliverNotificationOnce(
  em: EntityManager,
  notification: Notification,
  channel: string,
  deliver: () => void | Promise<void>,
): Promise<void> {
  const lease = new Date(Date.now() + CLAIM_MS).toISOString()
  if (!(await transitionDelivery(em, notification, channel, null, lease))) return
  try {
    await deliver()
  } catch (error) {
    await transitionDelivery(em, notification, channel, lease, null)
    throw error
  }
  await transitionDelivery(em, notification, channel, lease, COMPLETED)
}
