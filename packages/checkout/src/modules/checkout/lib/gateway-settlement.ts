import { parseDecimal } from '@open-mercato/shared/lib/decimal'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import type { GatewayTransaction } from '@open-mercato/core/modules/payment_gateways/data/entities'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { CheckoutTransaction } from '../data/entities'
import { isTerminalCheckoutStatus } from './utils'

export async function readGatewaySettlement(
  container: SoftResolver,
  em: EntityManager,
  gatewayTransactionId: string,
  transaction: Pick<CheckoutTransaction, 'id' | 'amount' | 'currencyCode'>,
  scope: { organizationId: string; tenantId: string },
  lock = false,
) {
  const entity = tryResolve<typeof GatewayTransaction>(container, 'GatewayTransaction')
  if (!entity) return undefined
  const gateway = await findOneWithDecryption(em, entity,
    { id: gatewayTransactionId, paymentId: transaction.id, ...scope, deletedAt: null },
    { fields: ['id', 'unifiedStatus', 'capturedAmount', 'currencyCode'], refresh: true, ...(lock ? { lockMode: LockMode.PESSIMISTIC_READ } : {}) },
    scope,
  )
  if (gateway?.unifiedStatus === 'captured') {
    const received = parseDecimal(gateway.capturedAmount)
    const due = parseDecimal(transaction.amount)
    if (!received || !due || received.lte(0) || gateway.currencyCode !== transaction.currencyCode || received.gt(due)) return undefined
    if (received.lt(due)) return 'partially_captured'
  }
  return gateway?.unifiedStatus
}

export function isRefundStatus(status?: string | null): status is 'refunded' | 'partially_refunded' {
  return status === 'refunded' || status === 'partially_refunded'
}

export function checkoutStatusAfterRefund(
  current: CheckoutTransaction['status'],
  paymentStatus: 'refunded' | 'partially_refunded',
) {
  if (isTerminalCheckoutStatus(current)) return current
  return paymentStatus === 'refunded' ? 'cancelled' : 'processing'
}
