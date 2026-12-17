import { createModuleEvents } from '@open-mercato/shared/modules/events'

const events = [
  { id: 'customer_groups.group.created', label: 'Customer Group Created', entity: 'group', category: 'crud' },
  { id: 'customer_groups.group.updated', label: 'Customer Group Updated', entity: 'group', category: 'crud' },
  { id: 'customer_groups.group.deleted', label: 'Customer Group Deleted', entity: 'group', category: 'crud' },
  { id: 'customer_groups.membership.added', label: 'Customer Added to Group', entity: 'membership', category: 'crud' },
  { id: 'customer_groups.membership.removed', label: 'Customer Removed from Group', entity: 'membership', category: 'crud' },
  { id: 'customer_groups.membership.expired', label: 'Group Membership Expired', entity: 'membership', category: 'lifecycle' },
  { id: 'customer_groups.terms.updated', label: 'Customer Group Terms Updated', entity: 'terms', category: 'crud' },
  { id: 'customer_groups.credit.reserved', label: 'Credit Reserved', entity: 'credit_account', category: 'lifecycle' },
  { id: 'customer_groups.credit.released', label: 'Credit Released', entity: 'credit_account', category: 'lifecycle' },
  { id: 'customer_groups.credit.settled', label: 'Credit Settled', entity: 'credit_account', category: 'lifecycle' },
  { id: 'customer_groups.credit.adjusted', label: 'Credit Adjusted', entity: 'credit_account', category: 'lifecycle' },
  { id: 'customer_groups.credit.limit_exceeded', label: 'Credit Limit Exceeded', entity: 'credit_account', category: 'lifecycle' },
  { id: 'customer_groups.approval.requested', label: 'Purchase Approval Requested', entity: 'approval', category: 'lifecycle', portalBroadcast: true },
  { id: 'customer_groups.approval.approved', label: 'Purchase Approval Approved', entity: 'approval', category: 'lifecycle', portalBroadcast: true },
  { id: 'customer_groups.approval.rejected', label: 'Purchase Approval Rejected', entity: 'approval', category: 'lifecycle', portalBroadcast: true },
  { id: 'customer_groups.approval.expired', label: 'Purchase Approval Expired', entity: 'approval', category: 'lifecycle', portalBroadcast: true },
  { id: 'customer_groups.approval.withdrawn', label: 'Purchase Approval Withdrawn', entity: 'approval', category: 'lifecycle', portalBroadcast: true },
] as const

export const eventsConfig = createModuleEvents({
  moduleId: 'customer_groups',
  events,
})

export const emitCustomerGroupsEvent = eventsConfig.emit

export type CustomerGroupsEventId = typeof events[number]['id']

export default eventsConfig
