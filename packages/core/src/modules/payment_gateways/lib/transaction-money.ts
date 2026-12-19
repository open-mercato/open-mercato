import {
  createMoney,
  CurrencyNotResolvedError,
  isZeroMoney,
  maxMoney,
  resolveCurrency,
  serializeMoney,
  subtractMoney,
  zeroMoney,
} from '@open-mercato/shared/lib/money'
import { resolveExactDecimal, toDecimal } from '@open-mercato/shared/lib/decimal'
import type { GatewayPaymentOperation, GatewayTransaction } from '../data/entities'
import { readWebhookLog } from './transaction-fields'

const capturedStatuses = new Set(['captured', 'partially_captured', 'partially_refunded', 'refunded'])

export async function readTransactionMoney(
  container: Parameters<typeof resolveCurrency>[0],
  transaction: Pick<GatewayTransaction, 'capturedAmount' | 'currencyCode' | 'unifiedStatus' | 'organizationId' | 'tenantId' | 'lastPolledAt' | 'webhookLog'>,
  completedOperations: Pick<GatewayPaymentOperation, 'operationType' | 'result' | 'updatedAt'>[],
  options: { hasOutstandingCapture: boolean; hasOutstandingRefund: boolean; operationHistoryIsComplete: boolean },
) {
  const unavailable = { captured: null, refundable: null }
  if (options.hasOutstandingCapture) return unavailable

  const currency = await resolveCurrency(container, {
    code: transaction.currencyCode,
    organizationId: transaction.organizationId,
    tenantId: transaction.tenantId,
  }).catch((error: unknown) => {
    if (error instanceof CurrencyNotResolvedError) return null
    throw error
  })
  if (!currency) return unavailable

  const zero = zeroMoney(currency)
  const captured = createMoney(transaction.capturedAmount, currency)
  const captureIsUnknown = capturedStatuses.has(transaction.unifiedStatus) && isZeroMoney(captured)
  const recordedCapture = captureIsUnknown ? null : serializeMoney(captured)
  if (transaction.unifiedStatus === 'refunded' || transaction.unifiedStatus === 'cancelled') {
    return { captured: recordedCapture, refundable: serializeMoney(zero) }
  }

  const refunds = completedOperations.filter((operation) => operation.operationType === 'refund')
  const latestRefundAt = refunds[0]?.updatedAt
  const providerRefundNotReconciled = readWebhookLog(transaction.webhookLog).some((entry) => {
    if (entry.unifiedStatus !== 'refunded' && entry.unifiedStatus !== 'partially_refunded') return false
    const receivedAt = Date.parse(entry.receivedAt)
    return !latestRefundAt || !Number.isFinite(receivedAt) || receivedAt >= latestRefundAt.getTime()
  })
  const missingRefundHistory = transaction.unifiedStatus === 'partially_refunded'
    && (!latestRefundAt || (transaction.lastPolledAt != null && transaction.lastPolledAt >= latestRefundAt))
  if (
    captureIsUnknown || options.hasOutstandingRefund || !options.operationHistoryIsComplete
    || missingRefundHistory || providerRefundNotReconciled || transaction.unifiedStatus === 'unknown'
  ) {
    return { captured: recordedCapture, refundable: null }
  }

  let refundable = captured
  for (const { result } of refunds) {
    const refunded = resolveExactDecimal(result?.refundedAmountExact, result?.refundedAmount)
    if (refunded === null || toDecimal(refunded).lt(0) || (result?.status !== 'refunded' && result?.status !== 'partially_refunded')) {
      return { captured: recordedCapture, refundable: null }
    }
    refundable = subtractMoney(refundable, createMoney(refunded, currency))
  }
  return { captured: recordedCapture, refundable: serializeMoney(maxMoney(refundable, zero)) }
}
