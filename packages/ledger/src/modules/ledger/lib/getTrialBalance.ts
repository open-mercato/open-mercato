// `getTrialBalance` — the Phase 1 trial balance (zestawienie obrotów i sald)
// for one fiscal period of one organization, for
// `GET /api/ledger/reports/trial-balance`.
//
// Spec: .ai/specs/2026-09-09-general-ledger-account-balances.md, "Phase 1
// reporting pilot" and API Contracts. Rows are account types (summaries) and
// their analytical accounts; every posting is counted once, on its account.
//
// Every check and every figure of one page comes from one REPEATABLE READ,
// read-only snapshot (`runInReportSnapshot`), including the continuation-token
// fingerprint, so a concurrent posting can either be wholly visible to the
// page (and then the fingerprint differs from page one → `report_changed`) or
// wholly invisible (and the page matches page one). The activation gate comes
// first (503 `reporting_not_activated`, ⚠ code not defined by the spec); then
// the spec's order: period (404), future end (422), base currency (422), fiscal year
// (422), go-live (422), continuation (409), chart integrity (503).

import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import type { Money, MoneyInput } from '@open-mercato/shared/lib/money'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { FiscalPeriod, LedgerAccount, LedgerAccountType } from '../data/entities'
import {
  computeAccountFigures,
  loadAccountTurnovers,
  loadJournalTotals,
  readFirstPostingDate,
  readSnapshotUtcDay,
  resolveReportCurrency,
  serializeReportMoney,
  runInReportSnapshot,
  type BalanceScope,
} from './accountBalances'
import { issueReportToken, readScopeFingerprint, verifyReportToken } from './reportContinuationToken'
import { readScopeState } from './scopeState'
import { resolveReportBaseCurrency } from './baseCurrencyFence'
import {
  assembleTrialBalanceRows,
  isChartConsistent,
  isGoLiveReportable,
  isZeroSum,
  resolveFiscalYear,
  type TrialBalanceRow,
  type TrialBalanceTotals,
} from './trialBalanceRules'

export type TrialBalanceDto = {
  periodId: string
  periodStart: string
  periodEnd: string
  fiscalYearStart: string
  fiscalYearEnd: string
  goLiveDate: string
  currencyId: string
  reportVersion: string
  zeroSumCheck: boolean
  totals: TrialBalanceTotals<MoneyInput>
  rows: TrialBalanceRow<MoneyInput>[]
  page: number
  pageSize: number
  total: number
  totalPages: number
}

export type TrialBalanceFailure =
  | 'reporting_not_activated'
  | 'period_not_found'
  | 'report_future_date_unsupported'
  | 'accounting_policy_unavailable'
  | 'fiscal_year_unavailable'
  | 'go_live_reporting_unsupported'
  | 'report_changed'
  | 'report_hierarchy_invalid'

export type TrialBalanceResult = { ok: true; value: TrialBalanceDto } | { ok: false; error: TrialBalanceFailure }

export type TrialBalanceInput = BalanceScope & {
  principal: string
  periodId: string
  page: number
  pageSize: number
  reportVersion?: string
}

const toDay = (value: Date | string): string =>
  value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10)

function serializeTurnover(figures: TrialBalanceTotals<Money>): TrialBalanceTotals<MoneyInput> {
  return {
    periodDebit: serializeReportMoney(figures.periodDebit),
    periodCredit: serializeReportMoney(figures.periodCredit),
    ytdDebit: serializeReportMoney(figures.ytdDebit),
    ytdCredit: serializeReportMoney(figures.ytdCredit),
  }
}

