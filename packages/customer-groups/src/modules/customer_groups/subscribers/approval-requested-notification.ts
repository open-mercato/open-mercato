import { handleApprovalRequested } from '../lib/approvalRequestedSubscriberHandler'

export const metadata = {
  event: 'customer_groups.approval.requested',
  persistent: true,
  id: 'customer_groups:approval-requested-notification',
}

export default handleApprovalRequested
