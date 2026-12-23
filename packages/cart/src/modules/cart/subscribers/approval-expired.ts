import { createCartApprovalDecidedHandler } from '../lib/approvalDecidedSubscriber'

export const metadata = {
  event: 'customer_groups.approval.expired',
  persistent: true,
  id: 'cart:approval-expired',
}

export default createCartApprovalDecidedHandler(metadata.id)