export async function getTrialBalance(container: AppContainer, input: TrialBalanceInput): Promise<TrialBalanceResult> {
  const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
  return runInReportSnapshot(container.resolve<EntityManager>('em'), async (tem): Promise<TrialBalanceResult> => {
    const state = await readScopeState(tem, scope)
    if (!state.idempotencyKeyRequired) return { ok: false, error: 'reporting_not_activated' }

    const period = await findOneWithDecryption(tem, FiscalPeriod, { id: input.periodId, ...scope, deletedAt: null }, undefined, scope)
    if (!period) return { ok: false, error: 'period_not_found' }
    const periodStart = toDay(period.startDate)
    const periodEnd = toDay(period.endDate)

    const today = await readSnapshotUtcDay(tem)
    if (periodEnd > today) return { ok: false, error: 'report_future_date_unsupported' }

    // Base-currency fence (lib/baseCurrencyFence.ts): one live base, equal to the
    // base the scope's postings are fenced to; otherwise withhold figures.
    const baseCurrencyId = await resolveReportBaseCurrency(tem, scope)
    const currency = baseCurrencyId && await resolveReportCurrency(container, tem, scope, baseCurrencyId)
    if (!currency || !baseCurrencyId) return { ok: false, error: 'accounting_policy_unavailable' }

    const periods = await findWithDecryption(tem, FiscalPeriod, { ...scope, deletedAt: null }, undefined, scope)
    const fiscalYear = resolveFiscalYear(
      periods.map((row) => ({ id: row.id, startDate: toDay(row.startDate), endDate: toDay(row.endDate) })),
      period.id,
    )
    if (!fiscalYear) return { ok: false, error: 'fiscal_year_unavailable' }

    const goLiveDate = await readFirstPostingDate(tem, scope)
    if (!goLiveDate || !isGoLiveReportable(goLiveDate, periodStart)) {
      return { ok: false, error: 'go_live_reporting_unsupported' }
    }

    const fingerprint = await readScopeFingerprint(tem, scope, state)
    const binding = { ...scope, principal: input.principal, periodId: period.id, pageSize: input.pageSize }
    if (input.reportVersion !== undefined && !verifyReportToken(input.reportVersion, binding, fingerprint)) {
      return { ok: false, error: 'report_changed' }
    }

    const window = { yearStart: fiscalYear.startDate, periodStart, periodEnd }
    const types = await findWithDecryption(tem, LedgerAccountType, { ...scope, deletedAt: null }, undefined, scope)
    const accounts = await findWithDecryption(tem, LedgerAccount, { ...scope, deletedAt: null }, undefined, scope)
    const turnovers = await loadAccountTurnovers(tem, scope, window)
    const journalTotals = await loadJournalTotals(tem, scope, window)
    const chartTypes = types.map((type) => ({ id: type.id, number: type.number, name: type.name, normalBalance: type.normalBalance }))
    const chartAccounts = accounts.map((account) => ({
      id: account.id,
      number: account.number,
      description: account.description ?? null,
      accountTypeId: account.accountTypeId,
    }))
    if (!isChartConsistent(chartTypes, chartAccounts, turnovers, journalTotals)) {
      return { ok: false, error: 'report_hierarchy_invalid' }
    }

    const rows = assembleTrialBalanceRows(chartTypes, chartAccounts, turnovers, currency)
    const totals = computeAccountFigures(journalTotals, 'DEBIT', currency)
    const total = rows.length
    const offset = (input.page - 1) * input.pageSize
    return {
      ok: true,
      value: {
        periodId: period.id,
        periodStart,
        periodEnd,
        fiscalYearStart: fiscalYear.startDate,
        fiscalYearEnd: fiscalYear.endDate,
        goLiveDate,
        currencyId: baseCurrencyId,
        reportVersion: input.reportVersion ?? issueReportToken(binding, fingerprint),
        zeroSumCheck: isZeroSum(journalTotals),
        totals: serializeTurnover(totals),
        rows: rows.slice(offset, offset + input.pageSize).map((row) => ({
          ...row,
          openingBalance: serializeReportMoney(row.openingBalance),
          ...serializeTurnover(row),
          closingBalance: serializeReportMoney(row.closingBalance),
        })),
        page: input.page,
        pageSize: input.pageSize,
        total,
        totalPages: Math.max(1, Math.ceil(total / input.pageSize)),
      },
    }
  })
}
