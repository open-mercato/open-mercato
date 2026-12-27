import type { EntityManager } from '@mikro-orm/core'
import type { FilterQuery } from '@mikro-orm/core'
import type { EntityManager as PostgreSqlEntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { ExchangeRate } from '../data/entities'
import { RateFetchingService } from './rateFetchingService'
import { latestPublications, publicationDay, publicationDayFilter } from './providers/publicationDay'
import type { RateType } from './providers/base'
import { NBP_AVERAGE_PROVIDER_SOURCE } from './providers/nbpAverage'

export interface RateSelectionOptions {
  maxDaysBack?: number
  autoFetch?: boolean
  provider?: string
  rateType?: RateType
}

export interface GetRateParams {
  fromCurrencyCode: string
  toCurrencyCode: string
  date: Date
  scope: { tenantId: string; organizationId: string }
  options?: RateSelectionOptions
}

export interface GetRatesParams {
  pairs: Array<{ fromCurrencyCode: string; toCurrencyCode: string }>
  date: Date
  scope: { tenantId: string; organizationId: string }
  options?: RateSelectionOptions
}

export interface GetStoredRatesForOrganizationsParams {
  tenantId: string
  requests: Array<{
    organizationId: string
    pairs: Array<{ fromCurrencyCode: string; toCurrencyCode: string }>
  }>
  date: Date
  maxDaysBack?: number
  provider?: string
  rateType?: RateType
}

export interface RateResult {
  rates: ExchangeRate[]
  fromCurrencyCode: string
  toCurrencyCode: string
  requestedDate: Date
  actualDate: Date | null
  error?: Error // Present when the operation failed
}

export class ExchangeRateService {
  constructor(
    private readonly em: EntityManager,
    private readonly rateFetchingService: RateFetchingService
  ) {}

  /**
   * Get exchange rates for a currency pair on a specific date
   * Returns all rates from different providers (exact matches only)
   * If not found, fetches from providers and tries previous days recursively
   * 
   * Note: maxDaysBack means the service will check the requested date plus up to
   * maxDaysBack previous days (total checks = maxDaysBack + 1)
   */
  async getRate(params: GetRateParams): Promise<RateResult> {
    const { fromCurrencyCode, toCurrencyCode, date, scope, options } = params
    this.validateDate(date)
    const fromCode = fromCurrencyCode.toUpperCase().trim()
    const toCode = toCurrencyCode.toUpperCase().trim()
    this.validateCurrencyCodes(fromCode, toCode)
    const selection = this.normalizeOptions(options)

    const result = await this.findRateWithFallback(
      fromCode,
      toCode,
      date,
      scope,
      selection,
    )

    return result
  }

  /**
   * Get multiple exchange rates at once (batch operation)
   * Errors are captured in the result's error field rather than thrown
   */
  async getRates(params: GetRatesParams): Promise<Map<string, RateResult>> {
    const { pairs, date, scope, options } = params
    const results = new Map<string, RateResult>()

    // Process each pair
    for (const pair of pairs) {
      const key = `${pair.fromCurrencyCode}/${pair.toCurrencyCode}`
      try {
        const result = await this.getRate({
          fromCurrencyCode: pair.fromCurrencyCode,
          toCurrencyCode: pair.toCurrencyCode,
          date,
          scope,
          options,
        })
        results.set(key, result)
      } catch (err) {
        // Capture error in result
        const error = err instanceof Error ? err : new Error(String(err))
        results.set(key, {
          rates: [],
          fromCurrencyCode: pair.fromCurrencyCode,
          toCurrencyCode: pair.toCurrencyCode,
          requestedDate: date,
          actualDate: null,
          error,
        })
      }
    }

    return results
  }

  /**
   * Batched, read-only counterpart of `getRates` with `autoFetch: false` for several
   * organizations at once. Every organization resolves each pair from its own stored rates
   * only — the most recent day between `date` and `maxDaysBack` days earlier (default 30),
   * matched on the same publication day and with the same `provider` / `rateType` selection as
   * `getRate` — so a rate stored in one organization is never used for another. All organizations, pairs and days are read in one statement,
   * decrypted bound to the tenant only: each row keeps its own organization's key scope.
   *
   * Returns organizationId → `FROM/TO` → result; a pair without a stored rate has
   * `rates: []` and `actualDate: null`.
   */
  async getStoredRatesForOrganizations(
    params: GetStoredRatesForOrganizationsParams,
  ): Promise<Map<string, Map<string, RateResult>>> {
    const { tenantId, requests, date } = params
    this.validateDate(date)
    const selection = this.normalizeOptions({
      maxDaysBack: params.maxDaysBack,
      autoFetch: false,
      provider: params.provider,
      rateType: params.rateType,
    })
    const { maxDaysBack } = selection

    const requested = new Map<string, Map<string, { fromCode: string; toCode: string; error?: Error }>>()
    const fromCodes = new Set<string>()
    const toCodes = new Set<string>()
    for (const { organizationId, pairs } of requests) {
      const organizationPairs = requested.get(organizationId) ?? new Map<string, { fromCode: string; toCode: string; error?: Error }>()
      for (const pair of pairs) {
        const fromCode = pair.fromCurrencyCode.toUpperCase().trim()
        const toCode = pair.toCurrencyCode.toUpperCase().trim()
        try {
          this.validateCurrencyCodes(fromCode, toCode)
        } catch (err) {
          organizationPairs.set(`${fromCode}/${toCode}`, {
            fromCode,
            toCode,
            error: err instanceof Error ? err : new Error(String(err)),
          })
          continue
        }
        organizationPairs.set(`${fromCode}/${toCode}`, { fromCode, toCode })
        fromCodes.add(fromCode)
        toCodes.add(toCode)
      }
      requested.set(organizationId, organizationPairs)
    }

    const days = Array.from({ length: maxDaysBack + 1 }, (_, offset) => this.subtractDays(date, offset))
    const where: FilterQuery<ExchangeRate> = {
      tenantId,
      organizationId: { $in: Array.from(requested.keys()) },
      fromCurrencyCode: { $in: Array.from(fromCodes) },
      toCurrencyCode: { $in: Array.from(toCodes) },
      ...publicationDayFilter(days, selection.provider),
      deletedAt: null,
      isActive: true,
      ...this.rateSelectionFilter(selection),
    }
    const rows = fromCodes.size === 0
      ? []
      : this.keepSelectedRates(
        await findWithDecryption(
          this.em as PostgreSqlEntityManager,
          ExchangeRate,
          where,
          undefined,
          { tenantId, organizationId: null },
        ),
        selection,
      )

    const latestByKey = new Map<string, { day: number; rates: ExchangeRate[] }>()
    for (const row of rows) {
      const key = `${row.organizationId}|${row.fromCurrencyCode}/${row.toCurrencyCode}`
      const day = publicationDay(row)
      const current = latestByKey.get(key)
      if (!current || day > current.day) {
        latestByKey.set(key, { day, rates: [row] })
      } else if (day === current.day) {
        current.rates.push(row)
      }
    }

    const results = new Map<string, Map<string, RateResult>>()
    for (const [organizationId, organizationPairs] of requested) {
      const organizationResults = new Map<string, RateResult>()
      for (const [pairKey, { fromCode, toCode, error }] of organizationPairs) {
        const latest = error ? undefined : latestByKey.get(`${organizationId}|${pairKey}`)
        organizationResults.set(pairKey, {
          rates: latest ? latestPublications(latest.rates) : [],
          fromCurrencyCode: fromCode,
          toCurrencyCode: toCode,
          requestedDate: date,
          actualDate: latest ? new Date(latest.day) : null,
          ...(error ? { error } : {}),
        })
      }
      results.set(organizationId, organizationResults)
    }
    return results
  }

  /**
   * Recursively find exchange rate, trying to fetch if not found
   * Goes back day by day up to maxDaysBack
   */
  private async findRateWithFallback(
    fromCode: string,
    toCode: string,
    date: Date,
    scope: { tenantId: string; organizationId: string },
    selection: Required<Pick<RateSelectionOptions, 'maxDaysBack' | 'autoFetch'>> & Pick<RateSelectionOptions, 'provider' | 'rateType'>,
    daysBack: number = 0
  ): Promise<RateResult> {
    // Stop if we've gone back too far
    if (daysBack > selection.maxDaysBack) {
      return {
        rates: [],
        fromCurrencyCode: fromCode,
        toCurrencyCode: toCode,
        requestedDate: date,
        actualDate: null,
      }
    }

    // Calculate the date we're checking
    const checkDate = this.subtractDays(date, daysBack)
    const normalizedDate = this.normalizeDate(checkDate)

    // Try to find existing rates in the database
    const existingRates = await this.findExactRates(
      fromCode,
      toCode,
      normalizedDate,
      scope,
      selection,
    )

    // If found, return them
    if (existingRates.length > 0) {
      return {
        rates: existingRates,
        fromCurrencyCode: fromCode,
        toCurrencyCode: toCode,
        requestedDate: date,
        actualDate: normalizedDate,
      }
    }

    // If not found and autoFetch is enabled, try fetching
    if (selection.autoFetch) {
      const fetchResult = selection.provider
        ? await this.rateFetchingService.fetchRatesForDate(normalizedDate, scope, { providers: [selection.provider] })
        : await this.rateFetchingService.fetchRatesForDate(normalizedDate, scope)

      // If fetch was successful, try to find the rates again
      if (fetchResult.totalFetched > 0) {
        const fetchedRates = await this.findExactRates(
          fromCode,
          toCode,
          normalizedDate,
          scope,
          selection,
        )

        if (fetchedRates.length > 0) {
          return {
            rates: fetchedRates,
            fromCurrencyCode: fromCode,
            toCurrencyCode: toCode,
            requestedDate: date,
            actualDate: normalizedDate,
          }
        }
      }
    }

    // Not found, try the previous day
    return this.findRateWithFallback(
      fromCode,
      toCode,
      date,
      scope,
      selection,
      daysBack + 1
    )
  }

  /**
   * Find exact matching rates in the database
   * Returns all rates from different providers for the same pair and date
   */
  private async findExactRates(
    fromCode: string,
    toCode: string,
    date: Date,
    scope: { tenantId: string; organizationId: string },
    selection: Pick<RateSelectionOptions, 'provider' | 'rateType'>,
  ): Promise<ExchangeRate[]> {
    const normalizedDate = this.normalizeDate(date)

    const where: FilterQuery<ExchangeRate> = {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      fromCurrencyCode: fromCode,
      toCurrencyCode: toCode,
      ...publicationDayFilter([normalizedDate], selection.provider),
      deletedAt: null,
      isActive: true,
      ...this.rateSelectionFilter(selection),
    }
    const rates = await findWithDecryption(this.em as PostgreSqlEntityManager, ExchangeRate, where, undefined, scope)
    return latestPublications(this.keepSelectedRates(rates, selection))
  }

  /** Stored-rate predicates for the selected provider and rate type (shared by single-org and batched reads). */
  private rateSelectionFilter(
    selection: Pick<RateSelectionOptions, 'provider' | 'rateType'>,
  ): { source?: string | { $nin: string[] }; type?: RateType } {
    const filter: { source?: string | { $nin: string[] }; type?: RateType } = {}
    if (selection.provider) {
      filter.source = selection.provider
    } else {
      const explicitProviders = this.rateFetchingService.getProviderSources('explicit')
      if (explicitProviders.length > 0) filter.source = { $nin: explicitProviders }
    }
    if (selection.rateType) filter.type = selection.rateType
    return filter
  }

  /** Drops stored rows the selected provider does not accept, such as NBP averages without a publication reference. */
  private keepSelectedRates(
    rates: ExchangeRate[],
    selection: Pick<RateSelectionOptions, 'provider' | 'rateType'>,
  ): ExchangeRate[] {
    return selection.provider === NBP_AVERAGE_PROVIDER_SOURCE
      ? rates.filter((rate) => typeof rate.externalReference === 'string' && rate.externalReference.trim().length > 0)
      : rates
  }

  /**
   * Validate that the date is not in the future
   * Allows today, rejects tomorrow and beyond
   */
  private validateDate(date: Date): void {
    if (!(date instanceof Date) || !Number.isFinite(date.getTime())) {
      throw new Error('[internal] Exchange rate date must be a valid date')
    }
    const now = new Date()
    const normalizedNow = new Date(now)
    normalizedNow.setUTCHours(0, 0, 0, 0)

    const normalizedDate = this.normalizeDate(date)

    if (normalizedDate > normalizedNow) {
      throw new Error('Cannot get exchange rate for a future date')
    }
  }

  /**
   * Normalize date to start of day in UTC
   * Exchange rates are typically stored as daily values
   */
  private normalizeDate(date: Date): Date {
    const normalized = new Date(date)
    normalized.setUTCHours(0, 0, 0, 0)
    return normalized
  }

  /**
   * Subtract days from a date
   */
  private subtractDays(date: Date, days: number): Date {
    const result = this.normalizeDate(date)
    result.setUTCDate(result.getUTCDate() - days)
    return result
  }

  private validateCurrencyCodes(fromCode: string, toCode: string): void {
    if (!/^[A-Z]{3}$/.test(fromCode) || !/^[A-Z]{3}$/.test(toCode)) {
      throw new Error('[internal] Currency codes must be three-letter ISO codes')
    }
    if (fromCode === toCode) throw new Error('Cannot get exchange rate for the same currency')
  }

  private normalizeOptions(
    options: RateSelectionOptions | undefined,
  ): Required<Pick<RateSelectionOptions, 'maxDaysBack' | 'autoFetch'>> & Pick<RateSelectionOptions, 'provider' | 'rateType'> {
    const maxDaysBack = options?.maxDaysBack ?? 30
    if ((options?.provider !== undefined || options?.rateType !== undefined)
      && (!Number.isInteger(maxDaysBack) || maxDaysBack < 0 || maxDaysBack > 366)) {
      throw new Error('[internal] maxDaysBack must be an integer from 0 through 366')
    }
    const autoFetch = options?.autoFetch ?? true
    if (typeof autoFetch !== 'boolean') throw new Error('[internal] autoFetch must be a boolean')

    const provider = options?.provider
    const normalizedProvider = provider === undefined ? undefined : provider.trim()
    if (provider !== undefined && (!normalizedProvider || !this.rateFetchingService.hasProvider(normalizedProvider))) {
      throw new Error('[internal] provider must name a registered rate provider')
    }
    const rateType = options?.rateType
    if (rateType !== undefined && !['buy', 'sell', 'average'].includes(rateType)) {
      throw new Error('[internal] rateType must be buy, sell, or average')
    }
    return { maxDaysBack, autoFetch, provider: normalizedProvider, rateType }
  }
}
