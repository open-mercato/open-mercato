import { describeApprovalGatePoolSuite } from './support/approvalGatePoolSuite'

describeApprovalGatePoolSuite('approval-gate base-currency fallback under the cart lock (PostgreSQL, pool of N, D-R5-37)', {
  contextName: 'cart-approval-gate-base-currency-pool',
  baseCurrencyFallback: true,
})
