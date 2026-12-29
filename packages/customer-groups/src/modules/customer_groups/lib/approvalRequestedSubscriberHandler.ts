import type { CustomerPurchaseApprovalServiceFactory } from '../services/customerPurchaseApprovalService'
import { sendApprovalRequestedBuyerEmails } from './approvalEmails'
import { notifyMerchantDecidersOfApprovalRequested } from './approvalNotifications'
import { forkSubscriberEm, parseApprovalSubscriberEvent, type ApprovalSubscriberContext } from './approvalSubscriberEvent'

export async function handleApprovalRequested(payload: unknown, ctx: ApprovalSubscriberContext): Promise<void> {
  const facts = parseApprovalSubscriberEvent(payload, ctx)
  if (!facts) return
  const scope = { tenantId: facts.tenantId, organizationId: facts.organizationId }
  const em = forkSubscriberEm(ctx)

  // One re-read gates both channels: a request withdrawn, decided or expired before this
  // handler runs tells nobody.
  const approval = await ctx.resolve<CustomerPurchaseApprovalServiceFactory>('customerPurchaseApprovalServiceFactory')(em)
    .getApproval({ scope, approvalId: facts.approvalId })
  if (!approval || approval.status !== 'pending') return

  const channels: Array<Promise<void>> = []
  if (facts.approvalPolicy === 'merchant' || facts.approvalPolicy === 'both') {
    channels.push(notifyMerchantDecidersOfApprovalRequested(ctx, scope, {
      approvalId: facts.approvalId,
      customerId: facts.customerId,
      amountGross: facts.amountGross,
    }))
  }
  if (facts.approvalPolicy === 'buyer' || facts.approvalPolicy === 'both') {
    channels.push(sendApprovalRequestedBuyerEmails(em, ctx, facts))
  }
  const failures = (await Promise.allSettled(channels))
    .filter((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected')
    .map((outcome) => outcome.reason)
  // Each channel already reported its failure; rethrowing lets the bus redeliver.
  if (failures.length) {
    throw new AggregateError(failures, '[internal] customer_groups approval.requested fan-out failed')
  }
}
