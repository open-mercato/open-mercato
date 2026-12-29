import { createCartApprovalDecidedHandler } from '../lib/approvalDecidedSubscriber'

export const metadata = {
  event: 'customer_groups.approval.approved',
  persistent: true,
  id: 'cart:approval-approved',
}

export default createCartApprovalDecidedHandler(metadata.id)
