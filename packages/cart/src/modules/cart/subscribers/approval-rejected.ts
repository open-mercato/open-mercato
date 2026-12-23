import { createCartApprovalDecidedHandler } from '../lib/approvalDecidedSubscriber'

export const metadata = {
  event: 'customer_groups.approval.rejected',
  persistent: true,
  id: 'cart:approval-rejected',
}

export default createCartApprovalDecidedHandler(metadata.id)
