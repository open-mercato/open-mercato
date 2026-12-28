import { createCartApprovalDecidedHandler } from '../lib/approvalDecidedSubscriber'

export const metadata = {
  event: 'customer_groups.approval.withdrawn',
  persistent: true,
  id: 'cart:approval-withdrawn',
}

export default createCartApprovalDecidedHandler(metadata.id)
