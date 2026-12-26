'use client'

import * as React from 'react'
import { Download, RefreshCw, Scale } from 'lucide-react'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import type { ExpandedState, OnChangeFn } from '@tanstack/react-table'
import { Page, PageBody, PageHeader } from '@open-mercato/ui/backend/Page'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { KeyIcon } from '@open-mercato/ui/primitives/key-icon'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { hasFeature } from '@open-mercato/shared/security/features'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { getCurrentOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { formatPeriodLabel } from '../../../lib/journalEntryDetail'
import {
  buildTrialBalanceRows,
  classifyTrialBalanceFailure,
  normalizeTrialBalancePage,
  countTrialBalanceAccounts,
  defaultReportPeriod,
  periodsOfOrganization,
  formatReportAmount,
  type PeriodOption,
  type TrialBalanceApiRow,
  type TrialBalancePage,
  type TrialBalanceResponsePage,
  type TrialBalanceProblem,
  type TrialBalanceRow,
  type TrialBalanceTotals,
} from '../../../lib/trialBalanceView'
import { buildTrialBalanceCsv, trialBalanceCsvFilename } from '../../../lib/trialBalanceCsv'

const PAGE_SIZE = 100
const MAX_REPORT_PAGES = 50
const MAX_PERIOD_PAGES = 20

type ReportState =
  | { status: 'idle' }
  | { status: 'loading' }
  | {
    status: 'ready'
    rows: TrialBalanceApiRow[]
    totals: TrialBalanceTotals
    zeroSumCheck: boolean
    currencyId: string
    truncated: boolean
    periodStart: string
    periodEnd: string
    fiscalYearStart: string
    fiscalYearEnd: string
  }
  | { status: 'problem'; problem: TrialBalanceProblem }

type PeriodsState =
  | { status: 'loading' }
  | { status: 'ready'; periods: PeriodOption[]; scopeVersion?: number }
  | { status: 'forbidden' }
  | { status: 'failed' }

type LoadResult =
  | { ok: true; rows: TrialBalanceApiRow[]; first: TrialBalancePage; truncated: boolean }
  | { ok: false; problem: TrialBalanceProblem }

async function loadReport(periodId: string): Promise<LoadResult> {
  const rows: TrialBalanceApiRow[] = []
  let first: TrialBalancePage | null = null
  for (let page = 1; page <= MAX_REPORT_PAGES; page += 1) {
    const params = new URLSearchParams({ periodId, page: String(page), pageSize: String(PAGE_SIZE) })
    if (first) params.set('reportVersion', first.reportVersion)
    const call = await apiCall<TrialBalanceResponsePage>(`/api/ledger/reports/trial-balance?${params.toString()}`)
    if (!call.ok || !call.result) {
      return { ok: false, problem: classifyTrialBalanceFailure(call.status, call.result as unknown) }
    }
    const loaded = normalizeTrialBalancePage(call.result)
    if (!loaded) return { ok: false, problem: 'failed' }
    first = first ?? loaded
    rows.push(...loaded.rows)
    if (page >= (loaded.totalPages ?? 1)) return { ok: true, rows, first, truncated: false }
  }
  if (!first) return { ok: false, problem: 'failed' }
  return { ok: true, rows, first, truncated: true }
}

async function loadPeriods(): Promise<PeriodsState> {
  const periods: PeriodOption[] = []
  for (let page = 1; page <= MAX_PERIOD_PAGES; page += 1) {
    const call = await apiCall<{ items?: PeriodOption[]; totalPages?: number }>(
      `/api/ledger/fiscal-periods?page=${page}&pageSize=100&sortField=startDate&sortDir=desc`,
    )
    if (call.status === 403) return { status: 'forbidden' }
    if (!call.ok) return { status: 'failed' }
    periods.push(...(call.result?.items ?? []))
    if (page >= (call.result?.totalPages ?? 1)) break
  }
  return { status: 'ready', periods }
}

function downloadCsv(filename: string, content: string) {
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8' })
  const href = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = href
  link.download = filename
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  URL.revokeObjectURL(href)
}

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10)
}

