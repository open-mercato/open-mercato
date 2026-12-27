import { createHash } from 'node:crypto'
import type { CheckoutSessionAddress } from '../data/validators'

/** The address shape `shippingCarrierService.calculateRates` takes, declared locally (D-R5-18). */
export type CarrierAddress = {
  countryCode: string
  postalCode: string
  city: string
  line1: string
  line2?: string
}

function readField(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * §5.3 address mapping: `addressLine1 → line1`, `addressLine2 → line2`, `country → countryCode`,
 * `postalCode` and `city` unchanged. Null when a required field is missing, so no carrier is called.
 */
export function toCarrierAddress(address: CheckoutSessionAddress | null | undefined): CarrierAddress | null {
  if (!address) return null
  const line1 = readField(address.addressLine1)
  const city = readField(address.city)
  const postalCode = readField(address.postalCode)
  const countryCode = readField(address.country)
  if (!line1 || !city || !postalCode || !countryCode) return null
  const line2 = readField(address.addressLine2)
  return { countryCode, postalCode, city, line1, ...(line2 ? { line2 } : {}) }
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function hashCarrierAddress(address: CarrierAddress): string {
  return sha256Hex(
    JSON.stringify([address.countryCode, address.postalCode, address.city, address.line1, address.line2 ?? null]),
  )
}

/** The cart half of the §5.3 cache key: the quote uses one default parcel, so the cart's identity and version suffice. */
export function hashCartForDeliveryCache(cart: { cartId: string; updatedAt: string }): string {
  return sha256Hex(JSON.stringify([cart.cartId, cart.updatedAt]))
}
