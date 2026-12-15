import type { EntityManager } from '@mikro-orm/postgresql'
import { asFunction, asValue, createContainer } from 'awilix'
import { DefaultTaxCalculationService } from '@open-mercato/core/modules/sales/services/taxCalculationService'
import { calculatePriceUnitAmounts, calculateUnitAmountsLocally } from '../priceUnitAmounts'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    translate: (key: string, fallback?: string) => `${key}|${fallback ?? ''}`,
  }),
}))

const scope = {
  organizationId: '33333333-3333-4333-8333-333333333333',
  tenantId: '22222222-2222-4222-8222-222222222222',
}

const containerWithoutSales = createContainer()

describe('calculateUnitAmountsLocally', () => {
  const salesService = new DefaultTaxCalculationService({} as EntityManager, null)
  const cases: Array<Parameters<typeof calculateUnitAmountsLocally>[0]> = [
    { amount: 100, mode: 'net', taxRate: 23 },
    { amount: 123, mode: 'gross', taxRate: 23 },
    { amount: 19.99, mode: 'gross', taxRate: '8.5' },
    { amount: 0.3333, mode: 'net', taxRate: 7 },
    { amount: 50, mode: 'gross', taxRate: 0 },
    { amount: 50, mode: 'net', taxRate: null },
    { amount: 50, mode: 'gross', taxRate: undefined },
    { amount: 50, mode: 'net', taxRate: 'not-a-number' },
    { amount: 50, mode: 'gross', taxRate: -5 },
    { amount: 50, mode: 'net', taxRate: '' },
    { amount: 1, amountExact: '1.000000000000000001', amountDecimalPlaces: 18, mode: 'net', taxRate: 23 },
    { amount: 1, amountExact: '1', amountDecimalPlaces: 18, mode: 'gross', taxRate: 23 },
    { amount: 12.345678, amountExact: '12.345678', amountDecimalPlaces: 2, mode: 'net', taxRate: '8.5' },
  ]

  it.each(cases)('matches the sales tax calculation for %o', async (input) => {
    const expected = await salesService.calculateUnitAmounts({ ...input, ...scope })
    expect(calculateUnitAmountsLocally(input)).toEqual(expected)
  })
})

describe('calculatePriceUnitAmounts', () => {
  it('delegates to the sales tax calculation service when it is registered', async () => {
    const result = { netAmount: 1, grossAmount: 2, taxAmount: 1, taxRate: 100 }
    const calculateUnitAmounts = jest.fn().mockResolvedValue(result)
    const container = createContainer().register('taxCalculationService', asValue({ calculateUnitAmounts }))
    const input = { amount: 1, mode: 'net' as const, taxRateId: '55555555-5555-4555-8555-555555555555', ...scope }
    await expect(calculatePriceUnitAmounts(container, input)).resolves.toBe(result)
    expect(calculateUnitAmounts).toHaveBeenCalledWith(input)
  })

  it('propagates a registered tax service factory failure instead of calculating locally', async () => {
    const failure = new Error('[internal] tax provider initialization failed')
    const container = createContainer().register('taxCalculationService', asFunction(() => {
      throw failure
    }))

    await expect(
      calculatePriceUnitAmounts(container, { amount: 100, mode: 'net', taxRate: 23, ...scope }),
    ).rejects.toBe(failure)
  })

  it('propagates a missing dependency of a registered tax service instead of calculating locally', async () => {
    const container = createContainer().register('taxCalculationService', asFunction(
      ({ missingTaxDependency }: { missingTaxDependency: unknown }) => missingTaxDependency,
    ))

    await expect(
      calculatePriceUnitAmounts(container, { amount: 100, mode: 'net', taxRate: 23, ...scope }),
    ).rejects.toThrow("Could not resolve 'missingTaxDependency'")
  })

  it('calculates locally when the sales module is disabled', async () => {
    await expect(
      calculatePriceUnitAmounts(containerWithoutSales, { amount: 100, mode: 'net', taxRate: 23, taxRateId: null, ...scope }),
    ).resolves.toEqual({
      netAmount: 100,
      netAmountExact: '100',
      grossAmount: 123,
      grossAmountExact: '123',
      taxAmount: 23,
      taxAmountExact: '23',
      taxRate: 23,
    })
  })

  it('keeps exact amounts at the configured precision when the sales module is disabled', async () => {
    const result = await calculatePriceUnitAmounts(containerWithoutSales, {
      amount: 1,
      amountExact: '1',
      amountDecimalPlaces: 18,
      mode: 'gross',
      taxRate: 23,
      taxRateId: null,
      ...scope,
    })
    expect(result.grossAmountExact).toBe('1')
    expect(result.netAmountExact).toBe('0.813008130081300813')
  })

  it('rejects a tax class with a translated 400 when the sales module is disabled', async () => {
    await expect(
      calculatePriceUnitAmounts(containerWithoutSales, {
        amount: 100,
        mode: 'net',
        taxRateId: '55555555-5555-4555-8555-555555555555',
        ...scope,
      }),
    ).rejects.toMatchObject({
      status: 400,
      body: { error: 'catalog.prices.errors.taxClassUnavailable|Tax classes are not available.' },
    })
  })
})
