import { RAIFFEISEN_SOURCE } from './publicationDay'
import { RateProvider, RateProviderResult, invertProviderRate, toProviderRate } from './base'
import { fromZonedTime } from 'date-fns-tz/fromZonedTime'
import { fetchWithTimeout, resolveTimeoutMs } from '@open-mercato/shared/lib/http/fetchWithTimeout'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('currencies').child({ component: 'raiffeisen' })

const DEFAULT_RATE_FETCH_TIMEOUT_MS = 15_000

function resolveRateFetchTimeoutMs(): number {
  const raw = process.env.CURRENCY_RATE_FETCH_TIMEOUT_MS
  const parsed = raw ? Number.parseInt(raw, 10) : undefined
  return resolveTimeoutMs(parsed, DEFAULT_RATE_FETCH_TIMEOUT_MS)
}

interface RaiffeisenResponse {
  date: string
  rates: Record<
    string,
    Array<{
      code: string
      units: number
      buy: string
      sell: string
      spread: string
      date: string
      time: string
    }>
  >
  range: {
    minRateDate: string
    maxRateDate: string
  }
}

// 
export class RaiffeisenPolandProvider implements RateProvider {
  readonly name = 'Raiffeisen Bank Polska'
  readonly source = RAIFFEISEN_SOURCE
  readonly providerBaseCurrency = 'PLN'

  private readonly baseUrl = 'https://www.rbinternational.com.pl/rest/rates/'

  isAvailable(): boolean {
    return true
  }

  async fetchRates(
    date: Date,
    scope: { tenantId: string; organizationId: string },
    availableCurrencies: Set<string>
  ): Promise<RateProviderResult[]> {
    // Check if PLN is available (required as base currency for Raiffeisen)
    if (!availableCurrencies.has(this.providerBaseCurrency)) {
      logger.debug('Skipping: PLN not found in available currencies')
      return []
    }

    const dateStr = this.formatDate(date)
    const url = `${this.baseUrl}?type=kursywalut&range=all&date=${dateStr}`

    try {
      const response = await fetchWithTimeout(url, { timeoutMs: resolveRateFetchTimeoutMs() })

      if (!response.ok) {
        if (response.status === 404) {
          logger.debug('No data available', { date: dateStr })
          return []
        }
        throw new Error(
          `Raiffeisen API error: ${response.status} ${response.statusText}`
        )
      }

      const data: RaiffeisenResponse = await response.json()

      if (!data.rates || Object.keys(data.rates).length === 0) {
        return []
      }

      // Get FIRST time slot (opening rates)
      const times = Object.keys(data.rates).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      const firstTime = times[0]
      const rates = data.rates[firstTime]

      const results: RateProviderResult[] = []
      
      // Extract time from first rate entry (all rates in same time slot have same time)
      const firstRate = rates[0]
      if (!firstRate) {
        logger.debug('No rates available in time slot', { timeSlot: firstTime })
        return []
      }

      // Combine date + time and parse as Europe/Warsaw timezone
      const rateDate = fromZonedTime(
        `${data.date} ${firstRate.time}`,
        'Europe/Warsaw'
      )

      for (const rateData of rates) {
        // Raiffeisen rates are from bank's perspective:
        // - SELL: bank sells XXX for PLN → 1 XXX = sell PLN
        // - BUY: bank buys XXX for PLN → 1 XXX = buy PLN
        
        // Rate 1: PLN → XXX (inverse of SELL) - this is when bank SELLS foreign currency
        // If sell = 4.5 (1 EUR costs 4.5 PLN), then 1 PLN = 1/4.5 EUR
        const sellRate = invertProviderRate(rateData.sell)
        const buyRate = toProviderRate(rateData.buy)
        if (sellRate === null || buyRate === null) {
          logger.warn('Skipping unusable rate', { code: rateData.code, sell: rateData.sell, buy: rateData.buy })
          continue
        }
        results.push({
          fromCurrencyCode: this.providerBaseCurrency,
          toCurrencyCode: rateData.code,
          rate: sellRate,
          source: this.source,
          date: rateDate,
          type: 'sell', // Bank sells foreign currency (from their perspective)
        })

        // Rate 2: XXX → PLN (using BUY) - this is when bank BUYS foreign currency
        // If buy = 4.3 (1 EUR gives 4.3 PLN), then 1 EUR = 4.3 PLN
        results.push({
          fromCurrencyCode: rateData.code,
          toCurrencyCode: this.providerBaseCurrency,
          rate: buyRate,
          source: this.source,
          date: rateDate,
          type: 'buy', // Bank buys foreign currency (from their perspective)
        })
      }

      logger.info('Fetched rates', { count: results.length, date: dateStr, time: firstRate.time, rateDate: rateDate.toISOString() })
      return results
    } catch (err: any) {
      logger.error('Fetch error', { date: dateStr, err })
      throw new Error(`Failed to fetch Raiffeisen rates: ${err.message}`)
    }
  }

  private formatDate(date: Date): string {
    return date.toISOString().split('T')[0] // YYYY-MM-DD
  }
}
