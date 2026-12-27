import { randomUUID } from 'node:crypto'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { createRoutedQueueProducer } from '@open-mercato/queue'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import type { UnifiedPaymentStatus } from '@open-mercato/shared/modules/payment_gateways/types'
import { GatewayTransaction } from '../data/entities'
import { emitPaymentGatewayEvent } from '../events'
import { readGatewayMetadata } from './transaction-fields'

const eventMap = {
  authorized: 'payment_gateways.payment.authorized',
  captured: 'payment_gateways.payment.captured',
  partially_captured: 'payment_gateways.payment.partially_captured',
  partially_refunded: 'payment_gateways.payment.partially_refunded',
  expired: 'payment_gateways.session.expired',
  failed: 'payment_gateways.payment.failed',
  refunded: 'payment_gateways.payment.refunded',
  cancelled: 'payment_gateways.payment.cancelled',
} as const satisfies Partial<Record<UnifiedPaymentStatus, Parameters<typeof emitPaymentGatewayEvent>[0]>>

const deliverySchema = z.object({
  deliveryId: z.string().uuid(),
  status: z.enum(Object.keys(eventMap) as Array<keyof typeof eventMap>),
  previousStatus: z.string().optional(),
  leasedUntil: z.number().optional(),
})
type Delivery = z.infer<typeof deliverySchema>
const DELIVERY_LEASE_MS = 60_000

export const paymentStatusRecoverySchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid(),
})
type RecoveryTarget = z.infer<typeof paymentStatusRecoverySchema>
type RecoveryJob = { statusDelivery: RecoveryTarget }
let recoveryQueue: ReturnType<typeof createRoutedQueueProducer<RecoveryJob>> | undefined

async function scheduleRecovery(target: RecoveryTarget, jobId: string, delayMs: number) {
  recoveryQueue ??= createRoutedQueueProducer<RecoveryJob>('payment-gateways-status-poller')
  const { id, tenantId, organizationId } = target
  await recoveryQueue.enqueue({ statusDelivery: { id, tenantId, organizationId } }, { jobId, delayMs })
}

function readPending(transaction: GatewayTransaction) {
  const { pendingStatusEvents } = readGatewayMetadata(transaction.gatewayMetadata)
  return pendingStatusEvents === undefined ? [] : deliverySchema.array().parse(pendingStatusEvents)
}

export function hasPendingStatusEvents(transaction: GatewayTransaction) {
  return readPending(transaction).length > 0
}

function saveAndClaim(transaction: GatewayTransaction, pending: Delivery[], claim: boolean) {
  const delivery = pending[0]
  const now = Date.now()
  const available = claim && delivery && (!delivery.leasedUntil || delivery.leasedUntil <= now)
  if (available) delivery.leasedUntil = now + DELIVERY_LEASE_MS
  const metadata = { ...readGatewayMetadata(transaction.gatewayMetadata) }
  if (pending.length) metadata.pendingStatusEvents = pending
  else delete metadata.pendingStatusEvents
  transaction.gatewayMetadata = metadata
  return available ? delivery : null
}

export async function stagePaymentStatusEvents(
  transaction: GatewayTransaction,
  nextStatus: UnifiedPaymentStatus,
  previousStatus?: UnifiedPaymentStatus,
  impliedCaptureStatus?: UnifiedPaymentStatus | null,
) {
  const pending = readPending(transaction)
  if (impliedCaptureStatus) pending.push({ deliveryId: randomUUID(), status: 'captured', previousStatus })
  if (nextStatus !== 'pending' && nextStatus !== 'unknown') {
    pending.push({ deliveryId: randomUUID(), status: nextStatus, previousStatus: impliedCaptureStatus ?? previousStatus })
  }
  const delivery = saveAndClaim(transaction, pending, true)
  const staged = pending.at(-1)
  if (staged) await scheduleRecovery(transaction, staged.deliveryId, DELIVERY_LEASE_MS)
  return delivery
}

async function updatePendingEvents(
  em: EntityManager,
  transaction: RecoveryTarget,
  attempted?: Delivery,
  delivered = false,
) {
  const scope = { tenantId: transaction.tenantId, organizationId: transaction.organizationId }
  return em.fork().transactional(async (manager) => {
    const current = await findOneWithDecryption(manager, GatewayTransaction,
      { id: transaction.id, ...scope, deletedAt: null }, { lockMode: LockMode.PESSIMISTIC_WRITE }, scope)
    if (!current) return null
    const pending = readPending(current)
    const head = pending[0]
    if (!head) return null
    if (attempted) {
      if (head.deliveryId !== attempted.deliveryId || head.leasedUntil !== attempted.leasedUntil) return null
      if (delivered) pending.shift()
      else delete head.leasedUntil
    }
    const next = saveAndClaim(current, pending, !attempted || delivered)
    if (!attempted && !next && head.leasedUntil) {
      await scheduleRecovery(current, `${head.deliveryId}-${head.leasedUntil}`, Math.max(1, head.leasedUntil - Date.now()))
    }
    await manager.flush()
    return { current, next }
  })
}

export async function recoverPaymentStatusEvents(em: EntityManager, target: RecoveryTarget) {
  const claimed = await updatePendingEvents(em, target)
  if (claimed?.next) await deliverPaymentStatusEvents(em, claimed.current, claimed.next)
}

export async function deliverPaymentStatusEvents(
  em: EntityManager,
  transaction: GatewayTransaction,
  first?: Delivery | null,
) {
  let delivery = first === undefined && hasPendingStatusEvents(transaction)
    ? (await updatePendingEvents(em, transaction))?.next
    : first
  while (delivery) {
    const attempted = delivery
    try {
      await emitPaymentGatewayEvent(eventMap[delivery.status], {
        transactionId: transaction.id,
        paymentId: transaction.paymentId,
        providerKey: transaction.providerKey,
        organizationId: transaction.organizationId,
        tenantId: transaction.tenantId,
        deliveryId: delivery.deliveryId,
        ...(delivery.previousStatus ? { previousStatus: delivery.previousStatus } : {}),
      }, { ...organizationEventScope(transaction), persistent: true, enqueue: { jobId: delivery.deliveryId } })
      delivery = (await updatePendingEvents(em, transaction, attempted, true))?.next
    } catch (error) {
      await updatePendingEvents(em, transaction, attempted, false)
      throw error
    }
  }
}
