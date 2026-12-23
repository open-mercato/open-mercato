import type { EntityManager } from '@mikro-orm/postgresql'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import type { SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { Cart } from '../data/entities'
import { isApprovalServiceError, tryResolveCustomerPurchaseApprovalService } from './approvalGate'
import type { CartApprovalService, CartApprovalSystemWithdrawReason } from './approvalGate'

export type CartApprovalWithdrawReason = CartApprovalSystemWithdrawReason

export type CartForApprovalWithdrawal = {
  tenantId: string
  organizationId: string
  approvalId?: string | null
}

export const CART_APPROVAL_WITHDRAW_FAILED = 'cart.approval_withdraw_failed'
export const CART_APPROVAL_FLAG_CLEAR_FAILED = 'cart.approval_flag_clear_failed'
export const CART_APPROVAL_SERVICE_RESOLVE_FAILED = 'cart.approval_service_resolve_failed'
export const CART_QUOTE_CONVERSION_POLICY_FAILED = 'cart.quote_conversion_approval_policy_failed'

/**
 * §9a.4: a `system` withdrawal of the cart's pending approval. Callers run it after their own
 * commit, best effort (I9). `true` when the approval is now settled: withdrawn by this call, or
 * no longer pending (`approval_not_pending`, `approval_not_found`). Any other failure is reported
 * and answers `false`; it never throws.
 */
export async function withdrawPendingCartApproval(
  approvalService: Pick<CartApprovalService, 'withdrawApproval'> | null | undefined,
  cart: CartForApprovalWithdrawal,
  reason: CartApprovalWithdrawReason,
): Promise<boolean> {
  if (!approvalService || !cart.approvalId) return false
  try {
    await approvalService.withdrawApproval({
      scope: { tenantId: cart.tenantId, organizationId: cart.organizationId },
      approvalId: cart.approvalId,
      actor: { actorType: 'system', reason },
    })
    return true
  } catch (error) {
    if (isApprovalServiceError(error, 'approval_not_pending') || isApprovalServiceError(error, 'approval_not_found')) {
      return true
    }
    reportTelemetryError(error, { module: 'cart', code: CART_APPROVAL_WITHDRAW_FAILED })
    return false
  }
}

/**
 * §9a.5: clears `awaiting_approval_since` only while `approval_id` still names this approval, so
 * a newer request is never cleared. Answers the number of rows changed.
 */
export async function clearAwaitingApproval(
  em: EntityManager,
  cart: { id: string; tenantId: string; organizationId: string },
  approvalId: string,
  now: Date = new Date(),
): Promise<number> {
  return em.nativeUpdate(
    Cart,
    {
      id: cart.id,
      tenantId: cart.tenantId,
      organizationId: cart.organizationId,
      approvalId,
      awaitingApprovalSince: { $ne: null },
    },
    { awaitingApprovalSince: null, updatedAt: now },
  )
}

/** The request-root approval service for a best-effort caller: a failing resolution is reported, never thrown. */
export function resolveCartApprovalServiceBestEffort(container: SoftResolver): CartApprovalService | null {
  try {
    return tryResolveCustomerPurchaseApprovalService(container)
  } catch (error) {
    reportTelemetryError(error, { module: 'cart', code: CART_APPROVAL_SERVICE_RESOLVE_FAILED })
    return null
  }
}

/**
 * §9a.4, I9: after the caller's own commit, withdraws the cart's pending approval and, once it is
 * settled, clears `awaiting_approval_since`. Best effort: failures are reported, never thrown.
 * `true` when the approval is settled.
 */
export async function settleCartApproval(
  approvalService: Pick<CartApprovalService, 'withdrawApproval'> | null | undefined,
  em: EntityManager,
  cart: { id: string; tenantId: string; organizationId: string; approvalId?: string | null },
  reason: CartApprovalWithdrawReason,
): Promise<boolean> {
  const approvalId = cart.approvalId
  if (!approvalId) return false
  if (!(await withdrawPendingCartApproval(approvalService, cart, reason))) return false
  try {
    await clearAwaitingApproval(em, cart, approvalId)
  } catch (error) {
    reportTelemetryError(error, { module: 'cart', code: CART_APPROVAL_FLAG_CLEAR_FAILED })
  }
  return true
}

/** `settleCartApproval` for a command: the service is resolved, best effort, only for a cart with an approval. */
export async function withdrawAndClearCartApproval(
  container: SoftResolver,
  em: EntityManager,
  cart: { id: string; tenantId: string; organizationId: string; approvalId?: string | null },
  reason: CartApprovalWithdrawReason,
): Promise<boolean> {
  if (!cart.approvalId) return false
  return settleCartApproval(resolveCartApprovalServiceBestEffort(container), em, cart, reason)
}

export type CartQuoteConversionApprovalDecision = 'withdraw' | 'keep'

export type CartQuoteConversionApprovalPolicyInput = {
  tenantId: string
  organizationId: string
  cartId: string
  approvalId: string
  salesQuoteId: string
}

/**
 * RL-37: what a quote-outcome `markConverted` does with the cart's pending approval. Registered
 * in DI as `cartQuoteConversionApprovalPolicy`; an app returns `'keep'` to let the quote's buyer
 * link accept against the cart approval.
 */
export type CartQuoteConversionApprovalPolicy = (
  input: CartQuoteConversionApprovalPolicyInput,
) => CartQuoteConversionApprovalDecision | Promise<CartQuoteConversionApprovalDecision>

export const CART_QUOTE_CONVERSION_APPROVAL_POLICY_KEY = 'cartQuoteConversionApprovalPolicy'

export const defaultCartQuoteConversionApprovalPolicy: CartQuoteConversionApprovalPolicy = () => 'withdraw'

/** An unregistered policy, one that throws, or one that answers anything but `'keep'` withdraws. */
export async function resolveQuoteConversionApprovalDecision(
  container: SoftResolver,
  input: CartQuoteConversionApprovalPolicyInput,
): Promise<CartQuoteConversionApprovalDecision> {
  try {
    const policy = tryResolve<CartQuoteConversionApprovalPolicy>(container, CART_QUOTE_CONVERSION_APPROVAL_POLICY_KEY)
    if (typeof policy !== 'function') return 'withdraw'
    return (await policy(input)) === 'keep' ? 'keep' : 'withdraw'
  } catch (error) {
    reportTelemetryError(error, { module: 'cart', code: CART_QUOTE_CONVERSION_POLICY_FAILED })
    return 'withdraw'
  }
}
