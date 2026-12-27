/** @jest-environment node */
import type { CheckoutSessionAddress } from '../../data/validators'
import { hashCarrierAddress, hashCartForDeliveryCache, toCarrierAddress } from '../deliveryAddress'

const address: CheckoutSessionAddress = {
  name: 'Jane Buyer',
  addressLine1: 'ul. Marszałkowska 10',
  addressLine2: 'piętro 3',
  buildingNumber: '10',
  flatNumber: '5',
  city: 'Warszawa',
  postalCode: '00-001',
  country: 'PL',
}

describe('toCarrierAddress (§5.3 mapping)', () => {
  it('maps the session address onto the carrier address keys', () => {
    expect(toCarrierAddress(address)).toEqual({
      line1: 'ul. Marszałkowska 10',
      line2: 'piętro 3',
      city: 'Warszawa',
      postalCode: '00-001',
      countryCode: 'PL',
    })
  })

  it('omits line2 when the address has none and never appends building or flat numbers', () => {
    const { addressLine2: _omitted, ...withoutLine2 } = address
    const mapped = toCarrierAddress(withoutLine2 as CheckoutSessionAddress)
    expect(mapped).toEqual({ line1: 'ul. Marszałkowska 10', city: 'Warszawa', postalCode: '00-001', countryCode: 'PL' })
    expect(mapped).not.toHaveProperty('line2')
    expect(toCarrierAddress({ ...address, addressLine2: '  ' })).not.toHaveProperty('line2')
  })

  it('returns null without an address', () => {
    expect(toCarrierAddress(null)).toBeNull()
    expect(toCarrierAddress(undefined)).toBeNull()
  })

  it.each(['addressLine1', 'city', 'postalCode', 'country'] as const)('returns null when %s is blank', (field) => {
    expect(toCarrierAddress({ ...address, [field]: ' ' })).toBeNull()
  })

  it('returns null for a stored address missing a required key', () => {
    const { postalCode: _omitted, ...partial } = address
    expect(toCarrierAddress(partial as CheckoutSessionAddress)).toBeNull()
  })
})

describe('delivery cache hashes', () => {
  const carrierAddress = { line1: 'ul. Marszałkowska 10', city: 'Warszawa', postalCode: '00-001', countryCode: 'PL' }

  it('hashes an address to a stable sha256 hex digest', () => {
    const first = hashCarrierAddress(carrierAddress)
    expect(first).toMatch(/^[0-9a-f]{64}$/)
    expect(hashCarrierAddress({ ...carrierAddress })).toBe(first)
  })

  it('changes the address hash when any field changes', () => {
    const base = hashCarrierAddress(carrierAddress)
    expect(hashCarrierAddress({ ...carrierAddress, postalCode: '00-002' })).not.toBe(base)
    expect(hashCarrierAddress({ ...carrierAddress, line2: 'piętro 3' })).not.toBe(base)
  })

  it('hashes the cart by id and version', () => {
    const first = hashCartForDeliveryCache({ cartId: 'cart-1', updatedAt: '2026-12-19T10:00:00.000Z' })
    expect(first).toMatch(/^[0-9a-f]{64}$/)
    expect(hashCartForDeliveryCache({ cartId: 'cart-1', updatedAt: '2026-12-19T10:00:00.000Z' })).toBe(first)
    expect(hashCartForDeliveryCache({ cartId: 'cart-1', updatedAt: '2026-12-19T10:00:01.000Z' })).not.toBe(first)
    expect(hashCartForDeliveryCache({ cartId: 'cart-2', updatedAt: '2026-12-19T10:00:00.000Z' })).not.toBe(first)
  })
})
