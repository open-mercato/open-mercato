import { createModuleEvents } from '@open-mercato/shared/modules/events'

const CHECKOUT_LINK_CLIENT_PAYLOAD_FIELDS = ['id', 'organizationId', 'tenantId'] as const
const CHECKOUT_TRANSACTION_CLIENT_PAYLOAD_FIELDS = ['transactionId', 'linkId', 'organizationId', 'tenantId'] as const

const events = [
  { id: 'checkout.template.created', label: 'Template Created', entity: 'template', category: 'crud' },
  { id: 'checkout.template.updated', label: 'Template Updated', entity: 'template', category: 'crud' },
  { id: 'checkout.template.deleted', label: 'Template Deleted', entity: 'template', category: 'crud' },
  { id: 'checkout.link.created', label: 'Link Created', entity: 'link', category: 'crud' },
  { id: 'checkout.link.updated', label: 'Link Updated', entity: 'link', category: 'crud' },
  { id: 'checkout.link.deleted', label: 'Link Deleted', entity: 'link', category: 'crud' },
  {
    id: 'checkout.link.published',
    label: 'Link Published',
    entity: 'link',
    category: 'lifecycle',
    clientBroadcast: true,
    clientPayloadFields: CHECKOUT_LINK_CLIENT_PAYLOAD_FIELDS,
  },
  {
    id: 'checkout.link.locked',
    label: 'Link Locked',
    entity: 'link',
    category: 'lifecycle',
    clientBroadcast: true,
    clientPayloadFields: CHECKOUT_LINK_CLIENT_PAYLOAD_FIELDS,
  },
  { id: 'checkout.transaction.created', label: 'Transaction Created', entity: 'transaction', category: 'crud' },
  { id: 'checkout.transaction.customerDataCaptured', label: 'Customer Data Captured', entity: 'transaction', category: 'lifecycle' },
  { id: 'checkout.transaction.sessionStarted', label: 'Payment Session Started', entity: 'transaction', category: 'lifecycle' },
  {
    id: 'checkout.transaction.completed',
    label: 'Transaction Completed',
    entity: 'transaction',
    category: 'lifecycle',
    clientBroadcast: true,
    clientPayloadFields: CHECKOUT_TRANSACTION_CLIENT_PAYLOAD_FIELDS,
  },
  {
    id: 'checkout.transaction.failed',
    label: 'Transaction Failed',
    entity: 'transaction',
    category: 'lifecycle',
    clientBroadcast: true,
    clientPayloadFields: CHECKOUT_TRANSACTION_CLIENT_PAYLOAD_FIELDS,
  },
  { id: 'checkout.transaction.cancelled', label: 'Transaction Cancelled', entity: 'transaction', category: 'lifecycle' },
  { id: 'checkout.transaction.expired', label: 'Transaction Expired', entity: 'transaction', category: 'lifecycle' },
  {
    id: 'checkout.link.usageLimitReached',
    label: 'Usage Limit Reached',
    entity: 'link',
    category: 'lifecycle',
    clientBroadcast: true,
    clientPayloadFields: CHECKOUT_LINK_CLIENT_PAYLOAD_FIELDS,
  },
  { id: 'checkout.session.created', label: 'Checkout Session Created', entity: 'session', category: 'lifecycle' },
  { id: 'checkout.session.stepChanged', label: 'Checkout Session Step Changed', entity: 'session', category: 'lifecycle' },
  { id: 'checkout.session.submitted', label: 'Checkout Session Submitted', entity: 'session', category: 'lifecycle' },
  { id: 'checkout.session.completed', label: 'Checkout Session Completed', entity: 'session', category: 'lifecycle' },
  { id: 'checkout.session.failed', label: 'Checkout Session Failed', entity: 'session', category: 'lifecycle' },
  { id: 'checkout.session.cancelled', label: 'Checkout Session Cancelled', entity: 'session', category: 'lifecycle' },
  { id: 'checkout.session.expired', label: 'Checkout Session Expired', entity: 'session', category: 'lifecycle' },
  { id: 'checkout.session.approvalRequested', label: 'Checkout Session Approval Requested', entity: 'session', category: 'lifecycle' },
  { id: 'checkout.session.approval_approved', label: 'Checkout Session Approval Approved', entity: 'session', category: 'lifecycle' },
  { id: 'checkout.session.approval_rejected', label: 'Checkout Session Approval Rejected', entity: 'session', category: 'lifecycle' },
  { id: 'checkout.payment.initiated', label: 'Checkout Payment Initiated', entity: 'payment', category: 'lifecycle' },
  { id: 'checkout.payment.succeeded', label: 'Checkout Payment Succeeded', entity: 'payment', category: 'lifecycle' },
  { id: 'checkout.payment.failed', label: 'Checkout Payment Failed', entity: 'payment', category: 'lifecycle' },
  { id: 'checkout.compensation.executed', label: 'Checkout Compensation Executed', entity: 'compensation', category: 'lifecycle' },
  { id: 'checkout.compensation.failed', label: 'Checkout Compensation Failed', entity: 'compensation', category: 'lifecycle' },
  { id: 'checkout.cartTemplate.created', label: 'Cart Template Line Created', entity: 'cartTemplate', category: 'crud' },
  { id: 'checkout.cartTemplate.updated', label: 'Cart Template Line Updated', entity: 'cartTemplate', category: 'crud' },
  { id: 'checkout.cartTemplate.deleted', label: 'Cart Template Line Deleted', entity: 'cartTemplate', category: 'crud' },
  { id: 'checkout.cartTemplate.reordered', label: 'Cart Template Lines Reordered', entity: 'cartTemplate', category: 'crud' },
] as const

export const eventsConfig = createModuleEvents({ moduleId: 'checkout', events })
export const emitCheckoutEvent = eventsConfig.emit
export default eventsConfig
