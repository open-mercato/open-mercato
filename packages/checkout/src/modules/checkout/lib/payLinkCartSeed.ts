import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { buildTrustedCommandContext } from '@open-mercato/shared/lib/commands/trusted-context'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { moneyFromColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import { resolveLocaleFromRequest } from '@open-mercato/shared/lib/i18n/locale'
import type { Money } from '@open-mercato/shared/lib/money'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { CheckoutLink, CheckoutLinkCartTemplate } from '../data/entities'
import { readCustomerAuth } from './cartCheckoutView'
import { loadLiveCartTemplateLines } from './cartTemplateLines'
import { cartTemplatePricesEqual, findConflictingCartTemplatePriceIndexes } from './cartTemplatePricing'
import { isCheckoutLinkPublic, readCheckoutAccessCookie, verifyCheckoutAccessToken } from './utils'

export const LINK_USAGE_LIMIT_REACHED_CODE = 'link_usage_limit_reached'
export const LINK_PASSWORD_REQUIRED_CODE = 'link_password_required'
export const LINK_UNAVAILABLE_CODE = 'link_unavailable'

const DEFAULT_LINK_CART_LOCALE = 'en'

export function checkoutLinkNotFoundError(): CrudHttpError {
  return new CrudHttpError(404, { error: '[internal] checkout link not found' })
}

/** §9.2: the link's `maxCompletions` is reached; the submit-time slot reservation answers the same. */
export function checkoutLinkUsageLimitReachedError(): CrudHttpError {
  return new CrudHttpError(409, {
    error: '[internal] the checkout link reached its usage limit',
    code: LINK_USAGE_LIMIT_REACHED_CODE,
  })
}

function checkoutLinkUnavailableError(reason: string): CrudHttpError {
  return new CrudHttpError(422, { error: `[internal] the checkout link cannot open a cart: ${reason}`, code: LINK_UNAVAILABLE_CODE })
}

/**
 * The Phase A link checks for a cart-backed entry (§4.3 step 1): a public `simple_checkout` link,
 * and the password access cookie where the link has a password.
 */
export function assertCheckoutLinkOpenable(
  link: Pick<CheckoutLink, 'id' | 'slug' | 'status' | 'checkoutType' | 'passwordHash'>,
  request: Request | null | undefined,
): void {
  if (link.checkoutType !== 'simple_checkout' || !isCheckoutLinkPublic(link.status)) throw checkoutLinkNotFoundError()
  if (!link.passwordHash) return
  const token = request ? readCheckoutAccessCookie(request) : null
  if (!verifyCheckoutAccessToken(token, link.slug, { linkId: link.id, sessionVersion: link.passwordHash })) {
    throw new CrudHttpError(403, {
      error: '[internal] the checkout link requires a verified password',
      code: LINK_PASSWORD_REQUIRED_CODE,
    })
  }
}

/** Reads the link row only and writes nothing: opening a session never holds a slot (§4.3 step 1). */
export function probeCheckoutLinkCapacity(
  link: Pick<CheckoutLink, 'maxCompletions' | 'completionCount' | 'activeReservationCount'>,
): void {
  if (link.maxCompletions == null) return
  if (link.completionCount + link.activeReservationCount >= link.maxCompletions) {
    throw checkoutLinkUsageLimitReachedError()
  }
}

/**
 * §4.3 / §7.2 step 0: the submit's pending hold on one of the link's `maxCompletions` slots, in the
 * caller's step 0 transaction. The predicate is Phase A's own reservation (`transactions.ts`); zero
 * rows (the limit reached, or a link deactivated or deleted since the session opened) answers
 * `409 link_usage_limit_reached` and the caller's transaction rolls back. No legacy link event.
 */
export async function reserveCheckoutLinkSlot(
  em: EntityManager,
  input: {
    link: Pick<CheckoutLink, 'id' | 'tenantId' | 'organizationId'>
    sessionId: string
    attempt: number
  },
): Promise<void> {
  const { link } = input
  const reserved = await em.execute<Array<{ active_reservation_count: number }>>(
    `UPDATE checkout_links
        SET active_reservation_count = active_reservation_count + 1,
            is_locked = true,
            updated_at = clock_timestamp()
      WHERE id = ?
        AND organization_id = ?
        AND tenant_id = ?
        AND deleted_at IS NULL
        AND status = 'active'
        AND (max_completions IS NULL OR completion_count + active_reservation_count < max_completions)
      RETURNING active_reservation_count`,
    [link.id, link.organizationId, link.tenantId],
  )
  if (!Array.isArray(reserved) || reserved.length === 0) throw checkoutLinkUsageLimitReachedError()
  const held = await em.execute<Array<{ id: string }>>(
    `UPDATE checkout_sessions SET link_slot_attempt = ?
      WHERE id = ? AND tenant_id = ? AND organization_id = ? AND link_slot_attempt IS NULL
      RETURNING id`,
    [input.attempt, input.sessionId, link.tenantId, link.organizationId],
  )
  if (!Array.isArray(held) || held.length === 0) {
    throw new CrudHttpError(500, { error: '[internal] the session already holds a link slot', code: 'link_slot_already_held' })
  }
}

/**
 * §4.3: releases (or, with `completed`, promotes) the slot exactly once. The session-pinned
 * write decides; the link's counters move only when it matched a row, and `is_locked` follows
 * Phase A's terminal expression, so the link unlocks once no hold and no reservation is left.
 * Returns whether this call released the slot.
 */
export async function releaseCheckoutLinkSlot(
  em: EntityManager,
  input: {
    scope: { tenantId: string; organizationId: string }
    sessionId: string
    linkId: string
    attempt: number
    completed: boolean
  },
): Promise<boolean> {
  const { scope } = input
  const released = await em.execute<Array<{ id: string }>>(
    `UPDATE checkout_sessions
        SET link_slot_attempt = NULL
      WHERE id = ? AND tenant_id = ? AND organization_id = ? AND link_slot_attempt = ?
      RETURNING id`,
    [input.sessionId, scope.tenantId, scope.organizationId, input.attempt],
  )
  if (!Array.isArray(released) || released.length === 0) return false
  await em.execute(
    `UPDATE checkout_links
        SET active_reservation_count = GREATEST(active_reservation_count - 1, 0),
            completion_count = completion_count + ?,
            is_locked = GREATEST(active_reservation_count - 1, 0) > 0,
            updated_at = clock_timestamp()
      WHERE id = ? AND organization_id = ? AND tenant_id = ? AND deleted_at IS NULL`,
    [input.completed ? 1 : 0, input.linkId, scope.organizationId, scope.tenantId],
  )
  return true
}

/** The live template lines in order; rows written outside the commands can still be empty or mixed. */
export async function loadCheckoutLinkCartTemplate(
  em: EntityManager,
  link: Pick<CheckoutLink, 'id' | 'tenantId' | 'organizationId'>,
): Promise<CheckoutLinkCartTemplate[]> {
  const lines = await loadLiveCartTemplateLines(em, link.id, {
    tenantId: link.tenantId,
    organizationId: link.organizationId,
  })
  if (lines.length === 0) throw checkoutLinkUnavailableError('no template lines')
  const currencies = new Set(lines.map((line) => line.currencyCode.toUpperCase()))
  if (currencies.size > 1) throw checkoutLinkUnavailableError('template lines in more than one currency')
  return lines
}

export type CheckoutLinkCartBuyer = {
  customerUserId: string | null
  locale: string
}

/**
 * §4.3 step 3: a customer session of the link's own tenant and organization contributes its
 * `customerUserId` alone; `cart.create` resolves the rest or falls back to a guest cart.
 */
export async function resolveCheckoutLinkCartBuyer(
  link: Pick<CheckoutLink, 'tenantId' | 'organizationId'>,
  request: Request | null | undefined,
): Promise<CheckoutLinkCartBuyer> {
  const auth = await readCustomerAuth(request)
  const sameScope = auth != null && auth.tenantId === link.tenantId && auth.orgId === link.organizationId
  return {
    customerUserId: sameScope ? auth.sub : null,
    locale: (request ? resolveLocaleFromRequest(request) : null) ?? DEFAULT_LINK_CART_LOCALE,
  }
}

type CartLinesAddOutcome =
  | { status: 'added' | 'merged'; line?: { id: string } }
  | { status: 'rejected'; reason?: string }

function unitPriceOverrideInput(line: CheckoutLinkCartTemplate): { unitPriceOverride?: { amount: Money; basis: 'gross' } } {
  return line.unitPriceOverride ? { unitPriceOverride: { amount: moneyFromColumns(line.unitPriceOverride), basis: 'gross' } } : {}
}

/**
 * §4.3 steps 2–4, cart §6a.4: a `pay_link` cart created and filled through the cart commands under
 * a trusted context built from the link row only. The cart token `cart.create` returns is dropped
 * here and never leaves this function; a partly seeded cart is left to the cart sweepers.
 */
export async function seedCartFromCheckoutLink(params: {
  container: CommandRuntimeContext['container']
  commandBus: CommandBus
  link: Pick<CheckoutLink, 'id' | 'tenantId' | 'organizationId' | 'salesChannelId'>
  lines: CheckoutLinkCartTemplate[]
  customerUserId: string | null
  locale: string
}): Promise<{ cartId: string }> {
  const { container, commandBus, link, lines, customerUserId, locale } = params
  if (findConflictingCartTemplatePriceIndexes(lines).length > 0) {
    throw checkoutLinkUnavailableError('template lines with conflicting prices would merge')
  }
  const { ctx: trustedCtx, auditMetadata } = buildTrustedCommandContext({
    tenantId: link.tenantId,
    organizationId: link.organizationId,
    actorType: 'system',
    reason: `checkout.pay_link:${link.id}`,
  })
  const ctx: CommandRuntimeContext = { ...trustedCtx, container }

  const created = await commandBus.execute<Record<string, unknown>, { cartId: string }>('cart.create', {
    input: {
      channel: 'pay_link',
      storeId: null,
      salesChannelId: link.salesChannelId ?? null,
      currencyCode: lines[0].currencyCode,
      locale,
      taxMode: 'gross',
      customerUserId,
      customerId: null,
      email: null,
      tenantId: link.tenantId,
    },
    ctx,
    metadata: auditMetadata,
  })
  const cartId = created.result.cartId
  const templatePriceByCartLineId = new Map<string, CheckoutLinkCartTemplate>()

  for (const line of lines) {
    const { result } = await commandBus.execute<Record<string, unknown>, CartLinesAddOutcome>('cart.lines.add', {
      input: {
        tenantId: link.tenantId,
        organizationId: link.organizationId,
        cartId,
        productId: line.productId,
        variantId: line.variantId ?? null,
        quantity: line.quantity,
        addedByActorType: 'system',
        addedByActorId: null,
        metadata: { source: 'checkout_link_cart_template', checkoutLinkId: link.id, templateLineId: line.id },
        ...unitPriceOverrideInput(line),
      },
      ctx,
      metadata: auditMetadata,
    })
    if (result.status === 'rejected') {
      const error = checkoutLinkUnavailableError('a template line was rejected by the cart')
      getTelemetryRuntime()?.reportError(error, {
        module: 'checkout',
        code: 'checkout.link_cart_line_rejected',
        attributes: { linkId: link.id, templateLineId: line.id, reason: result.reason ?? 'unknown' },
      })
      throw error
    }
    const cartLineId = result.line?.id
    if (result.status === 'merged') {
      const previousLine = cartLineId ? templatePriceByCartLineId.get(cartLineId) : null
      if (!previousLine || !cartTemplatePricesEqual(previousLine, line)) {
        throw checkoutLinkUnavailableError('template lines with conflicting or unknown prices merged')
      }
    }
    if (cartLineId) templatePriceByCartLineId.set(cartLineId, line)
  }
  return { cartId }
}
