import {
  buyerTaxFactor,
  deriveBuyerPriceSide,
  hasPositiveBuyerTaxFactor,
  selectBuyerTaxRate,
  type BuyerTaxRateCandidate,
} from '../buyerPriceDerivation'

function rate(overrides: Partial<BuyerTaxRateCandidate> & { code: string }): BuyerTaxRateCandidate {
  return {
    rate: '23',
    customerGroupId: null,
    channelId: null,
    priority: 0,
    isDefault: false,
    startsAt: null,
    endsAt: null,
    ...overrides,
  }
}

const NOW = new Date('2026-06-15T12:00:00Z')

describe('deriveBuyerPriceSide', () => {
  it('derives gross from net', () => {
    expect(deriveBuyerPriceSide({ amount: '100', ratePercent: '23', target: 'gross', decimalPlaces: 4 })).toBe('123')
  })

  it('derives net from gross', () => {
    expect(deriveBuyerPriceSide({ amount: '10.50', ratePercent: 5, target: 'net', decimalPlaces: 4 })).toBe('10')
  })

  it('rounds the 1.031 at 5% midpoint half up from the exact input', () => {
    expect(deriveBuyerPriceSide({ amount: '1.031', ratePercent: '5', target: 'gross', decimalPlaces: 4 })).toBe('1.0826')
  })

  it('handles an explicit zero amount and an explicit zero rate', () => {
    expect(deriveBuyerPriceSide({ amount: '0', ratePercent: '23', target: 'gross', decimalPlaces: 4 })).toBe('0')
    expect(deriveBuyerPriceSide({ amount: '0', ratePercent: '23', target: 'net', decimalPlaces: 4 })).toBe('0')
    expect(deriveBuyerPriceSide({ amount: '10.25', ratePercent: '0', target: 'net', decimalPlaces: 4 })).toBe('10.25')
  })

  it('rounds to the caller-supplied precision, including above four places', () => {
    const input = { amount: '1.0000001', ratePercent: '10', target: 'gross' as const }
    expect(deriveBuyerPriceSide({ ...input, decimalPlaces: 4 })).toBe('1.1')
    expect(deriveBuyerPriceSide({ ...input, decimalPlaces: 8 })).toBe('1.10000011')
    expect(deriveBuyerPriceSide({ amount: '1', ratePercent: '23', target: 'net', decimalPlaces: 6 })).toBe('0.813008')
  })

  it('throws for a zero factor net derivation and an out-of-range result', () => {
    expect(() => deriveBuyerPriceSide({ amount: '10', ratePercent: '-100', target: 'net', decimalPlaces: 4 })).toThrow(
      'Division by zero',
    )
    expect(() =>
      deriveBuyerPriceSide({ amount: '9'.repeat(300), ratePercent: '23', target: 'gross', decimalPlaces: 4 }),
    ).toThrow('out of range')
  })
})

describe('buyer tax factor', () => {
  it('reports whether the factor is positive', () => {
    expect(buyerTaxFactor('23').toFixed()).toBe('1.23')
    expect(hasPositiveBuyerTaxFactor('0')).toBe(true)
    expect(hasPositiveBuyerTaxFactor('-99.9999')).toBe(true)
    expect(hasPositiveBuyerTaxFactor('-100')).toBe(false)
    expect(hasPositiveBuyerTaxFactor('-150')).toBe(false)
  })
})

describe('selectBuyerTaxRate', () => {
  it('returns the first matching group in customerGroupIds order over the ungrouped rate', () => {
    const rates = [
      rate({ code: 'ungrouped', rate: '23', isDefault: true }),
      rate({ code: 'group-b', rate: '8', customerGroupId: 'group-b' }),
      rate({ code: 'group-c', rate: '5', customerGroupId: 'group-c' }),
    ]
    expect(selectBuyerTaxRate(rates, ['group-a', 'group-c', 'group-b'], NOW)).toBe(5)
    expect(selectBuyerTaxRate(rates, ['group-b', 'group-c'], NOW)).toBe(8)
  })

  it('falls back to the ungrouped rate when no group has one', () => {
    const rates = [rate({ code: 'ungrouped', rate: '23' }), rate({ code: 'other', rate: '5', customerGroupId: 'other' })]
    expect(selectBuyerTaxRate(rates, ['group-a'], NOW)).toBe(23)
    expect(selectBuyerTaxRate(rates, [], NOW)).toBe(23)
  })

  it('prefers a channel-specific rate, then the default, then the higher priority', () => {
    const channelWins = [
      rate({ code: 'default', rate: '23', isDefault: true, priority: 10 }),
      rate({ code: 'channel', rate: '20', channelId: 'channel-1' }),
    ]
    expect(selectBuyerTaxRate(channelWins, [], NOW)).toBe(20)

    const defaultWins = [
      rate({ code: 'priority', rate: '8', priority: 10 }),
      rate({ code: 'default', rate: '23', isDefault: true }),
    ]
    expect(selectBuyerTaxRate(defaultWins, [], NOW)).toBe(23)

    const priorityWins = [rate({ code: 'low', rate: '7', priority: 1 }), rate({ code: 'high', rate: '8', priority: 5 })]
    expect(selectBuyerTaxRate(priorityWins, [], NOW)).toBe(8)
  })

  it('breaks full ties by the lower code', () => {
    const rates = [rate({ code: 'b-code', rate: '8' }), rate({ code: 'a-code', rate: '7' })]
    expect(selectBuyerTaxRate(rates, [], NOW)).toBe(7)
  })

  it('applies validity boundaries inclusively', () => {
    const rates = [
      rate({ code: 'starts-now', rate: '10', startsAt: NOW, priority: 2 }),
      rate({ code: 'ends-now', rate: '11', endsAt: NOW, priority: 1 }),
      rate({ code: 'future', rate: '12', startsAt: new Date(NOW.getTime() + 1), priority: 9 }),
      rate({ code: 'expired', rate: '13', endsAt: new Date(NOW.getTime() - 1), priority: 9 }),
    ]
    expect(selectBuyerTaxRate(rates, [], NOW)).toBe(10)
    expect(selectBuyerTaxRate(rates.slice(1), [], NOW)).toBe(11)
    expect(selectBuyerTaxRate(rates.slice(2), [], NOW)).toBeNull()
  })

  it('returns null when no rate applies', () => {
    expect(selectBuyerTaxRate([], ['group-a'], NOW)).toBeNull()
    expect(selectBuyerTaxRate([rate({ code: 'other', customerGroupId: 'other' })], ['group-a'], NOW)).toBeNull()
  })

  it('falls back to the ungrouped rate when the best group rate is unparseable', () => {
    const rates = [rate({ code: 'broken', rate: 'n/a', customerGroupId: 'group-a' }), rate({ code: 'ungrouped', rate: '23' })]
    expect(selectBuyerTaxRate(rates, ['group-a'], NOW)).toBe(23)
  })
})
