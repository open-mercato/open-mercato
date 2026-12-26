import { randomUUID } from 'node:crypto'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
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

export function stagePaymentStatusEvents(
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
  return saveAndClaim(transaction, pending, true)
}

async function updatePendingEvents(
  em: EntityManager,
  transaction: GatewayTransaction,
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
    await manager.flush()
    return next
  })
}

export async function deliverPaymentStatusEvents(
  em: EntityManager,
  transaction: GatewayTransaction,
  first?: Delivery | null,
) {
  let delivery = first === undefined && hasPendingStatusEvents(transaction)
    ? await updatePendingEvents(em, transaction)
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
      }, organizationEventScope(transaction))
      delivery = await updatePendingEvents(em, transaction, attempted, true)
    } catch (error) {
      await updatePendingEvents(em, transaction, attempted, false)
      throw error
    }
  }
}
