import { describeApprovalGatePoolSuite } from './support/approvalGatePoolSuite'

describeApprovalGatePoolSuite('approval-gate terms read under the cart lock (PostgreSQL, pool of N)', {
  contextName: 'cart-approval-gate-pool',
  baseCurrencyFallback: false,
})
