import { asValue } from 'awilix'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { compareDecimals, decimalToString, isDecimalInput } from '@open-mercato/shared/lib/decimal'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import type { SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { serializeMoney } from '@open-mercato/shared/lib/money/serialization'
import type { Money } from '@open-mercato/shared/lib/money/types'
import type { Cart } from '../data/entities'

/**
 * The part of `customer_groups`' `customerGroupsService` the gate reads (§9a.1). `cart`
 * declares `customer_groups` only as an optional peer and imports nothing from it (#9189).
 */
export type CartTermsReader = {
  resolveTerms(input: {
    customerId: string | null
    customerIds: string[]
    tenantId: string
    organizationId: string
  }): Promise<{ approvalRequiredAbove: number | null; termsCurrencyCode?: string | null }>
}

export type CartGateApprovalView = {
  id: string
  status: string
  amountGross: Money
  subjectType: string
  subjectId: string
}

/** The part of `customer_groups`' purchase-approval service the gate reads (§9a.3). */
export type CartApprovalReader = {
  getApproval(input: {
    scope: { tenantId: string; organizationId: string }
    approvalId: string
  }): Promise<CartGateApprovalView | null>
}

type CartApprovalReaderFactory = (em: EntityManager) => CartApprovalReader

export type CartApprovalScope = { tenantId: string; organizationId: string }

export type CartApprovalRequester = { actorType: 'customer_user'; actorId: string; customerEntityId: string }

export type CartApprovalSystemWithdrawReason =
  | 'cart_merged'
  | 'cart_expired'
  | 'cart_purged'
  | 'cart_converted_as_quote'

export type CartApprovalWithdrawActor =
  | { actorType: 'system'; reason: CartApprovalSystemWithdrawReason }
  | CartApprovalRequester

export type CartApprovalRequestEligibility = { eligible: true } | { eligible: false; reason: 'company_required' }

/**
 * The part of `customer_groups`' request-root purchase-approval service the cart calls with no
 * cart lock held (§9a.4, D-CA7-1): it emits its own events. Never call it under the cart lock
 * (#8414); use `tryResolveTransactionBoundApprovalService` there.
 */
export type CartApprovalService = CartApprovalReader & {
  requestApproval(input: {
    scope: CartApprovalScope
    buyer: { customerIds: string[] }
    requestedBy: CartApprovalRequester
    subjectType: 'cart'
    subjectId: string
    amountGross: Money
  }): Promise<{ approval: CartGateApprovalView & { customerId: string }; created: boolean }>
  withdrawApproval(input: {
    scope: CartApprovalScope
    approvalId: string
    actor: CartApprovalWithdrawActor
  }): Promise<unknown>
  checkRequestEligibility?(input: {
    scope: CartApprovalScope
    buyer: { customerIds: string[] }
    requestedBy: { actorType: 'customer_user'; actorId: string }
  }): Promise<CartApprovalRequestEligibility>
}

/**
 * The tenant's approval expiry setting, read by name through `moduleConfigService` (§9a.5).
 * Invariant: these must equal `customer_groups`' `APPROVAL_EXPIRY_CONFIG_*` constants.
 */
export const APPROVAL_EXPIRY_CONFIG_MODULE_ID = 'customer_groups'
export const APPROVAL_EXPIRY_CONFIG_NAME = 'approval_expiry_days'
export const DEFAULT_APPROVAL_EXPIRY_DAYS = 14

export function normalizeApprovalExpiryDays(value: unknown): number {
  const days = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  return typeof days === 'number' && Number.isFinite(days) && days > 0 ? days : DEFAULT_APPROVAL_EXPIRY_DAYS
}

type ApprovalExpiryConfigReader = {
  getValue<T = unknown>(
    moduleId: string,
    name: string,
    options?: { defaultValue?: T | null; scope?: { tenantId?: string | null } },
  ): Promise<T | null>
}

/** The tenant's approval expiry in days, read by name; no `moduleConfigService` → the default. */
export async function readApprovalExpiryDays(container: SoftResolver, tenantId: string): Promise<number> {
  const configs = tryResolve<ApprovalExpiryConfigReader>(container, 'moduleConfigService')
  if (!configs || typeof configs.getValue !== 'function') return DEFAULT_APPROVAL_EXPIRY_DAYS
  const raw = await configs.getValue<unknown>(APPROVAL_EXPIRY_CONFIG_MODULE_ID, APPROVAL_EXPIRY_CONFIG_NAME, {
    defaultValue: DEFAULT_APPROVAL_EXPIRY_DAYS,
    scope: { tenantId },
  })
  return normalizeApprovalExpiryDays(raw)
}

const APPROVAL_SERVICE_ERROR_NAME = 'CustomerPurchaseApprovalServiceError'

/** Recognises a `customer_groups` approval-service error by its shape, never by `instanceof`. */
export function isApprovalServiceError(error: unknown, code: string): boolean {
  if (!error || typeof error !== 'object') return false
  const candidate = error as { name?: unknown; code?: unknown }
  return candidate.name === APPROVAL_SERVICE_ERROR_NAME && candidate.code === code
}

export type CartForApprovalGate = Pick<
  Cart,
  'tenantId' | 'organizationId' | 'customerId' | 'customerIds' | 'currencyCode'
>

type ScopableContainer = SoftResolver & Pick<AwilixContainer, 'createScope'>

function canCreateScope(container: SoftResolver): container is ScopableContainer {
  return typeof (container as Partial<ScopableContainer>).createScope === 'function'
}

/**
 * K1, I3: the goods gross as an exact decimal string, from `grandTotalGrossAmountExact`, else
 * the legacy float total as its decimal string, else `'0'`.
 */
export function computeGoodsGrossExact(totals: Record<string, unknown> | null | undefined): string {
  if (!totals || typeof totals !== 'object') return '0'
  for (const raw of [totals.grandTotalGrossAmountExact, totals.grandTotalGrossAmount]) {
    if (isDecimalInput(raw)) return decimalToString(raw)
  }
  return '0'
}

/**
 * §9a.2: `threshold set AND (currency mismatch OR goods gross > threshold)`. A missing
 * `termsCurrencyCode` (no group sets one and the organization has no base currency) is a
 * mismatch, so a set threshold then always requires approval (D-R5-4, D-R5-37).
 */
export function computeRequiresApproval(input: {
  approvalRequiredAbove: number | null
  termsCurrencyCode: string | null | undefined
  cartCurrencyCode: string
  goodsGrossExact: string
}): boolean {
  if (input.approvalRequiredAbove == null) return false
  if ((input.termsCurrencyCode ?? null) !== input.cartCurrencyCode) return true
  return compareDecimals(input.goodsGrossExact, input.approvalRequiredAbove) > 0
}

/**
 * In the cart currency and covering the goods gross, whatever the status. The currency code is
 * compared first, so comparing the amounts cannot throw on a precision change.
 */
export function approvalCovers(
  approval: Pick<CartGateApprovalView, 'amountGross'>,
  cartCurrencyCode: string,
  goodsGrossExact: string,
): boolean {
  if (approval.amountGross.currency.code !== cartCurrencyCode) return false
  return compareDecimals(serializeMoney(approval.amountGross).amount, goodsGrossExact) >= 0
}

/** §9a.3 step 3: approved, in the cart currency, and covering the goods gross. */
export function approvalQualifies(input: {
  approval: Pick<CartGateApprovalView, 'status' | 'amountGross'> | null
  cartCurrencyCode: string
  goodsGrossExact: string
}): boolean {
  const { approval, cartCurrencyCode, goodsGrossExact } = input
  if (!approval || approval.status !== 'approved') return false
  return approvalCovers(approval, cartCurrencyCode, goodsGrossExact)
}

export type CartTermsReaderHandle = {
  reader: CartTermsReader | null
  dispose: () => Promise<void>
}

/**
 * Under the cart lock the terms must be read on the caller's connection (#8414): a child scope
 * rebinds `em`, so the scoped `customerGroupsService` and the base-currency read it injects are
 * built from that `em`. Without `em`, or on a container that cannot create a scope, the reader
 * comes from the container itself. Call `dispose` when done.
 */
export function resolveCartTermsReader(container: SoftResolver, em?: EntityManager): CartTermsReaderHandle {
  if (!em || !canCreateScope(container)) {
    return { reader: tryResolve<CartTermsReader>(container, 'customerGroupsService') ?? null, dispose: async () => {} }
  }
  const scope = container.createScope()
  const dispose = async () => {
    await scope.dispose()
  }
  try {
    scope.register({ em: asValue(em) })
    return { reader: tryResolve<CartTermsReader>(scope, 'customerGroupsService') ?? null, dispose }
  } catch (error) {
    void dispose()
    throw error
  }
}

/**
 * §9a.1/§9a.2: `requires_approval` for the cart's own buyer identity from fresh terms. No
 * `customerGroupsService` registered → `false`; a registered one that fails propagates.
 */
export async function resolveCartRequiresApproval(
  container: SoftResolver,
  cart: CartForApprovalGate,
  goodsGrossExact: string,
  options: { em?: EntityManager } = {},
): Promise<boolean> {
  const { reader, dispose } = resolveCartTermsReader(container, options.em)
  try {
    if (!reader) return false
    const terms = await reader.resolveTerms({
      customerId: cart.customerId ?? null,
      customerIds: cart.customerIds ?? [],
      tenantId: cart.tenantId,
      organizationId: cart.organizationId,
    })
    return computeRequiresApproval({
      approvalRequiredAbove: terms.approvalRequiredAbove,
      termsCurrencyCode: terms.termsCurrencyCode,
      cartCurrencyCode: cart.currencyCode,
      goodsGrossExact,
    })
  } finally {
    await dispose()
  }
}

/**
 * §9a.4: only this cart's own approval counts. An approval of another subject, read through a
 * stale or foreign `approvalId`, is treated as no approval.
 */
export function approvalForCart(
  approval: CartGateApprovalView | null,
  cartId: string,
): CartGateApprovalView | null {
  if (!approval) return null
  return approval.subjectType === 'cart' && approval.subjectId === cartId ? approval : null
}

/**
 * The approval reader bound to the lock's `em` (§9a.3). There is no fallback to the
 * request-root service: it would take a second pooled connection under the lock (#8414).
 */
export function tryResolveTransactionBoundApprovalService(
  container: SoftResolver,
  em: EntityManager,
): CartApprovalReader | null {
  const factory = tryResolve<CartApprovalReaderFactory>(container, 'customerPurchaseApprovalServiceFactory')
  return factory ? factory(em) : null
}

/** The request-root approval service (§9a.4, §9a.5), for callers that hold no cart lock. */
export function tryResolveCustomerPurchaseApprovalService(container: SoftResolver): CartApprovalService | null {
  return tryResolve<CartApprovalService>(container, 'customerPurchaseApprovalService') ?? null
}
