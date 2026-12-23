import { readTransactionMoney } from '../transaction-money'

const container = {
  resolve: jest.fn().mockReturnValue({ getDecimalPlaces: async () => 2 }),
}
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
  result: { status: 'partially_refunded', refundedAmountExact: '15.43' },
}

it('subtracts recorded refunds exactly', async () => {
  expect(await readTransactionMoney(container, transaction, [completedRefund], options)).toEqual({
    captured: { amount: '40.64', currencyCode: 'USD' },
    refundable: { amount: '25.21', currencyCode: 'USD' },
  })
})

it.each([
  ['before', '2026-12-19T05:00:00Z'],
  ['after', '2026-12-19T06:00:00Z'],
])('keeps the balance unknown when a provider refund arrives %s a local refund', async (_order, receivedAt) => {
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
  expect(await readTransactionMoney(container, afterProviderRefund, [completedRefund], options)).toMatchObject({
    captured: { amount: '40.64', currencyCode: 'USD' },
    refundable: null,
  })
})

it.each([
  ['before', '2026-12-19T05:00:00Z'],
  ['after', '2026-12-19T06:00:00Z'],
])('keeps the balance unknown when a provider poll took place %s a local partial refund', async (_order, polledAt) => {
  const polledTransaction = { ...transaction, lastPolledAt: new Date(polledAt) }
  expect(await readTransactionMoney(container, polledTransaction, [completedRefund], options)).toMatchObject({
    captured: { amount: '40.64', currencyCode: 'USD' },
    refundable: null,
  })
})

it('leaves the balance unknown while a refund is outstanding', async () => {
  const pending = { ...options, hasOutstandingRefund: true }
  expect(await readTransactionMoney(container, transaction, [completedRefund], pending)).toMatchObject({ refundable: null })
})

it('does not present an unknown partial capture or an outstanding capture as settled money', async () => {
  const partialWithoutAmount = { ...transaction, unifiedStatus: 'partially_captured', capturedAmount: '0' }
  expect(await readTransactionMoney(container, partialWithoutAmount, [], options)).toEqual({ captured: null, refundable: null })
  expect(await readTransactionMoney(container, transaction, [], { ...options, hasOutstandingCapture: true })).toEqual({ captured: null, refundable: null })
})
