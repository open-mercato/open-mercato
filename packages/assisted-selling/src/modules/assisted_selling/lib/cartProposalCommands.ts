import type { EffectiveAssortmentScope } from '@open-mercato/shared/lib/catalog-visibility'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'

/**
 * Duck types of cart's `cart.proposal.create` and `cart.proposal.reject` (spec §6.0), executed by
 * command id through the command bus. No type or value is imported from `cart`.
 */
export const CART_PROPOSAL_CREATE_COMMAND_ID = 'cart.proposal.create'
export const CART_PROPOSAL_REJECT_COMMAND_ID = 'cart.proposal.reject'

export type CartProposalCreateLine = {
  productId: string
  variantId?: string | null
  quantity: string
  configuration?: Record<string, unknown> | null
}

export type CartProposalBuyerContextLike = {
  customerId: string | null
  customerIds: string[]
  customerGroupIds: string[]
  priceKindId: string | null
  taxMode: 'net' | 'gross' | null
  currencyCode?: string | null
  buyerDigest: string
  assortmentScope?: EffectiveAssortmentScope | null
}

export type CartProposalCreateCommandInput = {
  targetCartId: string
  lines: CartProposalCreateLine[]
  ttlSeconds?: number
  buyerContext: CartProposalBuyerContextLike
}

export type CartProposalRejectedLine = {
  productId: string
  variantId: string | null
  reason: string
}

export type CartProposalCreateCommandResult = {
  proposalCartId: string
  tenantId: string
  organizationId: string
  lines: unknown[]
  totals: unknown
  warnings?: unknown[]
  rejectedLines: CartProposalRejectedLine[]
  expiresAt: string
}

export type CartProposalRejectCommandInput = {
  proposalCartId: string
  tenantId: string
  organizationId: string
  rejectedBy: 'buyer' | 'author'
}

export type CartProposalRejectCommandResult = {
  proposalCartId: string
  status: string
  alreadyResolved: boolean
}

function pickDefined(body: Record<string, unknown>, field: string): Record<string, unknown> {
  return body[field] === undefined ? {} : { [field]: body[field] }
}

/**
 * Maps an error of a nested cart proposal command to this module's keys (spec §6.10). Cart
 * errors are recognized by shape; `status`, `code` and the fields a client needs are kept.
 * Anything else is not a contract of `cart` and goes to the route's 500 path.
 */
export function mapCartProposalError(error: unknown): never {
  if (!isCrudHttpError(error)) throw error
  const body = (error.body ?? {}) as Record<string, unknown>
  const code = typeof body.code === 'string' ? body.code : undefined
  if (code === 'proposal_empty') {
    throw new CrudHttpError(error.status, {
      error: 'assisted_selling.errors.proposal_empty',
      code,
      rejectedLines: Array.isArray(body.rejectedLines) ? body.rejectedLines : [],
    })
  }
  if (code === 'cart_locked') {
    throw new CrudHttpError(error.status, { error: 'assisted_selling.errors.cart_locked', code, ...pickDefined(body, 'checkoutSessionId') })
  }
  if (code === 'cart_not_active') {
    throw new CrudHttpError(error.status, { error: 'assisted_selling.errors.cart_not_active', code, ...pickDefined(body, 'status') })
  }
  if (error.status === 404) {
    throw new CrudHttpError(404, { error: 'assisted_selling.errors.cart_not_found', code: 'cart_not_found' })
  }
  if (error.status === 403) {
    throw new CrudHttpError(403, { error: 'assisted_selling.errors.forbidden', code: 'forbidden' })
  }
  if (error.status === 400) {
    throw new CrudHttpError(400, { error: 'assisted_selling.errors.invalidInput', ...(code ? { code } : {}) })
  }
  throw new Error(`[internal] unexpected cart proposal error (${error.status}${code ? ` ${code}` : ''})`, { cause: error })
}
