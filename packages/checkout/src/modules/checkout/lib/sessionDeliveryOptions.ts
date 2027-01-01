import type { SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import type { CheckoutSessionAddress } from '../data/validators'
import type { ResolvedCurrentSession } from './currentSessionRoute'
import { hashCarrierAddress, hashCartForDeliveryCache, toCarrierAddress } from './deliveryAddress'
import { getOrComputeDeliveryOptions } from './deliveryRateCache'
import { computeDeliveryOptions, type QuotedDeliveryOption } from './deliveryRateQuote'

function toCartVersion(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString()
}

/**
 * §5.3: the options of the current session, from the per-session cache keyed by the address and
 * the cart version. `GET …/delivery-options` and `POST …/delivery` read the same set, so a
 * selection can only name a code the buyer was just offered.
 */
export async function resolveSessionDeliveryOptions(
  container: SoftResolver,
  resolved: ResolvedCurrentSession,
): Promise<QuotedDeliveryOption[]> {
  const { session, scope, view, storeContext } = resolved
  const shippingAddress = (session.shippingAddress as CheckoutSessionAddress | null | undefined) ?? null
  const destination = toCarrierAddress(shippingAddress)
  const addressHash = destination ? hashCarrierAddress(destination) : null
  const cartHash = hashCartForDeliveryCache({ cartId: session.cartId, updatedAt: toCartVersion(view.updatedAt) })
  return getOrComputeDeliveryOptions(
    container,
    { ...scope, sessionId: session.id },
    addressHash,
    cartHash,
    () =>
      computeDeliveryOptions(container, {
        session: {
          id: session.id,
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          storeId: session.storeId ?? null,
          linkId: session.linkId,
          currencyCode: session.currencyCode,
          shippingAddress,
        },
        storeContext,
      }),
  )
}
