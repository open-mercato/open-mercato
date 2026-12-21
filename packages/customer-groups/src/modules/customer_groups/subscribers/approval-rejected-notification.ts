import { createApprovalDecidedHandler } from '../lib/approvalDecidedSubscriberHandler'

export const metadata = {
  event: 'customer_groups.approval.rejected',
  persistent: true,
  id: 'customer_groups:approval-rejected-notification',
}

export default createApprovalDecidedHandler('rejected')
