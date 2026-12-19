import { decimalToString, resolveExactDecimal, toDecimal, type DecimalValue } from '@open-mercato/shared/lib/decimal'
import type { GatewayPaymentOperation, GatewayTransaction } from '../data/entities'
import { readWebhookLog } from './transaction-fields'

const capturedStatuses = new Set(['captured', 'partially_captured', 'partially_refunded', 'refunded'])

export function readTransactionMoney(
  transaction: Pick<GatewayTransaction, 'capturedAmount' | 'currencyCode' | 'unifiedStatus' | 'organizationId' | 'tenantId' | 'lastPolledAt' | 'webhookLog'>,
  completedOperations: Pick<GatewayPaymentOperation, 'operationType' | 'result'>[],
  options: { hasOutstandingCapture: boolean; hasOutstandingRefund: boolean; operationHistoryIsComplete: boolean },
) {
  const unavailable = { captured: null, refundable: null }
  if (options.hasOutstandingCapture) return unavailable

  const recorded = (amount: DecimalValue): Pick<GatewayTransaction, 'amount' | 'currencyCode'> => ({
    amount: decimalToString(amount),
    currencyCode: transaction.currencyCode,
  })
  const captured = toDecimal(transaction.capturedAmount)
  const captureIsUnknown = capturedStatuses.has(transaction.unifiedStatus) && captured.eq(0)
  const recordedCapture = captureIsUnknown ? null : recorded(captured)
  if (transaction.unifiedStatus === 'refunded' || transaction.unifiedStatus === 'cancelled') {
    return { captured: recordedCapture, refundable: recorded(toDecimal(0)) }
  }

  const refunds = completedOperations.filter((operation) => operation.operationType === 'refund')
  const providerRefundNotReconciled = readWebhookLog(transaction.webhookLog).some(
    (entry) => entry.unifiedStatus === 'refunded' || entry.unifiedStatus === 'partially_refunded',
  )
  const missingRefundHistory = transaction.unifiedStatus === 'partially_refunded'
    && (refunds.length === 0 || transaction.lastPolledAt != null)
  if (
    captureIsUnknown || options.hasOutstandingRefund || !options.operationHistoryIsComplete
    || missingRefundHistory || providerRefundNotReconciled || transaction.unifiedStatus === 'unknown'
  ) {
    return { captured: recordedCapture, refundable: null }
  }

  let refundable = captured
  for (const { result } of refunds) {
    const amount = resolveExactDecimal(result?.refundedAmountExact, result?.refundedAmount)
    if (
      amount === null || toDecimal(amount).lt(0)
      || (result?.status !== 'refunded' && result?.status !== 'partially_refunded')
    ) return { captured: recordedCapture, refundable: null }
    refundable = refundable.minus(amount)
  }
  return { captured: recordedCapture, refundable: recorded(refundable.gt(0) ? refundable : toDecimal(0)) }
}
