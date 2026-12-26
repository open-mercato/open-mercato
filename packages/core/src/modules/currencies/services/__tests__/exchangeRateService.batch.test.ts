import { describe, it, expect, jest, beforeEach } from '@jest/globals'

const findWithDecryptionMock = jest.fn(
  async (em: { find: (...args: unknown[]) => unknown }, entity: unknown, where: unknown, options?: unknown) =>
    em.find(entity, where, options),
)

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: Parameters<typeof findWithDecryptionMock>) => findWithDecryptionMock(...args),
}))

import { ExchangeRateService } from '../exchangeRateService'
import { RateFetchingService } from '../rateFetchingService'
import { ExchangeRate } from '../../data/entities'
import { createMockEntityManager, createMockProvider, createTestExchangeRate } from './rateFetchingService.setup'

const tenantId = 'test-tenant'
const orgA = 'org-a'
const orgB = 'org-b'
const orgC = 'org-c'
const requestDate = new Date('2024-03-10T14:30:00Z')

function day(iso: string): Date {
  return new Date(`${iso}T00:00:00.000Z`)
}

function exchangeRateFinds(em: { find: jest.Mock }): number {
  return em.find.mock.calls.filter(([entity]) => entity === ExchangeRate).length
}

function buildService(existingRates: ExchangeRate[]) {
  const { em } = createMockEntityManager({ existingRates })
  const service = new ExchangeRateService(em, new RateFetchingService(em))
  return { em: em as unknown as { find: jest.Mock }, service }
}

