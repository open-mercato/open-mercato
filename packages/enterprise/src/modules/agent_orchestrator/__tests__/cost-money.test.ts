import { restoreMoney } from '@open-mercato/shared/lib/money'
import {
  costColumnsToMicros,
  costMicrosToColumns,
  createCostCurrencyResolver,
  microsToDecimalString,
  type CostCurrencyResolver,
} from '../lib/pricing/costMoney'

const scope = { tenantId: '11111111-1111-4111-8111-111111111111', organizationId: '22222222-2222-4222-8222-222222222222' }
const usd = restoreMoney({ amount: '0', currencyCode: 'USD', currencyDecimalPlaces: 2 }).currency
const resolveUsd: CostCurrencyResolver = async (_scope, code) => (code === 'USD' ? usd : null)

describe('run cost money boundary', () => {
  it('turns integer micros into an exact decimal string', () => {
    expect(microsToDecimalString(12_345)).toBe('0.012345')
    expect(microsToDecimalString(1_500_000)).toBe('1.5')
    expect(microsToDecimalString(0)).toBe('0')
    expect(microsToDecimalString(9_007_199_254_740_991)).toBe('9007199254.740991')
  })

  it('stores a micros cost as MoneyColumns and reads the same micros back', async () => {
    const columns = await costMicrosToColumns(resolveUsd, scope, 12_345, 'USD')
    expect(columns).toMatchObject({ amount: '0.012345', currencyCode: 'USD', currencyDecimalPlaces: 2 })
    expect(costColumnsToMicros(columns)).toBe(12_345)
  })

  it('keeps no stored cost when there is no cost, no resolver, or the currency is not enabled', async () => {
    expect(await costMicrosToColumns(resolveUsd, scope, null, 'USD')).toBeNull()
    expect(await costMicrosToColumns(null, scope, 10, 'USD')).toBeNull()
    expect(await costMicrosToColumns(resolveUsd, scope, 10, 'EUR')).toBeNull()
    expect(costColumnsToMicros(null)).toBeNull()
  })

  it('resolves the currency once per scope and code, and degrades to null when the tenant cannot use it', async () => {
    const getCurrency = jest.fn(async () => null)
    const container = { resolve: () => ({ getCurrency, getDecimalPlaces: async () => null }) }
    const resolver = createCostCurrencyResolver(container as unknown as { resolve<T>(name: string): T })
    await expect(resolver(scope, 'USD')).resolves.toBeNull()
    await expect(resolver(scope, 'USD')).resolves.toBeNull()
    expect(getCurrency).toHaveBeenCalledTimes(1)
  })
})
