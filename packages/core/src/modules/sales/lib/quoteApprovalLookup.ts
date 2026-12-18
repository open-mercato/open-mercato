import type { EntityManager } from '@mikro-orm/postgresql'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import type { Money } from '@open-mercato/shared/lib/money'
import type { QuoteApprovalLookup } from './quoteApprovalRequirement'

type ApprovalScope = { tenantId: string; organizationId: string }

type ApprovalReader = {
  getApproval(input: { scope: ApprovalScope; approvalId: string }): Promise<{
    id: string
    status: string
    customerId: string
    subjectType: string
    subjectId: string
    amountGross: Money
  } | null>
}

type ApprovalReaderFactory = (em: EntityManager) => ApprovalReader

/**
 * Reads a `customer_groups` purchase approval by DI name, without an import edge to that
 * package. With `transactionEm` the approval is read through the caller's transaction (the
 * factory); otherwise through the request-root service. `null` when `customer_groups` is not
 * registered, so a quote that requires approval fails closed.
 */
export function createQuoteApprovalLookup(
  container: SoftResolver,
  scope: ApprovalScope,
  transactionEm?: EntityManager,
): QuoteApprovalLookup | null {
  const reader = transactionEm
    ? tryResolve<ApprovalReaderFactory>(container, 'customerPurchaseApprovalServiceFactory')?.(transactionEm)
    : tryResolve<ApprovalReader>(container, 'customerPurchaseApprovalService')
  if (!reader) return null
  return async (approvalId) => {
    const view = await reader.getApproval({ scope, approvalId })
    if (!view) return null
    return {
      id: view.id,
      status: view.status,
      customerId: view.customerId,
      subjectType: view.subjectType,
      subjectId: view.subjectId,
      amountGross: view.amountGross,
    }
  }
}
