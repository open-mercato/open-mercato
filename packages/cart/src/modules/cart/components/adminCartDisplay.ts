import { z } from 'zod'
import type { StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'
import type {
  CartChannel,
  CartKind,
  CartMergeActorType,
  CartMergeStrategy,
  CartStatus,
} from '../data/entities'

export type CartLabel = { key: string; fallback: string }

export type CartTranslate = (key: string, fallback?: string) => string

export type CartApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'withdrawn'

export const CART_STATUS_LABELS: Record<CartStatus, CartLabel> = {
  active: { key: 'cart.admin.statuses.active', fallback: 'Active' },
  locked: { key: 'cart.admin.statuses.locked', fallback: 'Locked' },
  converted: { key: 'cart.admin.statuses.converted', fallback: 'Converted' },
  abandoned: { key: 'cart.admin.statuses.abandoned', fallback: 'Abandoned' },
  expired: { key: 'cart.admin.statuses.expired', fallback: 'Expired' },
  merged: { key: 'cart.admin.statuses.merged', fallback: 'Merged' },
}

export const CART_STATUS_VARIANTS: Record<CartStatus, StatusBadgeVariant> = {
  active: 'info',
  locked: 'warning',
  converted: 'success',
  abandoned: 'neutral',
  expired: 'neutral',
  merged: 'neutral',
}

export const CART_CHANNEL_LABELS: Record<CartChannel, CartLabel> = {
  storefront: { key: 'cart.admin.channels.storefront', fallback: 'Storefront' },
  pos: { key: 'cart.admin.channels.pos', fallback: 'POS' },
  pay_link: { key: 'cart.admin.channels.payLink', fallback: 'Pay link' },
  agent: { key: 'cart.admin.channels.agent', fallback: 'Agent' },
  api: { key: 'cart.admin.channels.api', fallback: 'API' },
}

export const CART_KIND_LABELS: Record<CartKind, CartLabel> = {
  basket: { key: 'cart.admin.kinds.basket', fallback: 'Basket' },
  proposal: { key: 'cart.admin.kinds.proposal', fallback: 'Proposal' },
}

export const CART_APPROVAL_STATUS_LABELS: Record<CartApprovalStatus, CartLabel> = {
  pending: { key: 'cart.admin.approvalStatuses.pending', fallback: 'Pending' },
  approved: { key: 'cart.admin.approvalStatuses.approved', fallback: 'Approved' },
  rejected: { key: 'cart.admin.approvalStatuses.rejected', fallback: 'Rejected' },
  expired: { key: 'cart.admin.approvalStatuses.expired', fallback: 'Expired' },
  withdrawn: { key: 'cart.admin.approvalStatuses.withdrawn', fallback: 'Withdrawn' },
}

export const CART_APPROVAL_STATUS_VARIANTS: Record<CartApprovalStatus, StatusBadgeVariant> = {
  pending: 'warning',
  approved: 'success',
  rejected: 'error',
  expired: 'neutral',
  withdrawn: 'neutral',
}

export const CART_MERGE_STRATEGY_LABELS: Record<CartMergeStrategy, CartLabel> = {
  sum: { key: 'cart.admin.mergeStrategies.sum', fallback: 'Quantities added up' },
  replace: { key: 'cart.admin.mergeStrategies.replace', fallback: 'Replaced' },
  keep_target: { key: 'cart.admin.mergeStrategies.keepTarget', fallback: 'Customer cart kept' },
  manual: { key: 'cart.admin.mergeStrategies.manual', fallback: 'Selected lines' },
}

export const CART_MERGE_ACTOR_LABELS: Record<CartMergeActorType, CartLabel> = {
  buyer: { key: 'cart.admin.mergeActors.buyer', fallback: 'Buyer' },
  rep: { key: 'cart.admin.mergeActors.rep', fallback: 'Sales rep' },
  ai_agent: { key: 'cart.admin.mergeActors.aiAgent', fallback: 'AI agent' },
  system: { key: 'cart.admin.mergeActors.system', fallback: 'System' },
}

export function isCartApprovalStatus(value: unknown): value is CartApprovalStatus {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(CART_APPROVAL_STATUS_LABELS, value)
}

/** Localizes an enum value through its literal key map; an unmapped value is returned as is. */
export function translateCartEnum<TValue extends string>(
  labels: Record<TValue, CartLabel>,
  value: string | null | undefined,
  t: CartTranslate,
): string {
  if (!value) return ''
  if (!Object.prototype.hasOwnProperty.call(labels, value)) return value
  const label = labels[value as TValue]
  return t(label.key, label.fallback)
}

export type CartApprovalBadgeState = 'none' | 'required' | 'awaiting' | 'decided' | CartApprovalStatus

export type CartApprovalBadgeInput = {
  requiresApproval: boolean
  approvalId: string | null | undefined
  awaitingApprovalSince: string | null | undefined
  approvalStatus?: string | null
}

/**
 * Spec §10.2 N5: no approval state is shown without `approvalId`. The pending state follows
 * `awaitingApprovalSince`, never `requiresApproval`, which stays set after a decision. A list row
 * carries no approval status, so a decided approval there is `decided` (D-CA4b-1).
 */
export function approvalBadgeState(input: CartApprovalBadgeInput): CartApprovalBadgeState {
  if (!input.approvalId) return input.requiresApproval ? 'required' : 'none'
  if (input.awaitingApprovalSince) return 'awaiting'
  if (isCartApprovalStatus(input.approvalStatus)) return input.approvalStatus
  return 'decided'
}

const CART_QUANTITY_PATTERN = /^(-?)(\d+)(?:\.(\d+))?$/

/**
 * Formats a `numeric(16,4)` quantity string without a float round-trip: trailing fraction zeros
 * are trimmed on the string, and digits are grouped by locale from the exact decimal literal.
 */
export function formatCartQuantity(value: string | number | null | undefined, locale?: string): string {
  if (value === null || value === undefined) return ''
  const raw = typeof value === 'number' ? String(value) : value.trim()
  const match = CART_QUANTITY_PATTERN.exec(raw)
  if (!match) return raw
  const [, sign, integerDigits, fractionDigits = ''] = match
  const significantFraction = fractionDigits.replace(/0+$/, '')
  const literal = `${sign}${integerDigits}${significantFraction ? `.${significantFraction}` : ''}`
  try {
    return new Intl.NumberFormat(locale, {
      minimumFractionDigits: significantFraction.length,
      maximumFractionDigits: significantFraction.length,
    }).format(literal as Intl.StringNumericLiteral)
  } catch {
    return literal
  }
}

/** Prefers the exact `*Exact` decimal string; falls back to the display amount. */
export function pickExactAmount(exact: unknown, display: unknown): string | number | null {
  if (typeof exact === 'string' && exact.trim().length > 0) return exact.trim()
  if (typeof display === 'string' && display.trim().length > 0) return display.trim()
  if (typeof display === 'number' && Number.isFinite(display)) return display
  return null
}

const CALENDAR_DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/

function toLocalDayInstant(day: unknown, endOfDay: boolean): string | null {
  if (typeof day !== 'string') return null
  const match = CALENDAR_DAY_PATTERN.exec(day.trim())
  if (!match) return null
  const [, year, month, date] = match
  const instant = endOfDay
    ? new Date(Number(year), Number(month) - 1, Number(date), 23, 59, 59, 999)
    : new Date(Number(year), Number(month) - 1, Number(date), 0, 0, 0, 0)
  return Number.isNaN(instant.getTime()) ? null : instant.toISOString()
}

/**
 * The filter bar yields calendar days (`yyyy-MM-dd`); the list API takes ISO instants with an
 * offset. A day range becomes the start of the first and the end of the last local day.
 */
export function toLastActivityRange(range: unknown): { lastActivityFrom?: string; lastActivityTo?: string } {
  if (!range || typeof range !== 'object') return {}
  const { from, to } = range as { from?: unknown; to?: unknown }
  const lastActivityFrom = toLocalDayInstant(from, false)
  const lastActivityTo = toLocalDayInstant(to, true)
  return {
    ...(lastActivityFrom ? { lastActivityFrom } : {}),
    ...(lastActivityTo ? { lastActivityTo } : {}),
  }
}

export type CartCustomerLabel =
  | { type: 'name'; name: string; email: string | null }
  | { type: 'email'; email: string }
  | { type: 'guest' }
  | { type: 'unknown' }

/** The customer cell never shows a raw id: name, then e-mail, then guest or unknown. */
export function resolveCartCustomerLabel(input: {
  customerId: string | null | undefined
  customerName: string | null | undefined
  email: string | null | undefined
}): CartCustomerLabel {
  const name = typeof input.customerName === 'string' ? input.customerName.trim() : ''
  const email = typeof input.email === 'string' ? input.email.trim() : ''
  if (name) return { type: 'name', name, email: email || null }
  if (email) return { type: 'email', email }
  return input.customerId ? { type: 'unknown' } : { type: 'guest' }
}

export function cartCustomerText(label: CartCustomerLabel, t: CartTranslate): string {
  if (label.type === 'name') return label.name
  if (label.type === 'email') return label.email
  if (label.type === 'unknown') return t('cart.admin.customer.unknown', 'Unknown customer')
  return t('cart.admin.customer.guest', 'Guest')
}

const customerIdFilterSchema = z.string().uuid()

/** The list API only filters by a full customer UUID; anything else would answer 400. */
export function isCartCustomerIdFilter(value: string): boolean {
  return customerIdFilterSchema.safeParse(value.trim()).success
}
