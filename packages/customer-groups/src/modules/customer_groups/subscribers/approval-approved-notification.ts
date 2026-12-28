import { createApprovalDecidedHandler } from '../lib/approvalDecidedSubscriberHandler'

export const metadata = {
  event: 'customer_groups.approval.approved',
  persistent: true,
  id: 'customer_groups:approval-approved-notification',
}

export default createApprovalDecidedHandler('approved')
