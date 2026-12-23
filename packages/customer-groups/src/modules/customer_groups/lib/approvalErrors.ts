import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { isCustomerPurchaseApprovalServiceError } from '../services/customerPurchaseApprovalService'

type Translate = (key: string, fallback?: string) => string

export function approvalNotFoundError(translate: Translate): CrudHttpError {
  return new CrudHttpError(404, {
    error: translate('customer_groups.errors.approval_not_found', 'Purchase approval not found.'),
    code: 'approval_not_found',
  })
}

// The §9.2 approval error table in one place, shared by every staff and portal approval route.
// Returns `null` for anything else, so the route's own catch still answers its generic 500.
export function mapApprovalServiceError(err: unknown, translate: Translate): CrudHttpError | null {
  if (!isCustomerPurchaseApprovalServiceError(err)) return null
  switch (err.code) {
    case 'approval_not_found':
      return approvalNotFoundError(translate)
    case 'approval_not_pending':
      return new CrudHttpError(409, {
        error: translate('customer_groups.errors.approval_not_pending', 'This approval request is no longer pending.'),
        code: 'approval_not_pending',
        status: err.details?.status ?? null,
        buyerDecision: err.details?.buyerDecision ?? null,
        merchantDecision: err.details?.merchantDecision ?? null,
        buyer: err.details?.buyer ?? null,
        merchant: err.details?.merchant ?? null,
      })
    case 'approval_self_decision_forbidden':
      return new CrudHttpError(403, {
        error: translate(
          'customer_groups.errors.approval_self_decision_forbidden',
          'You cannot decide your own approval request.',
        ),
        code: 'approval_self_decision_forbidden',
      })
    case 'approval_withdraw_forbidden':
      return new CrudHttpError(403, {
        error: translate(
          'customer_groups.errors.approval_withdraw_forbidden',
          'Only the requester can withdraw this approval request.',
        ),
        code: 'approval_withdraw_forbidden',
      })
    default:
      return null
  }
}
