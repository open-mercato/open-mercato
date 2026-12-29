import { asValue, createContainer } from 'awilix'
import type { CurrencyPrecisionLookup, CurrencyPrecisionResolver } from '@open-mercato/shared/lib/currencyPrecision'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { idNamespace, parseAnchorDate, resolveOrderCount, resolveQuoteCount } from '../generator'
import { PERF_PROFILES, type PerfProfileId, type PerfTier } from '../profile'
import { buildPlaceholderRefs } from '../setup'
import type { GeneratorContext, SeedScope } from '../types'

export const TEST_SCOPE: SeedScope = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}

export const OTHER_SCOPE: SeedScope = {
  tenantId: '33333333-3333-4333-8333-333333333333',
  organizationId: '44444444-4444-4444-8444-444444444444',
}

export const TEST_ANCHOR = '2026-12-21'

export function makeTestCurrencyContainer(
  scope: SeedScope,
  decimalPlacesByCode: Readonly<Record<string, number>> = { USD: 2, EUR: 2, PLN: 2 },
): AppContainer {
  const getCurrency = async (lookup: CurrencyPrecisionLookup) => {
    const decimalPlaces = decimalPlacesByCode[lookup.code]
    if (
      lookup.tenantId !== scope.tenantId || lookup.organizationId !== scope.organizationId ||
      decimalPlaces === undefined
    ) return null
    return { code: lookup.code, decimalPlaces, symbol: null }
  }
  const resolver: CurrencyPrecisionResolver = {
    getCurrency,
    getDecimalPlaces: async (lookup) => (await getCurrency(lookup))?.decimalPlaces ?? null,
  }
  return createContainer().register({ currencyPrecisionService: asValue(resolver) })
}

export function makeTestContext(overrides: Partial<{
  profileId: PerfProfileId
  tier: PerfTier
  seed: number
  anchor: string
  scale: number
  scope: SeedScope
  orderCount: number
  quoteCount: number
  owners: string[]
}> = {}): GeneratorContext {
  const profile = PERF_PROFILES[overrides.profileId ?? 'perf-v1']
  const tier = overrides.tier ?? 'XS'
  const seed = overrides.seed ?? 42
  const scale = overrides.scale ?? 0.2
  const scope = overrides.scope ?? TEST_SCOPE
  const orderCount = overrides.orderCount ?? resolveOrderCount(profile, tier, scale)
  const quoteCount = overrides.quoteCount ?? resolveQuoteCount(profile, orderCount)
  const namespace = idNamespace({ profile, seed, scope })
  return {
    profile,
    tier,
    seed,
    anchor: parseAnchorDate(overrides.anchor ?? TEST_ANCHOR),
    scale,
    scope,
    orderCount,
    quoteCount,
    refs: buildPlaceholderRefs(namespace, profile, overrides.owners ?? []),
  }
}
