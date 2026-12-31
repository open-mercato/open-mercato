/**
 * @jest-environment jsdom
 */
import { screen, within } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { CompanyKpiBar } from '../CompanyKpiBar'
import polishTranslations from '../../../i18n/pl.json'
import type { CompanyOverview, DealSummary } from '../../formConfig'

const mockVocabulary = { won: ['win', 'won'], lost: ['lost', 'loose'], closed: ['closed'] }
const mockUseDealStatusVocabulary = jest.fn(() => ({
  vocabulary: mockVocabulary, isLoading: false, isError: false,
}))
jest.mock('../../hooks/useDealStatusVocabulary', () => ({
  useDealStatusVocabulary: () => mockUseDealStatusVocabulary(),
}))


// Regression for issue #4667: a deal closed through useDealClosure persists
// `status: 'win'`, but this bar tested for `won` / `lost` / `closed`. Every closed deal
// therefore stayed in ACTIVE DEALS and the LTV fallback read 0 for a tenant that closes
// deals entirely through the supported UI. The assertions below read the tile values
// because KpiCard only renders `comparisonLabel` alongside a trend.

const CLOSED_WON_DEAL: DealSummary = {
  id: 'deal-won',
  title: 'Closed through useDealClosure',
  status: 'win',
  closureOutcome: 'won',
  valueAmount: 4000,
  valueCurrency: 'PLN',
  createdAt: '2026-01-10T10:00:00.000Z',
}

const CLOSED_LOST_DEAL: DealSummary = {
  id: 'deal-lost',
  title: 'Lost through useDealClosure',
  status: 'loose',
  closureOutcome: 'lost',
  valueAmount: 2500,
  valueCurrency: 'PLN',
  createdAt: '2026-01-11T10:00:00.000Z',
}

const AI_CLOSED_WON_DEAL: DealSummary = {
  id: 'deal-ai-won',
  title: 'Closed through customers.update_deal_stage',
  status: 'won',
  valueAmount: 900,
  valueCurrency: 'PLN',
  createdAt: '2026-01-09T10:00:00.000Z',
}

const OPEN_DEAL: DealSummary = {
  id: 'deal-open',
  title: 'Still negotiating',
  status: 'negotiations',
  valueAmount: 1000,
  valueCurrency: 'PLN',
  createdAt: '2026-01-12T10:00:00.000Z',
}

const TENANT_STAGE_DEAL: DealSummary = {
  id: 'deal-tenant-stage',
  title: 'Awaiting legal sign-off',
  status: 'awaiting_legal_signoff',
  valueAmount: 700,
  valueCurrency: 'PLN',
  createdAt: '2026-01-13T10:00:00.000Z',
}

function buildOverview(deals: DealSummary[]): CompanyOverview {
  return {
    company: { id: 'company-1', displayName: 'Acme Corp' },
    profile: null,
    customFields: {},
    tags: [],
    comments: [],
    activities: [],
    interactions: [],
    deals,
    todos: [],
    people: [],
  }
}

function tile(title: string): HTMLElement {
  const card = screen.getByText(title).closest('div.rounded-lg')
  if (!card) throw new Error(`[internal] KPI tile "${title}" is not rendered`)
  return card as HTMLElement
}

const ACTIVE_DEALS = 'ACTIVE DEALS'
const LTV = 'CUSTOMER VALUE (LTV)'

// The tile values below are Intl-formatted, so the locale is pinned explicitly (#5105) instead of
// inheriting the runner's default — CompanyKpiBar formats through the app locale, which
// `renderWithProviders` supplies via I18nProvider.
const EN = 'en-US'

function renderBar(deals: DealSummary[], locale = EN, canViewDeals = true) {
  return renderWithProviders(<CompanyKpiBar data={buildOverview(deals)} canViewDeals={canViewDeals} />, { locale })
}

it('keeps company KPIs visible without showing deal tiles when deal viewing is denied', () => {
  renderBar([OPEN_DEAL, CLOSED_WON_DEAL], EN, false)

  expect(screen.getByText('ACTIVITIES')).toBeVisible()
  expect(screen.getByText('CLIENT SINCE')).toBeVisible()
  expect(screen.queryByText(ACTIVE_DEALS)).not.toBeInTheDocument()
  expect(screen.queryByText(LTV)).not.toBeInTheDocument()
})

