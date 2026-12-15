import type { APIRequestContext, APIResponse } from '@playwright/test'
import { findCurrencyAmountPrecisionError } from '@open-mercato/shared/lib/currencyPrecision'
import { apiRequest } from '../api'
import { createRandomCurrencyFixture, generateUniqueCurrencyCode } from '../currenciesFixtures'

const mockRandomInt = jest.fn<number, [number]>()

jest.mock('node:crypto', () => ({ randomInt: (maximum: number) => mockRandomInt(maximum) }))
jest.mock('@playwright/test', () => ({}))
jest.mock('../api', () => ({ apiRequest: jest.fn() }))

function drawCodes(...codes: string[]) {
  for (const code of codes) {
    for (const letter of code) {
      mockRandomInt.mockReturnValueOnce(letter.charCodeAt(0) - 65)
    }
  }
}

describe('generateUniqueCurrencyCode', () => {
  beforeEach(() => {
    mockRandomInt.mockReset()
    jest.mocked(apiRequest).mockReset()
  })

  it.each([
    ['NAD', 'QAA'],
    ['MYR', 'QAB'],
    ['JPY', 'QAC'],
    ['CLF', 'QAD'],
  ])('skips %s so an 18-decimal fixture is accepted by the payment boundary', (isoCode, fixtureCode) => {
    const amount = '1.123456789012345678'
    expect(findCurrencyAmountPrecisionError({ amount, currencyCode: isoCode, decimalPlaces: 18 })).not.toBeNull()
    drawCodes(isoCode, fixtureCode)

    const code = generateUniqueCurrencyCode()

    expect(code).toBe(fixtureCode)
    expect(findCurrencyAmountPrecisionError({ amount, currencyCode: code, decimalPlaces: 18 })).toBeNull()
  })

  it('still avoids seeded currencies and codes reserved earlier in the worker', () => {
    drawCodes('USD', 'QZA', 'QZA', 'QZB')

    expect(generateUniqueCurrencyCode()).toBe('QZA')
    expect(generateUniqueCurrencyCode()).toBe('QZB')
  })

  it('retries database collisions with a fresh currency that permits the requested precision', async () => {
    const request = {} as APIRequestContext
    const payload = Buffer.from(JSON.stringify({ orgId: 'fixture-org', tenantId: 'fixture-tenant' })).toString('base64url')
    const token = `header.${payload}.signature`
    drawCodes('MYR', 'QBA', 'NAD', 'QBB')
    jest.mocked(apiRequest)
      .mockResolvedValueOnce({ status: () => 409 } as APIResponse)
      .mockResolvedValueOnce({ status: () => 201, json: async () => ({ id: 'fixture-currency' }) } as APIResponse)

    const currency = await createRandomCurrencyFixture(request, token, { name: 'Precision fixture', decimalPlaces: 18 })

    expect(currency).toEqual({ id: 'fixture-currency', code: 'QBB' })
    for (const [index, code] of ['QBA', 'QBB'].entries()) {
      expect(apiRequest).toHaveBeenNthCalledWith(index + 1, request, 'POST', '/api/currencies/currencies', {
        token,
        data: {
          organizationId: 'fixture-org', tenantId: 'fixture-tenant',
          code, name: 'Precision fixture', symbol: null, decimalPlaces: 18,
        },
      })
      expect(findCurrencyAmountPrecisionError({ amount: '1.123456789012345678', currencyCode: code, decimalPlaces: 18 })).toBeNull()
    }
  })
})
