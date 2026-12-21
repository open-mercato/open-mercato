import { readTransactionMoney } from '../transaction-money'

const options = { hasOutstandingCapture: false, hasOutstandingRefund: false, operationHistoryIsComplete: true }
const transaction = {
  tenantId: 'tenant',
  organizationId: 'organization',
  currencyCode: 'USD',
  unifiedStatus: 'partially_refunded',
  capturedAmount: '40.64',
}
const completedRefund = {
  operationType: 'refund',
  updatedAt: new Date('2026-12-19T05:30:00Z'),
  result: { status: 'partially_refunded', refundedAmount: 15.43 },
}

it('subtracts recorded refunds exactly', () => {
  expect(readTransactionMoney(transaction, [completedRefund], options)).toEqual({
    captured: { amount: '40.64', currencyCode: 'USD' },
    refundable: { amount: '25.21', currencyCode: 'USD' },
  })
})

it.each([
  ['before', '2026-12-19T05:00:00Z'],
  ['after', '2026-12-19T06:00:00Z'],
])('keeps the balance unknown when a provider refund arrives %s a local refund', (_order, receivedAt) => {
  const afterProviderRefund = {
    ...transaction,
    webhookLog: [{
      eventType: 'charge.refunded',
      receivedAt,
      idempotencyKey: 'refund-event',
      unifiedStatus: 'partially_refunded',
      processed: true,
    }],
  }
  expect(readTransactionMoney(afterProviderRefund, [completedRefund], options)).toMatchObject({
    captured: { amount: '40.64', currencyCode: 'USD' },
    refundable: null,
  })
})

it.each([
  ['before', '2026-12-19T05:00:00Z'],
  ['after', '2026-12-19T06:00:00Z'],
])('keeps the balance unknown when a provider poll took place %s a local partial refund', (_order, polledAt) => {
  const polledTransaction = { ...transaction, lastPolledAt: new Date(polledAt) }
  expect(readTransactionMoney(polledTransaction, [completedRefund], options)).toMatchObject({
    captured: { amount: '40.64', currencyCode: 'USD' },
    refundable: null,
  })
})

it('leaves the balance unknown while a refund is outstanding', () => {
  const pending = { ...options, hasOutstandingRefund: true }
  expect(readTransactionMoney(transaction, [completedRefund], pending)).toMatchObject({ refundable: null })
})

it('does not present an unknown partial capture or an outstanding capture as settled money', () => {
  const partialWithoutAmount = { ...transaction, unifiedStatus: 'partially_captured', capturedAmount: '0' }
  expect(readTransactionMoney(partialWithoutAmount, [], options)).toEqual({ captured: null, refundable: null })
  expect(readTransactionMoney(transaction, [], { ...options, hasOutstandingCapture: true })).toEqual({ captured: null, refundable: null })
})