beforeEach(() => {
  mockUseDealStatusVocabulary.mockReturnValue({ vocabulary: mockVocabulary, isLoading: false, isError: false })
})

describe('CompanyKpiBar — deal status vocabulary (#4667)', () => {
  it('keeps a win deal out of the active total and counts it as won', () => {
    renderBar([CLOSED_WON_DEAL, OPEN_DEAL])

    expect(within(tile(ACTIVE_DEALS)).getByText('PLN 1,000')).toBeInTheDocument()
    expect(within(tile(ACTIVE_DEALS)).getByText('1 pipeline')).toBeInTheDocument()
    expect(within(tile(LTV)).getByText('PLN 4,000')).toBeInTheDocument()
  })

  it('also recognises the won spelling the AI stage tool persists', () => {
    renderBar([AI_CLOSED_WON_DEAL, OPEN_DEAL])

    expect(within(tile(ACTIVE_DEALS)).getByText('PLN 1,000')).toBeInTheDocument()
    expect(within(tile(LTV)).getByText('PLN 900')).toBeInTheDocument()
  })

  it('leaves the LTV tile empty while every deal is still open', () => {
    renderBar([OPEN_DEAL, TENANT_STAGE_DEAL])

    expect(within(tile(ACTIVE_DEALS)).getByText('PLN 1,700')).toBeInTheDocument()
    expect(within(tile(ACTIVE_DEALS)).getByText('2 pipelines')).toBeInTheDocument()
    expect(within(tile(LTV)).getByText('--')).toBeInTheDocument()
  })

  it('reports an empty active total when both deals were closed through the UI', () => {
    renderBar([CLOSED_WON_DEAL, CLOSED_LOST_DEAL])

    expect(within(tile(ACTIVE_DEALS)).getByText('PLN 0')).toBeInTheDocument()
    expect(within(tile(LTV)).getByText('PLN 4,000')).toBeInTheDocument()
  })

  it.each([
    [1, '1 lejek'],
    [2, '2 lejki'],
    [5, '5 lejków'],
  ])('localizes a pipeline count of %i in Polish', (count, expected) => {
    const deals = Array.from({ length: count }, (_, index) => ({ ...OPEN_DEAL, id: `deal-${index}` }))
    renderWithProviders(<CompanyKpiBar data={buildOverview(deals)} />, { locale: 'pl', dict: polishTranslations })

    expect(within(tile('AKTYWNE SZANSE')).getByText(expected)).toBeInTheDocument()
  })

  it('formats the tile values in the app locale rather than the runtime default', () => {
    renderBar([CLOSED_WON_DEAL, OPEN_DEAL], 'pl-PL')

    expect(within(tile(ACTIVE_DEALS)).getByText(/^1000\s+zł$/)).toBeInTheDocument()
    expect(within(tile(LTV)).getByText(/^4000\s+zł$/)).toBeInTheDocument()
  })

  it('uses configured outcomes for active totals and lifetime value', () => {
    mockUseDealStatusVocabulary.mockReturnValue({
      vocabulary: { won: ['contract_signed'], lost: ['declined'], closed: ['archived'] },
      isLoading: false,
      isError: false,
    })
    renderBar([
      { ...CLOSED_WON_DEAL, status: 'contract_signed' },
      { ...CLOSED_LOST_DEAL, status: 'declined' },
      OPEN_DEAL,
    ])

    expect(within(tile(ACTIVE_DEALS)).getByText('PLN 1,000')).toBeInTheDocument()
    expect(within(tile(LTV)).getByText('PLN 4,000')).toBeInTheDocument()
  })

})


