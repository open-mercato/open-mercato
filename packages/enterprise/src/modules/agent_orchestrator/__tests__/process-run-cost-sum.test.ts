/** @jest-environment node */
jest.mock('../events', () => ({ emitAgentOrchestratorEvent: jest.fn() }))

import { MoneyColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import { sumRunCosts } from '../lib/processes/processProjection'

function usd(amount: string, decimalPlaces = 2): MoneyColumns {
  return Object.assign(new MoneyColumns(), { amount, currencyCode: 'USD', currencyDecimalPlaces: decimalPlaces })
}

describe('process execution run-cost summation', () => {
  it('adds Money costs exactly and derives micros from the exact sum', () => {
    const result = sumRunCosts([
      { id: 'r1', cost: usd('0.012345') },
      { id: 'r2', cost: usd('0.000001') },
      { id: 'r3', cost: usd('0.1') },
    ])
    expect(result.total?.amount.toFixed()).toBe('0.112346')
    expect(result.total?.currency.code).toBe('USD')
    expect(result.micros).toBe(112_346)
    expect(result.currency).toBe('USD')
  })

  it('keeps legacy cost_minor-only runs in the derived micros but not in the Money total', () => {
    const result = sumRunCosts([
      { id: 'legacy', cost: null, costMinor: 3, currency: 'USD' },
      { id: 'priced', cost: usd('0.5') },
    ])
    expect(result.total?.amount.toFixed()).toBe('0.5')
    expect(result.micros).toBe(30_000 + 500_000)
    expect(result.currency).toBe('USD')
  })

  it('skips a run in a different currency instead of throwing', () => {
    const result = sumRunCosts([
      { id: 'usd', cost: usd('1') },
      { id: 'eur', cost: Object.assign(new MoneyColumns(), { amount: '5', currencyCode: 'EUR', currencyDecimalPlaces: 2 }) },
    ])
    expect(result.total?.amount.toFixed()).toBe('1')
    expect(result.micros).toBe(1_000_000)
  })

  it('reports no cost when no run is priced', () => {
    expect(sumRunCosts([{ id: 'r1' }, { id: 'r2', cost: null, costMinor: null }])).toEqual({ total: null, micros: null, currency: null })
  })
})