function pluralCategory(count: number, locale: string): Intl.LDMLPluralRule {
  try {
    return new Intl.PluralRules(locale).select(count)
  } catch {
    return count === 1 ? 'one' : 'other'
  }
}

function problemCopy(problem: TrialBalanceProblem, t: TranslateFn): { title: string; description: string } {
  switch (problem) {
    case 'reporting_not_activated':
      return {
        title: t('ledger.reports.trialBalance.page.notActivated.title', 'The trial balance is not active yet'),
        description: t(
          'ledger.reports.trialBalance.page.notActivated.description',
          'Reports are switched on for an organization once its account creation requires an Idempotency-Key. Ask an accounting administrator to complete the reporting cutover.',
        ),
      }
    case 'report_hierarchy_invalid':
      return {
        title: t('ledger.reports.trialBalance.page.hierarchyInvalid.title', 'The report is unavailable'),
        description: t(
          'ledger.reports.trialBalance.page.hierarchyInvalid.description',
          'Some postings use an account or account type that is missing from the chart of accounts. Ask an accounting administrator to check the chart.',
        ),
      }
    case 'report_future_date_unsupported':
      return {
        title: t('ledger.reports.trialBalance.page.futurePeriod.title', 'This period has not ended yet'),
        description: t(
          'ledger.reports.trialBalance.page.futurePeriod.description',
          'The trial balance covers only periods that have already ended. Choose an earlier period.',
        ),
      }
    case 'go_live_reporting_unsupported':
      return {
        title: t('ledger.reports.trialBalance.page.goLive.title', 'This period starts before the first posting'),
        description: t(
          'ledger.reports.trialBalance.page.goLive.description',
          'The report starts after the organization\'s first posting date. Choose a later period.',
        ),
      }
    case 'accounting_policy_unavailable':
      return {
        title: t('ledger.reports.trialBalance.page.policy.title', 'No single base currency'),
        description: t(
          'ledger.reports.trialBalance.page.policy.description',
          'The organization has no single base currency for its postings, so amounts cannot be reported. Ask an accounting administrator to set the base currency.',
        ),
      }
    case 'fiscal_year_unavailable':
      return {
        title: t('ledger.reports.trialBalance.page.fiscalYear.title', 'The fiscal year cannot be determined'),
        description: t(
          'ledger.reports.trialBalance.page.fiscalYear.description',
          'The fiscal periods do not define the fiscal year of this period. Ask an accounting administrator to check the fiscal periods.',
        ),
      }
    case 'period_not_found':
      return {
        title: t('ledger.reports.trialBalance.page.periodNotFound.title', 'Period not found'),
        description: t('ledger.reports.trialBalance.page.periodNotFound.description', 'Choose another period from the list.'),
      }
    case 'organization_required':
      return {
        title: t('ledger.reports.trialBalance.page.organizationRequired.title', 'Choose one organization'),
        description: t(
          'ledger.reports.trialBalance.page.organizationRequired.description',
          'The trial balance covers one organization. Choose it in the organization switcher.',
        ),
      }
    case 'forbidden':
      return {
        title: t('ledger.reports.trialBalance.page.forbidden.title', 'No access to the trial balance'),
        description: t('ledger.reports.trialBalance.page.forbidden.description', 'Viewing the trial balance requires the ledger reports permission.'),
      }
    case 'report_changed':
      return {
        title: t('ledger.reports.trialBalance.page.changed.title', 'The data has changed'),
        description: t('ledger.reports.trialBalance.page.changed.description', 'The data changed while the report was loading. Refresh the report.'),
      }
    case 'failed':
    default:
      return {
        title: t('ledger.reports.trialBalance.page.failed.title', 'The report could not be loaded'),
        description: t('ledger.reports.trialBalance.page.failed.description', 'Try again in a moment.'),
      }
  }
}