it('renders server KPIs for company-only viewers when the vocabulary request is forbidden', () => {
  mockUseDealStatusVocabulary.mockReturnValue({ vocabulary: mockVocabulary, isLoading: false, isError: true })
  const overview = buildOverview([OPEN_DEAL])
  overview.kpis = {
    activeDealsValue: 1200, activeDealsCount: 1, dealCurrency: 'PLN', ltvValue: 3400, ltvCurrency: 'PLN',
    activityCount: 0, activityTrend: null, clientTenureYears: 2, completedDealsCount: 3,
  }
  renderWithProviders(<CompanyKpiBar data={overview} />, { locale: EN })
  expect(within(tile(ACTIVE_DEALS)).getByText('PLN 1,200')).toBeInTheDocument()
  expect(within(tile(LTV)).getByText('PLN 3,400')).toBeInTheDocument()
  expect(screen.queryByText('Failed to load deal status vocabulary.')).not.toBeInTheDocument()
})

// Regression for issue #8242: a company with no deals showed "PLN 0" whatever the tenant's
// currency, because the bar fell back to a hard-coded PLN when no currency was known.
describe('CompanyKpiBar — deal currency fallback (#8242)', () => {
  it('formats the active total in the currency the API reports when there are no deals', () => {
    const data = buildOverview([])
    data.kpis = {
      activeDealsCount: 0,
      activeDealsValue: null,
      dealCurrency: 'USD',
      activityCount: 0,
      activityTrend: null,
      ltvValue: null,
      completedDealsCount: 0,
      clientTenureYears: null,
    }
    renderWithProviders(<CompanyKpiBar data={data} />, { locale: EN })

    expect(within(tile(ACTIVE_DEALS)).getByText('$0')).toBeInTheDocument()
  })

  it('does not invent a currency when none is known', () => {
    renderBar([])

    expect(within(tile(ACTIVE_DEALS)).getByText('0')).toBeInTheDocument()
    expect(within(tile(ACTIVE_DEALS)).queryByText(/PLN/)).not.toBeInTheDocument()
  })
})

// #8242 re-review: the LTV tile formats the won-deal total, so it must not borrow the active
// deals currency — a GBP win next to an EUR open deal was relabelled EUR without conversion.
describe('CompanyKpiBar — separate active and won currencies (#8242)', () => {
  it('formats each tile in its own currency from the API', () => {
    const data = buildOverview([])
    data.kpis = {
      activeDealsCount: 2,
      activeDealsValue: 1200,
      dealCurrency: 'EUR',
      activityCount: 0,
      activityTrend: null,
      ltvValue: 4000,
      ltvCurrency: 'GBP',
      completedDealsCount: 1,
      clientTenureYears: null,
    }
    renderWithProviders(<CompanyKpiBar data={data} />, { locale: EN })

    expect(within(tile(ACTIVE_DEALS)).getByText('€1,200')).toBeInTheDocument()
    expect(within(tile(LTV)).getByText('£4,000')).toBeInTheDocument()
  })

  it('renders mixed currencies independently, including the fallback when the API omits KPIs', () => {
    renderBar([
      { ...OPEN_DEAL, valueCurrency: 'EUR' },
      { ...OPEN_DEAL, id: 'open-usd', valueCurrency: 'USD', valueAmount: 300 },
      { ...CLOSED_WON_DEAL, valueCurrency: 'GBP' },
      { ...CLOSED_WON_DEAL, id: 'won-eur', valueCurrency: 'EUR', valueAmount: 500 },
    ])
    expect(tile(ACTIVE_DEALS)).toHaveTextContent('€1,000 · $300')
    expect(tile(LTV)).toHaveTextContent('€500 · £4,000')
  })

  it('derives the won-total currency from won deals when the API sends no KPIs', () => {
    renderBar([
      { ...CLOSED_WON_DEAL, valueCurrency: 'GBP' },
      { ...OPEN_DEAL, id: 'deal-open-no-currency', valueCurrency: null },
      { ...OPEN_DEAL, id: 'deal-open-eur', valueCurrency: 'EUR' },
    ])

    expect(within(tile(ACTIVE_DEALS)).getByText('€1,000')).toBeInTheDocument()
    expect(within(tile(ACTIVE_DEALS)).getByText('1 without a currency')).toBeInTheDocument()
    expect(within(tile(LTV)).getByText('£4,000')).toBeInTheDocument()
  })
})

