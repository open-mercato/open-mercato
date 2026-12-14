import type { EntityManager } from '@mikro-orm/postgresql'
import { isUniqueViolation } from '@open-mercato/shared/lib/crud/errors'
import { parseDecimal } from '@open-mercato/shared/lib/decimal'
import { SalesPayment, SalesPaymentOperationKey } from '../data/entities'

export const PAYMENT_OPERATION_KEY_INDEX = 'sales_payments_order_operation_key_unique'
export const PAYMENT_OPERATION_KEY_LEDGER_UNIQUE = 'sales_payment_operation_keys_order_key_unique'

export type PaymentOperationKeyScope = { tenantId: string; organizationId: string }

export type PaymentOperationKeyReplay = 'duplicate' | 'conflict' | 'retired'

/** A 23505 on either guard of the key: the ledger's unique pair or the payments' partial index. */
export function isPaymentOperationKeyViolation(err: unknown): boolean {
  return isUniqueViolation(err, PAYMENT_OPERATION_KEY_LEDGER_UNIQUE) || isUniqueViolation(err, PAYMENT_OPERATION_KEY_INDEX)
}

export async function findPaymentOperationKey(
  em: EntityManager,
  lookup: PaymentOperationKeyScope & { orderId: string; operationKey: string },
): Promise<SalesPaymentOperationKey | null> {
  return em.findOne(SalesPaymentOperationKey, {
    tenantId: lookup.tenantId,
    organizationId: lookup.organizationId,
    orderId: lookup.orderId,
    operationKey: lookup.operationKey,
  })
}

/**
 * How a create that sent an already-recorded key is answered: the same amount
 * (decimal equality) and currency (case-insensitive) is a duplicate of the live
 * payment; anything else conflicts; a key whose payment was removed stays retired.
 */
export function resolvePaymentOperationKeyReplay(
  entry: Pick<SalesPaymentOperationKey, 'paymentId' | 'amount'>,
  request: { amount: string; currencyCode: string },
): PaymentOperationKeyReplay {
  if (!entry.paymentId) return 'retired'
  const recorded = parseDecimal(entry.amount?.amount)
  const requested = parseDecimal(request.amount)
  const sameAmount = recorded !== null && requested !== null && recorded.eq(requested)
  const sameCurrency =
    typeof entry.amount?.currencyCode === 'string' &&
    entry.amount.currencyCode.trim().toUpperCase() === request.currencyCode.trim().toUpperCase()
  return sameAmount && sameCurrency ? 'duplicate' : 'conflict'
}

/** Clears payment_id on the ledger rows of removed payments; the rows themselves are never deleted. */
export async function retirePaymentOperationKeys(
  em: EntityManager,
  scope: PaymentOperationKeyScope & { paymentIds: readonly string[] },
): Promise<void> {
  const paymentIds = Array.from(new Set(scope.paymentIds.filter((id) => typeof id === 'string' && id.length > 0)))
  if (!paymentIds.length) return
  await em.nativeUpdate(
    SalesPaymentOperationKey,
    { tenantId: scope.tenantId, organizationId: scope.organizationId, paymentId: { $in: paymentIds } },
    { paymentId: null, updatedAt: new Date() },
  )
}

/** Retires the keys of every keyed payment currently attached to an order, before the order's payments are hard-deleted. */
export async function retireOrderPaymentOperationKeys(
  em: EntityManager,
  scope: PaymentOperationKeyScope & { orderId: string },
): Promise<void> {
  const keyed = await em.find(
    SalesPayment,
    {
      order: scope.orderId,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      operationKey: { $ne: null },
    },
    // Kept out of the identity map: the order-graph restore recreates these payments
    // under the same ids right after they are native-deleted.
    { fields: ['id'], disableIdentityMap: true },
  )
  await retirePaymentOperationKeys(em, { ...scope, paymentIds: keyed.map((payment) => payment.id) })
}

/** Points a retired key back at its restored payment (redo of a create, undo of a delete, order-graph restore). */
export async function relinkPaymentOperationKey(
  em: EntityManager,
  link: PaymentOperationKeyScope & { orderId: string; operationKey: string; paymentId: string },
): Promise<void> {
  const scope = { tenantId: link.tenantId, organizationId: link.organizationId }
  const relinked = await em.nativeUpdate(
    SalesPaymentOperationKey,
    { ...scope, orderId: link.orderId, operationKey: link.operationKey, paymentId: null },
    { paymentId: link.paymentId, updatedAt: new Date() },
  )
  if (relinked > 0) return
  if ((await em.count(SalesPaymentOperationKey, { ...scope, paymentId: link.paymentId })) > 0) return
  // sales.payments.update can move a keyed payment to another order; its ledger row
  // keeps the order that created it. Re-link that row only when it is the one retired
  // row with this key.
  const retired = await em.find(
    SalesPaymentOperationKey,
    { ...scope, operationKey: link.operationKey, paymentId: null },
    { fields: ['id'], limit: 2, disableIdentityMap: true },
  )
  if (retired.length !== 1) return
  await em.nativeUpdate(
    SalesPaymentOperationKey,
    { ...scope, id: retired[0].id, paymentId: null },
    { paymentId: link.paymentId, updatedAt: new Date() },
  )
}
