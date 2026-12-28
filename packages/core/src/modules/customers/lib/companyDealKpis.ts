import type { MoneyInput } from '@open-mercato/shared/lib/money'
import { effectiveDealOutcome } from './dealClosure'
import { isOpenDealStatus, type DealStatusVocabulary } from './dealStatus'
import { normalizeCurrencyCode, sumsByCurrency, type AmountEntry } from './dealsMetrics'

type CompanyDeal = {
  status?: string | null
  closureOutcome?: string | null
  valueAmount?: string | number | null
  valueCurrency?: string | null
}

export type CompanyDealBreakdown = { totals: MoneyInput[]; missingCurrencyCount: number }

export function isActiveCompanyDeal(deal: CompanyDeal, vocabulary: DealStatusVocabulary) {
  return !deal.closureOutcome && isOpenDealStatus(deal.status, vocabulary)
}

function summarizeAmounts(deals: CompanyDeal[]) {
  const entries: AmountEntry[] = []
  let missingCurrencyCount = 0
  for (const deal of deals) {
    if (deal.valueAmount == null) continue
    const currency = normalizeCurrencyCode(deal.valueCurrency)
    if (!/^[A-Z]{3}$/.test(currency)) {
      missingCurrencyCount += 1
      continue
    }
    entries.push({ currency, amount: String(deal.valueAmount) })
  }
  const sums = sumsByCurrency(entries).sort((left, right) => left.currency.localeCompare(right.currency))
  const totals = sums.map(({ currency, totalExact }) => ({ currencyCode: currency, amount: totalExact }))
  const single = sums.length === 1 ? sums[0] : null
  return {
    value: missingCurrencyCount ? null : single?.total ?? null,
    currency: single?.currency ?? null,
    breakdown: { totals, missingCurrencyCount } satisfies CompanyDealBreakdown,
  }
}

export function summarizeCompanyDealKpis(deals: CompanyDeal[], vocabulary: DealStatusVocabulary) {
  const active = deals.filter((deal) => isActiveCompanyDeal(deal, vocabulary))
  const won = deals.filter((deal) => effectiveDealOutcome({
    status: deal.status ?? null,
    closureOutcome: deal.closureOutcome,
  }, vocabulary) === 'won')
  const pipeline = summarizeAmounts(active)
  const lifetime = summarizeAmounts(won)
  const currencies = new Set(deals.map((deal) => normalizeCurrencyCode(deal.valueCurrency)).filter((code) => /^[A-Z]{3}$/.test(code)))
  return {
    activeDealsCount: active.length,
    activeDealsValue: pipeline.value,
    dealCurrency: active.length === 0 && currencies.size === 1 ? [...currencies][0] : pipeline.currency,
    activeDealsBreakdown: pipeline.breakdown,
    completedDealsCount: won.length,
    ltvValue: lifetime.value,
    ltvCurrency: lifetime.currency,
    ltvBreakdown: lifetime.breakdown,
  }
}
