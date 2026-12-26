import { describe, expect, it } from '@jest/globals'
import { STRIPE_SUPPORTED_CURRENCIES, fromCents, fromCentsExact, toCents } from '../lib/shared'

describe('gateway_stripe amount helpers', () => {
  it('uses minor units for two-decimal currencies', () => {
    expect(toCents(10.25, 'USD')).toBe(1025)
    expect(fromCents(1025, 'USD')).toBe(10.25)
    expect(toCents(10, 'EUR')).toBe(1000)
    expect(toCents('10.00', 'EUR')).toBe(1000)
    expect(fromCents(1000, 'EUR')).toBe(10)
    expect(fromCentsExact(1000, 'EUR')).toBe('10')
  })

  it('preserves zero-decimal currencies', () => {
    expect(toCents(1000, 'JPY')).toBe(1000)
    expect(fromCents(1000, 'JPY')).toBe(1000)
    expect(toCents(1000, 'MGA')).toBe(1000)
    expect(fromCents(1000, 'MGA')).toBe(1000)
    expect(fromCentsExact(1000, 'MGA')).toBe('1000')
  })

  it.each([
    ['KWD', '10.000', 10000, 10, '10'],
    ['BHD', '1.250', 1250, 1.25, '1.25'],
    ['JOD', '12.340', 12340, 12.34, '12.34'],
    ['OMR', '5.750', 5750, 5.75, '5.75'],
    ['TND', '3.120', 3120, 3.12, '3.12'],
    ['kwd', '1.234', 1234, 1.234, '1.234'],
    ['bhd', '0.001', 1, 0.001, '0.001'],
  ])('uses factor 1000 and three-decimal round-trip for %s', (currency, input, expectedMinor, expectedNumber, expectedExact) => {
    expect(toCents(input, currency)).toBe(expectedMinor)
    expect(fromCents(expectedMinor, currency)).toBe(expectedNumber)
    expect(fromCentsExact(expectedMinor, currency)).toBe(expectedExact)
  })

  it.each([
    ['UGX', 5, 500],
    ['ugx', '5', 500],
    ['ISK', 5, 500],
    ['isk', '5', 500],
  ])('uses factor 100 for Stripe two-decimal override currency %s', (currency, input, expectedMinor) => {
    expect(toCents(input, currency)).toBe(expectedMinor)
    expect(fromCents(expectedMinor, currency)).toBe(5)
    expect(fromCentsExact(expectedMinor, currency)).toBe('5')
  })

  it('converts exact decimal strings without float drift', () => {
    expect(toCents('10.25', 'USD')).toBe(1025)
    expect(toCents('0.29', 'USD')).toBe(29)
    expect(toCents('12345678901.23', 'usd')).toBe(1234567890123)
    expect(toCents('1.005', 'KWD')).toBe(1005)
  })

  it('rounds sub-minor amounts half-up at the boundary', () => {
    expect(toCents('10.004', 'USD')).toBe(1000)
    expect(toCents('10.005', 'USD')).toBe(1001)
    expect(toCents(1.005, 'USD')).toBe(101)
    expect(toCents('1.0004', 'KWD')).toBe(1000)
    expect(toCents('1.0005', 'KWD')).toBe(1001)
  })

  it('rounds zero-decimal currency amounts to whole units', () => {
    expect(toCents('1000', 'JPY')).toBe(1000)
    expect(toCents('1000.4', 'JPY')).toBe(1000)
    expect(toCents('1000.5', 'jpy')).toBe(1001)
  })

  it('returns exact decimal strings from minor units', () => {
    expect(fromCentsExact(1025, 'USD')).toBe('10.25')
    expect(fromCentsExact(1, 'USD')).toBe('0.01')
    expect(fromCentsExact(1000, 'USD')).toBe('10')
    expect(fromCentsExact(1000, 'JPY')).toBe('1000')
    expect(fromCentsExact(1, 'KWD')).toBe('0.001')
    expect(fromCentsExact(1250, 'BHD')).toBe('1.25')
    expect(fromCentsExact(1234, 'JOD')).toBe('1.234')
    expect(fromCentsExact(500, 'UGX')).toBe('5')
    expect(fromCentsExact(500, 'ISK')).toBe('5')
  })

  it.each(['', '   ', 'XYZ', 'BTC', 'ETH', 'XAU', 'XDR', 'XXX', 'HRK', 'BGN', 'CLF', 'UYW', 'UYI', 'IQD', 'LYD', 'USD1', '__proto__'])(
    'refuses unsupported currency %j across all conversion helpers',
    (currency) => {
      expect(() => toCents('10', currency)).toThrow(/Unsupported Stripe currency/)
      expect(() => fromCents(1000, currency)).toThrow(/Unsupported Stripe currency/)
      expect(() => fromCentsExact(1000, currency)).toThrow(/Unsupported Stripe currency/)
    },
  )

  it('exposes a consistent supported-currency list matching Stripe rules', () => {
    for (const code of ['BHD', 'JOD', 'KWD', 'OMR', 'TND', 'UGX', 'ISK', 'EUR', 'USD', 'JPY', 'MGA']) {
      expect(STRIPE_SUPPORTED_CURRENCIES).toContain(code)
    }
    for (const code of ['IQD', 'LYD', 'CLF', 'UYW', 'UYI', 'XAU', 'XXX', 'HRK', 'BGN', 'XYZ']) {
      expect(STRIPE_SUPPORTED_CURRENCIES).not.toContain(code)
    }
  })
})
