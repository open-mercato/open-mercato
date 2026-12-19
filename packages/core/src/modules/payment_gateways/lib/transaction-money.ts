import { formatAmountUnits, parseAmountUnits } from './capture-ledger'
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

  const recorded = (units: bigint): Pick<GatewayTransaction, 'amount' | 'currencyCode'> => ({
    amount: formatAmountUnits(units).replace(/\.?0+$/, ''),
    currencyCode: transaction.currencyCode,
  })
  const captured = parseAmountUnits(transaction.capturedAmount)
  const captureIsUnknown = capturedStatuses.has(transaction.unifiedStatus) && captured === 0n
  const recordedCapture = captureIsUnknown ? null : recorded(captured)
  if (transaction.unifiedStatus === 'refunded' || transaction.unifiedStatus === 'cancelled') {
    return { captured: recordedCapture, refundable: recorded(0n) }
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
    const amount = result?.refundedAmount
    if (
      typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0
      || (result?.status !== 'refunded' && result?.status !== 'partially_refunded')
    ) return { captured: recordedCapture, refundable: null }
    refundable -= parseAmountUnits(amount)
  }
  return { captured: recordedCapture, refundable: recorded(refundable > 0n ? refundable : 0n) }
}
