import { LockMode, type EntityManager } from '@mikro-orm/core'
import type { EntityManager as PgEntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { RateProviderError, type ProviderSelectionMode, type RateProvider, type RateProviderResult, type RateType } from './providers/base'
import { Currency, ExchangeRate } from '../data/entities'
import { lockCurrencyWriteScope as lockBaseCurrencyScope } from '../commands/scope'

export interface FetchResult {
  totalFetched: number
  byProvider: Record<string, { count: number; errors?: string[]; reason?: 'no_pairs' | 'deleted' }>
  errors: string[]
}

export type FetchErrorTranslator = (
  key: string,
  fallback?: string,
  params?: Record<string, string | number>
) => string

export interface FetchOptions {
  providers?: string[]
  forceUpdate?: boolean
  translate?: FetchErrorTranslator
}

const fallbackTranslate: FetchErrorTranslator = (_key, fallback) => fallback ?? _key

type ProviderFetchOutcome =
  | { kind: 'skipped'; providerSource: string; error: string }
  | { kind: 'failed'; providerSource: string; error: string }
  | { kind: 'fetched'; providerSource: string; rates: RateProviderResult[]; missingPairs: boolean }

const exchangeRateKey = (
  fromCurrencyCode: string,
  toCurrencyCode: string,
  date: Date,
  source: string
): string => `${fromCurrencyCode}|${toCurrencyCode}|${date.getTime()}|${source}`

export class RateFetchingService {
  private providers: Map<string, RateProvider>

  constructor(private em: EntityManager) {
    this.providers = new Map()
  }

  /**
   * Register a rate provider
   */
  registerProvider(provider: RateProvider): void {
    this.providers.set(provider.source, provider)
  }

  hasProvider(source: string): boolean {
    return this.providers.has(source)
  }

  getProviderSources(selectionMode?: ProviderSelectionMode): string[] {
    return Array.from(this.providers.values())
      .filter((provider) => !selectionMode || this.selectionMode(provider) === selectionMode)
      .map((provider) => provider.source)
  }

  async fetchRatesForDate(
    date: Date,
    scope: { tenantId: string; organizationId: string },
    options: FetchOptions = {}
  ): Promise<FetchResult> {
    const result: FetchResult = {
      totalFetched: 0,
      byProvider: Object.create(null),
      errors: [],
    }

    const translate = options.translate ?? fallbackTranslate

    // Get existing currencies for validation
    const existingCurrencies = await this.getExistingCurrencies(scope)
    const currencyCodeSet = new Set(existingCurrencies.map((c) => c.code))

    // Determine which providers to use
    const providerList = options.providers?.length
      ? [...options.providers]
      : this.getProviderSources('default')

    // Fetch every provider concurrently: provider calls are independent network I/O,
    // so overlapping them caps total latency at the slowest provider instead of the sum
    // of all provider timeouts. Each provider is isolated in its own try/catch so a
    // single failure never rejects the batch.
    const outcomes = await Promise.all(
      providerList.map((providerSource) =>
        this.fetchFromProvider(providerSource, date, scope, currencyCodeSet, translate)
      )
    )

    // Persist sequentially in provider order: a single EntityManager is not safe for
    // concurrent transactions, and stable ordering keeps DB writes and the byProvider
    // response shape deterministic regardless of which fetch resolved first.
    for (const outcome of outcomes) {
      if (outcome.kind !== 'fetched') {
        result.errors.push(outcome.kind === 'skipped' ? outcome.error : `${outcome.providerSource}: ${outcome.error}`)
        result.byProvider[outcome.providerSource] = { count: 0, errors: [outcome.error] }
        continue
      }

      try {
        const { stored, deleted } = await this.storeRates(this.validateBatch(outcome.rates), scope)
        const noPairs = outcome.missingPairs || (outcome.rates.length > 0 && stored === 0)
        const reason = deleted ? 'deleted' : noPairs ? 'no_pairs' : undefined
        result.byProvider[outcome.providerSource] = { count: stored, ...(reason ? { reason } : {}) }
        result.totalFetched += stored
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        result.errors.push(`${outcome.providerSource}: ${message}`)
        result.byProvider[outcome.providerSource] = { count: 0, errors: [message] }
      }
    }

    return result
  }

  private async fetchFromProvider(
    providerSource: string,
    date: Date,
    scope: { tenantId: string; organizationId: string },
    currencyCodeSet: Set<string>,
    translate: FetchErrorTranslator
  ): Promise<ProviderFetchOutcome> {
    const provider = this.providers.get(providerSource)

    if (!provider) {
      return {
        kind: 'skipped',
        providerSource,
        error: translate(
          'currencies.fetch.error_unknown_provider',
          `Unknown provider: ${providerSource}`,
          { provider: providerSource }
        ),
      }
    }

    if (!provider.isAvailable()) {
      return {
        kind: 'skipped',
        providerSource,
        error: translate(
          'currencies.fetch.error_provider_unavailable',
          `Provider not available: ${providerSource}`,
          { provider: providerSource }
        ),
      }
    }

    try {
      const rates = await provider.fetchRates(date, scope, currencyCodeSet)

      // Filter: only currencies that exist in both directions
      const validRates = rates.filter(
        (r) =>
          currencyCodeSet.has(r.fromCurrencyCode) &&
          currencyCodeSet.has(r.toCurrencyCode)
      )

      const missingPairs = !validRates.length && (
        rates.length > 0 || currencyCodeSet.size < 2 ||
        (provider.providerBaseCurrency !== undefined && !currencyCodeSet.has(provider.providerBaseCurrency))
      )
      return { kind: 'fetched', providerSource, rates: validRates, missingPairs }
    } catch (err) {
      if (err instanceof RateProviderError) {
        return {
          kind: 'failed',
          providerSource,
          error: translate(err.i18nKey, err.message, err.i18nParams),
        }
      }
      const message = err instanceof Error ? err.message : String(err)
      return { kind: 'failed', providerSource, error: message }
    }
  }

  private selectionMode(provider: RateProvider): ProviderSelectionMode {
    return provider.selectionMode ?? 'default'
  }

  private validateBatch(rates: RateProviderResult[]): RateProviderResult[] {
    const deduplicated = new Map<string, RateProviderResult>()
    for (const rate of rates) {
      const key = exchangeRateKey(rate.fromCurrencyCode, rate.toCurrencyCode, rate.date, rate.source)
      const previous = deduplicated.get(key)
      if (!previous) {
        deduplicated.set(key, rate)
        continue
      }

      const previousType: RateType | null = previous.type ?? null
      const type: RateType | null = rate.type ?? null
      const previousReference = previous.externalReference ?? null
      const reference = rate.externalReference ?? null
      if (previousType !== type) {
        throw new Error(`[internal] Conflicting rate types for duplicate exchange rate key: ${key}`)
      }
      if (previous.rate !== rate.rate || previousReference !== reference) {
        throw new Error(`[internal] Conflicting rates for duplicate exchange rate key: ${key}`)
      }
    }
    return Array.from(deduplicated.values())
  }

  /**
   * Currencies whose rates are worth storing. Deliberately not filtered by `isActive`: that flag
   * answers whether a currency may be picked for something new, which says nothing about whether
   * records already denominated in it must stay convertible. Soft delete is what takes a currency
   * out of rate fetching.
   */
  private async getExistingCurrencies(scope: {
    tenantId: string
    organizationId: string
  }): Promise<Currency[]> {
    return this.em.find(Currency, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      deletedAt: null,
    })
  }

  private async storeRates(
    rates: RateProviderResult[],
    scope: { tenantId: string; organizationId: string }
  ): Promise<{ stored: number; deleted: number }> {
    const counts = { stored: 0, deleted: 0 }
    if (rates.length === 0) return counts

    await this.em.transactional(async (em) => {
      // Acquire the scope advisory lock before any ExchangeRate row lock to
      // match currency-command lock order and ensure rates are only persisted
      // for currency codes that are still live after any concurrent rename.
      await lockBaseCurrencyScope(em as unknown as PgEntityManager, scope)
      const liveCurrencies = await findWithDecryption(
        em as unknown as PgEntityManager,
        Currency,
        {
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          deletedAt: null,
        },
        undefined,
        {
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
        },
      )
      const liveCodes = new Set(liveCurrencies.map((currency) => currency.code))
      const liveRates = rates.filter(
        (rate) => liveCodes.has(rate.fromCurrencyCode) && liveCodes.has(rate.toCurrencyCode),
      )
      if (liveRates.length === 0) return

      // Prefetch every existing rate that could match this batch in a single query,
      // then index by composite key so the per-rate loop never hits the database.
      const fromCurrencyCodes = Array.from(new Set(liveRates.map((rate) => rate.fromCurrencyCode)))
      const toCurrencyCodes = Array.from(new Set(liveRates.map((rate) => rate.toCurrencyCode)))
      const sources = Array.from(new Set(liveRates.map((rate) => rate.source)))
      const dates = Array.from(new Set(liveRates.map((rate) => rate.date.getTime()))).map(
        (time) => new Date(time)
      )

      const existingRates = await em.find(ExchangeRate, {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        fromCurrencyCode: { $in: fromCurrencyCodes },
        toCurrencyCode: { $in: toCurrencyCodes },
        date: { $in: dates },
        source: { $in: sources },
      }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true, orderBy: { id: 'asc' } })

      const existingByKey = new Map<string, ExchangeRate>()
      for (const existing of existingRates) {
        existingByKey.set(
          exchangeRateKey(existing.fromCurrencyCode, existing.toCurrencyCode, existing.date, existing.source),
          existing
        )
      }

      const now = new Date()
      for (const rate of liveRates) {
        const key = exchangeRateKey(rate.fromCurrencyCode, rate.toCurrencyCode, rate.date, rate.source)
        const existing = existingByKey.get(key)

        if (existing?.deletedAt) {
          counts.deleted++
          continue
        }
        if (existing) {
          // Update existing rate
          existing.rate = rate.rate
          existing.type = rate.type ?? null
          existing.externalReference = rate.externalReference ?? null
          if (rate.metadata !== undefined) existing.metadata = rate.metadata
          existing.undoLineage = null
          existing.updatedAt = new Date(Math.max(now.getTime(), existing.updatedAt.getTime() + 1))
          em.persist(existing)
        } else {
          // Create new rate
          const newRate = em.create(ExchangeRate, {
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
            fromCurrencyCode: rate.fromCurrencyCode,
            toCurrencyCode: rate.toCurrencyCode,
            rate: rate.rate,
            date: rate.date,
            source: rate.source,
            type: rate.type ?? null,
            externalReference: rate.externalReference ?? null,
            metadata: rate.metadata ?? null,
            isActive: true,
            createdAt: now,
            updatedAt: now,
          })
          em.persist(newRate)
          // Track so duplicate keys within the same batch update in memory instead of double-inserting.
          existingByKey.set(key, newRate)
        }

        counts.stored++
      }

      // Flush all changes at once
      await em.flush()
    })

    return counts
  }
}
