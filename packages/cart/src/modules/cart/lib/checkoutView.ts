import type { EntityManager } from '@mikro-orm/postgresql'
import { resolveExactDecimal } from '@open-mercato/shared/lib/decimal'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { Cart } from '../data/entities'
import type { CartChannel, CartStatus } from '../data/entities'
import { hashCartToken } from './token'

export type CartServiceCheckoutViewInput = {
  cartId: string
  tenantId: string
  organizationId: string
}

/** §3.1a (rev 10.2 — D-R5-CA14) and checkout §3.3: the live cart as checkout reads it. */
export type CartServiceCheckoutView = {
  status: CartStatus
  checkoutSessionId: string | null
  checkoutAttempt: number | null
  lockExpiresAt: Date | null
  channel: CartChannel
  storeId: string | null
  salesChannelId: string | null
  currencyCode: string
  locale: string
  customerId: string | null
  customerUserId: string | null
  companyId: string | null
  approvalId: string | null
  updatedAt: Date
  totals: Record<string, string>
}

export type CartServiceCheckoutCartRef = {
  cartId: string
  tenantId: string
  organizationId: string
}

const EXACT_SUFFIX = 'Exact'
const MAX_CHECKOUT_TOKEN_LENGTH = 512

/** Every amount key of `Cart.totals` as its exact decimal string; null values are left out. */
export function toCheckoutViewTotals(totals: Record<string, unknown> | null | undefined): Record<string, string> {
  const source = totals ?? {}
  const view: Record<string, string> = {}
  for (const [key, value] of Object.entries(source)) {
    if (key.endsWith(EXACT_SUFFIX)) continue
    const exact = resolveExactDecimal(source[`${key}${EXACT_SUFFIX}`], value)
    if (exact !== null) view[key] = exact
  }
  return view
}

function resolveCompanyId(cart: Pick<Cart, 'customerId' | 'customerIds'>): string | null {
  const ids = Array.isArray(cart.customerIds) ? cart.customerIds : []
  return ids.find((id) => id !== cart.customerId) ?? null
}

export function buildCartCheckoutView(cart: Cart): CartServiceCheckoutView {
  const locked = cart.status === 'locked'
  return {
    status: cart.status,
    checkoutSessionId: locked ? cart.checkoutSessionId ?? null : null,
    checkoutAttempt: locked ? cart.checkoutAttempt ?? null : null,
    lockExpiresAt: locked ? cart.lockExpiresAt ?? null : null,
    channel: cart.channel,
    storeId: cart.storeId ?? null,
    salesChannelId: cart.salesChannelId ?? null,
    currencyCode: cart.currencyCode,
    locale: cart.locale,
    customerId: cart.customerId ?? null,
    customerUserId: cart.customerUserId ?? null,
    companyId: resolveCompanyId(cart),
    approvalId: cart.approvalId ?? null,
    updatedAt: cart.updatedAt,
    totals: toCheckoutViewTotals(cart.totals),
  }
}

/**
 * §3.1a: a scoped, `kind = 'basket'` read. `null` for an unknown or out-of-scope cart and for a
 * proposal cart. Writes nothing, takes no lock and needs no session binding.
 */
export async function getCartCheckoutView(
  em: EntityManager,
  input: CartServiceCheckoutViewInput,
): Promise<CartServiceCheckoutView | null> {
  const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
  const cart = await findOneWithDecryption(
    em,
    Cart,
    { id: input.cartId, tenantId: scope.tenantId, organizationId: scope.organizationId, kind: 'basket' as const },
    {},
    scope,
  )
  return cart ? buildCartCheckoutView(cart) : null
}

/**
 * §3.1a (rev 10.13 — D-CA3-2): the one token read without a scope. `token_hash` is unique
 * across tenants, so the token names one basket; only its id and scope are read, never an
 * encrypted field. An empty, oversized or unknown token and a proposal cart are all `null`.
 * No status filter: checkout decides.
 */
export async function resolveCheckoutCartRefByToken(
  em: EntityManager,
  token: string,
): Promise<CartServiceCheckoutCartRef | null> {
  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_CHECKOUT_TOKEN_LENGTH) return null
  const cart = await em.findOne(
    Cart,
    { tokenHash: hashCartToken(token), kind: 'basket' as const },
    { fields: ['id', 'tenantId', 'organizationId'] },
  )
  if (!cart) return null
  return { cartId: cart.id, tenantId: cart.tenantId, organizationId: cart.organizationId }
}
