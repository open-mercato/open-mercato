import { createApprovalDecidedHandler } from '../lib/approvalDecidedSubscriberHandler'

export const metadata = {
  event: 'customer_groups.approval.expired',
  persistent: true,
  id: 'customer_groups:approval-expired-notification',
}

export default createApprovalDecidedHandler('expired')