describe('ExchangeRateService.getStoredRatesForOrganizations', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it.each([true, false])('orders daily quotes consistently and excludes other publication days (reversed %s)', async (reverse) => {
    const pair = { fromCurrencyCode: 'EUR', toCurrencyCode: 'USD' }
    const scope = { tenantId, organizationId: orgA }
    const quote = (source: string, time: string) => createTestExchangeRate({
      ...scope, ...pair, source, date: new Date('2024-03-31T' + time + ':00Z'),
    })
    const latest = quote('Raiffeisen Bank Polska', '13:45')
    const manual = quote('manual', '00:00')
    const bank = quote('NBP', '11:00')
    const rows = [
      latest, bank, manual, quote('manual', '12:00'), quote('Raiffeisen Bank Polska', '06:00'), quote('NBP', '22:00'),
    ]
    const { service } = buildService(reverse ? rows.reverse() : rows)
    const date = day('2024-03-31')
    const direct = await service.getRate({ ...pair, scope, date, options: { maxDaysBack: 0, autoFetch: false } })
    const batch = await service.getStoredRatesForOrganizations({
      tenantId, date, maxDaysBack: 0, requests: [{ organizationId: orgA, pairs: [pair] }],
    })
    expect(direct.rates).toEqual([manual, bank, latest])
    expect(batch.get(orgA)?.get('EUR/USD')).toEqual(direct)
  })

  it('resolves every organization with its own stored rates and never borrows another organization\'s rate', async () => {
    const { service } = buildService([
      createTestExchangeRate({ organizationId: orgA, tenantId, fromCurrencyCode: 'EUR', toCurrencyCode: 'USD', rate: '1.10', date: day('2024-03-10') }),
      createTestExchangeRate({ organizationId: orgB, tenantId, fromCurrencyCode: 'EUR', toCurrencyCode: 'USD', rate: '1.20', date: day('2024-03-08') }),
    ])

    const result = await service.getStoredRatesForOrganizations({
      tenantId,
      date: requestDate,
      maxDaysBack: 60,
      requests: [
        { organizationId: orgA, pairs: [{ fromCurrencyCode: 'EUR', toCurrencyCode: 'USD' }, { fromCurrencyCode: 'GBP', toCurrencyCode: 'USD' }] },
        { organizationId: orgB, pairs: [{ fromCurrencyCode: 'EUR', toCurrencyCode: 'USD' }] },
        { organizationId: orgC, pairs: [{ fromCurrencyCode: 'EUR', toCurrencyCode: 'USD' }] },
      ],
    })

    expect(result.get(orgA)?.get('EUR/USD')?.rates.map((rate) => rate.rate)).toEqual(['1.10'])
    expect(result.get(orgA)?.get('EUR/USD')?.actualDate).toEqual(day('2024-03-10'))
    expect(result.get(orgA)?.get('GBP/USD')?.rates).toEqual([])
    expect(result.get(orgA)?.get('GBP/USD')?.actualDate).toBeNull()
    expect(result.get(orgB)?.get('EUR/USD')?.rates.map((rate) => rate.rate)).toEqual(['1.20'])
    expect(result.get(orgB)?.get('EUR/USD')?.actualDate).toEqual(day('2024-03-08'))
    expect(result.get(orgC)?.get('EUR/USD')?.rates).toEqual([])
    expect(result.get(orgC)?.get('EUR/USD')?.actualDate).toBeNull()
  })

  it('matches getRate: the most recent stored day inside the window wins, older and out-of-window days are ignored', async () => {
    const rows = [
      createTestExchangeRate({ organizationId: orgA, tenantId, fromCurrencyCode: 'EUR', toCurrencyCode: 'USD', rate: '1.05', date: day('2024-03-01'), source: 'OLD' }),
      createTestExchangeRate({ organizationId: orgA, tenantId, fromCurrencyCode: 'EUR', toCurrencyCode: 'USD', rate: '1.11', date: day('2024-03-07'), source: 'P1' }),
      createTestExchangeRate({ organizationId: orgA, tenantId, fromCurrencyCode: 'EUR', toCurrencyCode: 'USD', rate: '1.12', date: day('2024-03-07'), source: 'P2' }),
      createTestExchangeRate({ organizationId: orgA, tenantId, fromCurrencyCode: 'EUR', toCurrencyCode: 'USD', rate: '9.99', date: new Date('2024-03-09T10:15:00Z'), source: 'MINUTE' }),
      createTestExchangeRate({ organizationId: orgB, tenantId, fromCurrencyCode: 'EUR', toCurrencyCode: 'USD', rate: '1.30', date: day('2024-01-01') }),
    ]
    const { service } = buildService(rows)

    const batched = await service.getStoredRatesForOrganizations({
      tenantId,
      date: requestDate,
      maxDaysBack: 30,
      requests: [
        { organizationId: orgA, pairs: [{ fromCurrencyCode: 'eur', toCurrencyCode: 'usd' }] },
        { organizationId: orgB, pairs: [{ fromCurrencyCode: 'EUR', toCurrencyCode: 'USD' }] },
      ],
    })

    for (const organizationId of [orgA, orgB]) {
      const single = await service.getRate({
        fromCurrencyCode: 'EUR',
        toCurrencyCode: 'USD',
        date: requestDate,
        scope: { tenantId, organizationId },
        options: { maxDaysBack: 30, autoFetch: false },
      })
      const fromBatch = batched.get(organizationId)?.get('EUR/USD')
      expect(fromBatch?.actualDate).toEqual(single.actualDate)
      expect(fromBatch?.rates.map((rate) => rate.rate).sort()).toEqual(single.rates.map((rate) => rate.rate).sort())
    }
    expect(batched.get(orgA)?.get('EUR/USD')?.rates.map((rate) => rate.rate).sort()).toEqual(['1.11', '1.12'])
    expect(batched.get(orgB)?.get('EUR/USD')?.rates).toEqual([])
  })

  it('reads all organizations, pairs and days in one statement where per-organization getRates needs one per day', async () => {
    const organizations = [orgA, orgB, orgC]
    const maxDaysBack = 60

    const serial = buildService([])
    for (const organizationId of organizations) {
      await serial.service.getRates({
        pairs: [{ fromCurrencyCode: 'EUR', toCurrencyCode: 'USD' }],
        date: requestDate,
        scope: { tenantId, organizationId },
        options: { maxDaysBack, autoFetch: false },
      })
    }
    expect(exchangeRateFinds(serial.em)).toBe(organizations.length * (maxDaysBack + 1))

    const batched = buildService([])
    const result = await batched.service.getStoredRatesForOrganizations({
      tenantId,
      date: requestDate,
      maxDaysBack,
      requests: organizations.map((organizationId) => ({
        organizationId,
        pairs: [{ fromCurrencyCode: 'EUR', toCurrencyCode: 'USD' }],
      })),
    })
    expect(exchangeRateFinds(batched.em)).toBe(1)
    for (const organizationId of organizations) {
      expect(result.get(organizationId)?.get('EUR/USD')?.rates).toEqual([])
    }
  })

  it('scopes the single statement to the tenant, the requested organizations and stored active rows', async () => {
    const { em, service } = buildService([])

    await service.getStoredRatesForOrganizations({
      tenantId,
      date: requestDate,
      maxDaysBack: 2,
      requests: [{ organizationId: orgA, pairs: [{ fromCurrencyCode: 'EUR', toCurrencyCode: 'USD' }] }],
    })

    const [, filter] = em.find.mock.calls[0] as [unknown, Record<string, unknown>]
    expect(filter).toMatchObject({
      tenantId,
      organizationId: { $in: [orgA] },
      fromCurrencyCode: { $in: ['EUR'] },
      toCurrencyCode: { $in: ['USD'] },
      deletedAt: null,
      isActive: true,
    })
    expect(filter.$or).toEqual([
      { date: { $in: [day('2024-03-10'), day('2024-03-09'), day('2024-03-08')] } },
      { source: { $in: ['NBP', 'Raiffeisen Bank Polska'] }, date: {
        $gte: new Date('2024-03-07T23:00:00Z'), $lt: new Date('2024-03-10T23:00:00Z'),
      } },
    ])
  })

  it('reads through the decryption-aware helper, bound to the tenant and to no single organization', async () => {
    const { em, service } = buildService([])

    await service.getStoredRatesForOrganizations({
      tenantId,
      date: requestDate,
      maxDaysBack: 2,
      requests: [
        { organizationId: orgA, pairs: [{ fromCurrencyCode: 'EUR', toCurrencyCode: 'USD' }] },
        { organizationId: orgB, pairs: [{ fromCurrencyCode: 'EUR', toCurrencyCode: 'USD' }] },
      ],
    })

    expect(findWithDecryptionMock).toHaveBeenCalledTimes(1)
    const [calledEm, entity, where, , scope] = findWithDecryptionMock.mock.calls[0] as unknown as [
      unknown, unknown, Record<string, unknown>, unknown, unknown,
    ]
    expect(calledEm).toBe(em)
    expect(entity).toBe(ExchangeRate)
    expect(where).toMatchObject({ tenantId, organizationId: { $in: [orgA, orgB] } })
    expect(scope).toEqual({ tenantId, organizationId: null })
  })

  it('does not query when nothing is requested', async () => {
    const { em, service } = buildService([])

    const result = await service.getStoredRatesForOrganizations({ tenantId, date: requestDate, requests: [] })

    expect(result.size).toBe(0)
    expect(em.find).not.toHaveBeenCalled()
  })

  describe('per-organization equivalence with getRates and its rate selection (#9411)', () => {
    const exactDay = (offset: number) => new Date(day('2024-03-10').getTime() - offset * 24 * 60 * 60 * 1000)
    const rows = () => [
      createTestExchangeRate({ organizationId: orgA, tenantId, fromCurrencyCode: 'EUR', toCurrencyCode: 'USD', rate: '1.10', date: exactDay(1), source: 'ECB', type: 'average' }),
      createTestExchangeRate({ organizationId: orgA, tenantId, fromCurrencyCode: 'EUR', toCurrencyCode: 'USD', rate: '1.50', date: exactDay(0), source: 'nbp_average', type: 'average', externalReference: '011/A/NBP/2024' }),
      createTestExchangeRate({ organizationId: orgB, tenantId, fromCurrencyCode: 'EUR', toCurrencyCode: 'USD', rate: '1.40', date: exactDay(0), source: 'nbp_average', type: 'average', externalReference: null }),
      createTestExchangeRate({ organizationId: orgB, tenantId, fromCurrencyCode: 'EUR', toCurrencyCode: 'USD', rate: '1.30', date: exactDay(2), source: 'nbp_average', type: 'average', externalReference: '010/A/NBP/2024' }),
      createTestExchangeRate({ organizationId: orgB, tenantId, fromCurrencyCode: 'EUR', toCurrencyCode: 'USD', rate: '1.25', date: exactDay(0), source: 'ECB', type: 'buy' }),
      createTestExchangeRate({ organizationId: orgB, tenantId, fromCurrencyCode: 'GBP', toCurrencyCode: 'USD', rate: '1.70', date: exactDay(3), source: 'ECB', type: 'sell' }),
    ]
    const pairs = [
      { fromCurrencyCode: 'EUR', toCurrencyCode: 'USD' },
      { fromCurrencyCode: 'GBP', toCurrencyCode: 'USD' },
      { fromCurrencyCode: 'EURO', toCurrencyCode: 'USD' },
      { fromCurrencyCode: 'USD', toCurrencyCode: 'USD' },
    ]

    function buildSelectionService() {
      const { em } = createMockEntityManager({ existingRates: rows() })
      const fetching = new RateFetchingService(em)
      fetching.registerProvider(createMockProvider({ source: 'ECB' }))
      fetching.registerProvider(createMockProvider({ source: 'nbp_average', selectionMode: 'explicit' }))
      return new ExchangeRateService(em, fetching)
    }

    function summarize(result: { rates: Array<{ rate: string }>; actualDate: Date | null; error?: Error } | undefined) {
      return {
        rates: (result?.rates ?? []).map((rate) => rate.rate).sort(),
        actualDate: result?.actualDate ?? null,
        error: result?.error?.message ?? null,
      }
    }

    it.each([
      ['the default selection', {}],
      ['an explicit provider and rate type', { provider: 'nbp_average', rateType: 'average' as const }],
      ['a rate type alone', { rateType: 'buy' as const }],
    ])('returns what per-organization getRates returns for %s', async (_label, selection) => {
      const service = buildSelectionService()
      const batched = await service.getStoredRatesForOrganizations({
        tenantId,
        date: requestDate,
        maxDaysBack: 5,
        ...selection,
        requests: [orgA, orgB].map((organizationId) => ({ organizationId, pairs })),
      })

      for (const organizationId of [orgA, orgB]) {
        const single = await service.getRates({
          pairs,
          date: requestDate,
          scope: { tenantId, organizationId },
          options: { maxDaysBack: 5, autoFetch: false, ...selection },
        })
        for (const key of single.keys()) {
          expect({ organizationId, key, ...summarize(batched.get(organizationId)?.get(key)) })
            .toEqual({ organizationId, key, ...summarize(single.get(key)) })
        }
      }
    })

    it('skips explicit-provider rows by default and requires a publication reference for NBP average', async () => {
      const service = buildSelectionService()
      const byDefault = await service.getStoredRatesForOrganizations({
        tenantId, date: requestDate, maxDaysBack: 5,
        requests: [orgA, orgB].map((organizationId) => ({ organizationId, pairs: [pairs[0]] })),
      })
      expect(summarize(byDefault.get(orgA)?.get('EUR/USD'))).toEqual({ rates: ['1.10'], actualDate: exactDay(1), error: null })
      expect(summarize(byDefault.get(orgB)?.get('EUR/USD'))).toEqual({ rates: ['1.25'], actualDate: exactDay(0), error: null })

      const nbp = await service.getStoredRatesForOrganizations({
        tenantId, date: requestDate, maxDaysBack: 5, provider: 'nbp_average', rateType: 'average',
        requests: [orgA, orgB].map((organizationId) => ({ organizationId, pairs: [pairs[0]] })),
      })
      expect(summarize(nbp.get(orgA)?.get('EUR/USD'))).toEqual({ rates: ['1.50'], actualDate: exactDay(0), error: null })
      expect(summarize(nbp.get(orgB)?.get('EUR/USD'))).toEqual({ rates: ['1.30'], actualDate: exactDay(2), error: null })
    })

    it('rejects selection options exactly like getRate', async () => {
      const service = buildSelectionService()
      await expect(service.getStoredRatesForOrganizations({
        tenantId, date: requestDate, provider: 'unknown', requests: [{ organizationId: orgA, pairs: [pairs[0]] }],
      })).rejects.toThrow('[internal] provider must name a registered rate provider')
    })
  })
})