export default function TrialBalancePage() {
  const t = useT()
  const locale = useLocale()
  const scopeVersion = useOrganizationScopeVersion()
  const { payload } = useBackendChrome()
  const canViewCurrencies = hasFeature(payload?.grantedFeatures, 'currencies.view')
  const [payloadScopeVersion, setPayloadScopeVersion] = React.useState<number | null>(null)
  React.useEffect(() => {
    if (payload) setPayloadScopeVersion(getCurrentOrganizationScopeVersion())
  }, [payload])
  const reportOrganizationId = payload && payloadScopeVersion === scopeVersion
    ? payload.currentOrganization?.id ?? null
    : undefined
  const [periodsState, setPeriodsState] = React.useState<PeriodsState>({ status: 'loading' })
  const [periodId, setPeriodId] = React.useState<string | null>(null)
  const [report, setReport] = React.useState<ReportState>({ status: 'idle' })
  const [reloadToken, setReloadToken] = React.useState(0)
  const [currencyCode, setCurrencyCode] = React.useState<string | null>(null)
  const [collapsedGroups, setCollapsedGroups] = React.useState<ReadonlySet<string>>(() => new Set())

  React.useEffect(() => {
    let cancelled = false
    setPeriodsState({ status: 'loading' })
    loadPeriods()
      .then((state) => {
        if (cancelled) return
        setPeriodsState(state.status === 'ready' ? { ...state, scopeVersion } : state)
      })
      .catch(() => {
        if (!cancelled) setPeriodsState({ status: 'failed' })
      })
    return () => {
      cancelled = true
    }
  }, [scopeVersion])

  const periodsReady = periodsState.status === 'ready'
    && periodsState.scopeVersion === scopeVersion
    && reportOrganizationId !== undefined
  const periods = React.useMemo(
    () => (periodsReady && periodsState.status === 'ready' && reportOrganizationId
      ? periodsOfOrganization(periodsState.periods, reportOrganizationId)
      : []),
    [periodsReady, periodsState, reportOrganizationId],
  )
  const periodKnown = periodId !== null && periods.some((period) => period.id === periodId)

  React.useEffect(() => {
    if (!periodsReady) return
    setPeriodId((current) =>
      current && periods.some((period) => period.id === current)
        ? current
        : defaultReportPeriod(periods, todayUtc())?.id ?? null,
    )
  }, [periods, periodsReady])

  React.useEffect(() => {
    if (!periodId || !periodKnown) return
    let cancelled = false
    setReport({ status: 'loading' })
    loadReport(periodId)
      .then((result) => {
        if (cancelled) return
        if (!result.ok) {
          setReport({ status: 'problem', problem: result.problem })
          return
        }
        setReport({
          status: 'ready',
          rows: result.rows,
          totals: result.first.totals,
          zeroSumCheck: result.first.zeroSumCheck,
          currencyId: result.first.currencyId,
          truncated: result.truncated,
          periodStart: result.first.periodStart,
          periodEnd: result.first.periodEnd,
          fiscalYearStart: result.first.fiscalYearStart,
          fiscalYearEnd: result.first.fiscalYearEnd,
        })
      })
      .catch(() => {
        if (!cancelled) setReport({ status: 'problem', problem: 'failed' })
      })
    return () => {
      cancelled = true
    }
  }, [periodId, periodKnown, reloadToken])

  const reportCurrencyId = report.status === 'ready' ? report.currencyId : null
  React.useEffect(() => {
    if (!reportCurrencyId || !canViewCurrencies) return
    let cancelled = false
    apiCall<{ items?: Array<{ id: string; code?: string }> }>(
      `/api/currencies/currencies?id=${encodeURIComponent(reportCurrencyId)}`,
      undefined,
      { fallback: { items: [] } },
    )
      .then((call) => {
        const code = call.ok ? call.result?.items?.find((item) => item.id === reportCurrencyId)?.code : undefined
        if (!cancelled) setCurrencyCode(code ?? null)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [reportCurrencyId, canViewCurrencies])

  const rows = React.useMemo(
    () => (report.status === 'ready' ? buildTrialBalanceRows(report.rows) : []),
    [report],
  )
  const accountCount = countTrialBalanceAccounts(rows)

  const expanded = React.useMemo<ExpandedState>(
    () => Object.fromEntries(rows.map((row) => [row.id, !collapsedGroups.has(row.id)])),
    [rows, collapsedGroups],
  )
  const handleExpandedChange = React.useCallback<OnChangeFn<ExpandedState>>(
    (updater) => {
      const next = typeof updater === 'function' ? updater(expanded) : updater
      if (next === true) {
        setCollapsedGroups(new Set())
        return
      }
      if (Object.keys(next).length === 0) return
      setCollapsedGroups(new Set(Object.entries(next).filter(([, isOpen]) => !isOpen).map(([id]) => id)))
    },
    [expanded],
  )

  const accountCountLabel = React.useCallback(
    (count: number) =>
      t(`ledger.accounts.list.accountCount.${pluralCategory(count, locale)}`, '{{count}} accounts', { count }),
    [locale, t],
  )

  const columns = React.useMemo<ColumnDef<TrialBalanceRow>[]>(() => {
    const amountColumn = (
      id: keyof Pick<TrialBalanceRow, 'openingBalance' | 'periodDebit' | 'periodCredit' | 'ytdDebit' | 'ytdCredit' | 'closingBalance'>,
      header: string,
    ): ColumnDef<TrialBalanceRow> => ({
      id,
      header: () => <span className="block text-right">{header}</span>,
      cell: ({ row }) => (
        <span className={row.original.kind === 'type' ? 'block text-right font-medium tabular-nums' : 'block text-right tabular-nums'}>
          {formatReportAmount(row.original[id], locale)}
        </span>
      ),
    })
    return [
      {
        id: 'account',
        header: t('ledger.reports.trialBalance.page.columns.account', 'Account'),
        meta: { truncate: false },
        cell: ({ row }) => {
          const data = row.original
          if (data.kind === 'type') {
            return (
              <span className="flex items-baseline gap-x-2 whitespace-nowrap">
                <span className="font-medium">{data.label}</span>
                <span className="text-xs text-muted-foreground">{accountCountLabel(data.accountCount)}</span>
              </span>
            )
          }
          return <span className="whitespace-nowrap">{data.label}</span>
        },
      },
      amountColumn('openingBalance', t('ledger.reports.trialBalance.page.columns.opening', 'Opening balance')),
      amountColumn('periodDebit', t('ledger.reports.trialBalance.page.columns.periodDebit', 'Period debit')),
      amountColumn('periodCredit', t('ledger.reports.trialBalance.page.columns.periodCredit', 'Period credit')),
      amountColumn('ytdDebit', t('ledger.reports.trialBalance.page.columns.ytdDebit', 'Year-to-date debit')),
      amountColumn('ytdCredit', t('ledger.reports.trialBalance.page.columns.ytdCredit', 'Year-to-date credit')),
      amountColumn('closingBalance', t('ledger.reports.trialBalance.page.columns.closing', 'Closing balance')),
    ]
  }, [accountCountLabel, locale, t])

  const periodSelect = periods.length > 0 ? (
    <Select value={periodId ?? undefined} onValueChange={(value) => setPeriodId(value)}>
      <SelectTrigger className="w-auto min-w-56 max-w-full" aria-label={t('ledger.reports.trialBalance.page.period', 'Period')}>
        <SelectValue placeholder={t('ledger.reports.trialBalance.page.periodPlaceholder', 'Choose a period')} />
      </SelectTrigger>
      <SelectContent>
        {periods.map((period) => (
          <SelectItem key={period.id} value={period.id}>
            {formatPeriodLabel(period, locale)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  ) : null

  const refresh = () => setReloadToken((token) => token + 1)

  const reportOrganizationName = payload?.currentOrganization?.name ?? null
  const selectedPeriod = periods.find((period) => period.id === periodId) ?? null
  const exportBlockedByTruncation = report.status === 'ready' && report.truncated
  const canExport = report.status === 'ready' && !report.truncated && selectedPeriod !== null
  const exportCsv = () => {
    if (report.status !== 'ready' || report.truncated || !selectedPeriod) return
    const csv = buildTrialBalanceCsv({
      rows: report.rows,
      totals: report.totals,
      zeroSumCheck: report.zeroSumCheck,
      organizationName: reportOrganizationName,
      periodLabel: formatPeriodLabel(selectedPeriod, locale),
      periodStart: report.periodStart,
      periodEnd: report.periodEnd,
      fiscalYearStart: report.fiscalYearStart,
      fiscalYearEnd: report.fiscalYearEnd,
      currencyCode,
      generatedAt: new Date(),
    }, t)
    const prefix = t('ledger.reports.trialBalance.export.filePrefix', 'trial-balance')
    downloadCsv(trialBalanceCsvFilename(prefix, reportOrganizationName, report.periodStart, report.periodEnd), csv)
  }
  const exportHint = exportBlockedByTruncation
    ? t('ledger.reports.trialBalance.export.truncatedHint', 'The report is too long to export in full.')
    : undefined
  const exportButton = reportOrganizationId && periods.length > 0 ? (
    <Button
      type="button"
      variant="outline"
      onClick={exportCsv}
      disabled={!canExport}
      title={exportHint}
      aria-label={exportHint ? `${t('ledger.reports.trialBalance.export.action', 'Export CSV')}. ${exportHint}` : undefined}
      data-testid="trial-balance-export-csv"
    >
      <Download className="size-4" aria-hidden="true" />
      {t('ledger.reports.trialBalance.export.action', 'Export CSV')}
    </Button>
  ) : null
  const headerActions = periodSelect || exportButton ? (
    <div className="flex flex-wrap items-center gap-2">
      {periodSelect}
      {exportButton}
    </div>
  ) : null

  let body: React.ReactNode = null
  if (periodsState.status === 'forbidden') {
    body = (
      <Alert status="warning">
        <AlertTitle>{t('ledger.reports.trialBalance.page.periodsForbidden.title', 'No access to fiscal periods')}</AlertTitle>
        <AlertDescription>
          {t('ledger.reports.trialBalance.page.periodsForbidden.description', 'Choosing a period requires the fiscal periods view permission.')}
        </AlertDescription>
      </Alert>
    )
  } else if (periodsState.status === 'failed') {
    body = (
      <Alert status="error">
        <AlertTitle>{t('ledger.reports.trialBalance.page.periodsFailed', 'The fiscal periods could not be loaded')}</AlertTitle>
      </Alert>
    )
  } else if (reportOrganizationId === null) {
    const copy = problemCopy('organization_required', t)
    body = (
      <Alert status="information" data-testid="trial-balance-problem-organization_required">
        <AlertTitle>{copy.title}</AlertTitle>
        <AlertDescription>{copy.description}</AlertDescription>
      </Alert>
    )
  } else if (periodsReady && periods.length === 0) {
    body = (
      <Alert status="information">
        <AlertTitle>{t('ledger.reports.trialBalance.page.noPeriods.title', 'No fiscal periods')}</AlertTitle>
        <AlertDescription>
          {t('ledger.reports.trialBalance.page.noPeriods.description', 'Create the fiscal periods of the organization to see the trial balance.')}
        </AlertDescription>
      </Alert>
    )
  } else if (report.status === 'problem') {
    const copy = problemCopy(report.problem, t)
    const isChanged = report.problem === 'report_changed'
    body = (
      <Alert
        status={isChanged || report.problem === 'failed' ? 'warning' : 'information'}
        data-testid={`trial-balance-problem-${report.problem}`}
        action={isChanged || report.problem === 'failed' ? (
          <Button variant="outline" size="sm" onClick={refresh}>
            <RefreshCw className="size-4" aria-hidden="true" />
            {t('ledger.reports.trialBalance.page.refresh', 'Refresh report')}
          </Button>
        ) : undefined}
      >
        <AlertTitle>{copy.title}</AlertTitle>
        <AlertDescription>{copy.description}</AlertDescription>
      </Alert>
    )
  } else {
    const ready = report.status === 'ready' ? report : null
    body = (
      <>
        <DataTable<TrialBalanceRow>
          columns={columns}
          data={rows}
          getSubRows={(row) => (row.kind === 'type' ? row.subRows : undefined)}
          expanded={expanded}
          onExpandedChange={handleExpandedChange}
          sortable={false}
          isLoading={report.status === 'loading' || !periodsReady}
          emptyState={(
            <p className="py-6 text-center text-sm text-muted-foreground">
              {t('ledger.reports.trialBalance.page.empty', 'No accounts with balances or turnover in this period.')}
            </p>
          )}
        />
        {ready ? (
          <div className="mt-4 flex flex-wrap items-center gap-6 rounded-md border px-4 py-4" data-testid="trial-balance-totals">
            <div>
              <div className="text-xs font-medium text-muted-foreground">{t('ledger.reports.trialBalance.page.totals.periodDebit', 'Period debit')}</div>
              <div className="text-lg font-semibold tabular-nums" data-testid="trial-balance-total-period-debit">{formatReportAmount(ready.totals.periodDebit, locale)}</div>
            </div>
            <div>
              <div className="text-xs font-medium text-muted-foreground">{t('ledger.reports.trialBalance.page.totals.periodCredit', 'Period credit')}</div>
              <div className="text-lg font-semibold tabular-nums" data-testid="trial-balance-total-period-credit">{formatReportAmount(ready.totals.periodCredit, locale)}</div>
            </div>
            <div>
              <div className="text-xs font-medium text-muted-foreground">{t('ledger.reports.trialBalance.page.totals.ytdDebit', 'Year-to-date debit')}</div>
              <div className="text-lg font-semibold tabular-nums">{formatReportAmount(ready.totals.ytdDebit, locale)}</div>
            </div>
            <div>
              <div className="text-xs font-medium text-muted-foreground">{t('ledger.reports.trialBalance.page.totals.ytdCredit', 'Year-to-date credit')}</div>
              <div className="text-lg font-semibold tabular-nums">{formatReportAmount(ready.totals.ytdCredit, locale)}</div>
            </div>
            <div className="ml-auto">
              {ready.zeroSumCheck ? (
                <StatusBadge variant="success" dot>{t('ledger.reports.trialBalance.page.balanced', 'Balanced')}</StatusBadge>
              ) : (
                <StatusBadge variant="error" dot>{t('ledger.reports.trialBalance.page.unbalanced', 'Not balanced')}</StatusBadge>
              )}
            </div>
          </div>
        ) : null}
        {ready && !ready.zeroSumCheck ? (
          <Alert status="error" className="mt-4">
            <AlertDescription>
              {t(
                'ledger.reports.trialBalance.page.unbalancedHint',
                'Journal debits and credits do not match for this period. Report this to an accounting administrator before using the figures.',
              )}
            </AlertDescription>
          </Alert>
        ) : null}
        {ready ? (
          <div className="flex flex-col gap-2 pt-4 text-sm text-muted-foreground sm:flex-row sm:items-center sm:justify-between">
            <span>
              {t(`ledger.accounts.list.footer.shown.${pluralCategory(accountCount, locale)}`, 'Showing {{count}} accounts', { count: accountCount })}
            </span>
            <span>
              {ready.truncated
                ? t('ledger.reports.trialBalance.page.footer.truncated', 'Only the first pages of the report are shown')
                : currencyCode
                  ? t('ledger.reports.trialBalance.page.footer.currency', 'Amounts in {{currency}}', { currency: currencyCode })
                  : null}
            </span>
          </div>
        ) : null}
      </>
    )
  }

  return (
    <Page>
      <PageHeader
        appearance="page"
        title={t('ledger.reports.trialBalance.page.title', 'Trial balance')}
        description={t('ledger.reports.trialBalance.page.subtitle', 'Account turnover and balances for the period')}
        leading={(
          <KeyIcon size={48}>
            <Scale aria-hidden="true" />
          </KeyIcon>
        )}
        actions={headerActions}
      />
      <PageBody>{body}</PageBody>
    </Page>
  )
}
