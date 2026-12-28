import { sendApprovalDecidedRequesterEmail, type ApprovalDecidedEmailStatus } from './approvalEmails'
import { forkSubscriberEm, parseApprovalSubscriberEvent, type ApprovalSubscriberContext } from './approvalSubscriberEvent'

export function createApprovalDecidedHandler(status: ApprovalDecidedEmailStatus) {
  return async function handleApprovalDecided(payload: unknown, ctx: ApprovalSubscriberContext): Promise<void> {
    const facts = parseApprovalSubscriberEvent(payload, ctx)
    if (!facts) return
    // The e-mail helper reports its own failures; rethrowing lets the bus redeliver, and the
    // ledger keeps the redelivery from sending twice.
    await sendApprovalDecidedRequesterEmail(forkSubscriberEm(ctx), ctx, facts, status)
  }
}
