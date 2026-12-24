"use client"

import * as React from 'react'
import Link from 'next/link'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { KpiCard } from '@open-mercato/ui/backend/charts'
import { EmptyState } from '@open-mercato/ui/backend/EmptyState'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { Button } from '@open-mercato/ui/primitives/button'
import { Card, CardContent, CardHeader, CardTitle } from '@open-mercato/ui/primitives/card'
import { FormField } from '@open-mercato/ui/primitives/form-field'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import { ArrowUpRight, Download } from 'lucide-react'
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from '@open-mercato/ui/primitives/table'
import { sumDecimals } from '@open-mercato/shared/lib/decimal'
import type { AnnualReport } from '../../lib/annual-report'
import { translatePlural } from '../../lib/plural'
import { formatDisplayDate, formatDisplayDateTime } from '@open-mercato/ui/primitives/date-format'

type StatusCounts = Record<string, number>

type IncompleteSubmissionQueueItem = { id: string; label: string | null; completeness: number; url: string }
type ReviewDueQueueItem = { id: string; label: string | null; dueAt: string; url: string }
type AmendWindowQueueItem = { id: string; label: string; expiresAt: string; url: string }
type PlotWarningQueueItem = { id: string; label: string; warnings: string[]; url: string }

type ComplianceQueues = {
  incompleteSubmissions?: IncompleteSubmissionQueueItem[]
  reviewsDue?: ReviewDueQueueItem[]
  amendWindow?: AmendWindowQueueItem[]
  plotsWithWarnings?: PlotWarningQueueItem[]
}

type ComplianceOverview = {
  deadline: {
    date: string
    daysLeft: number
  }
  mappingsInScope?: number
  submissions?: {
    total: number
    byStatus: StatusCounts
    avgCompleteness: number | null
    incomplete: number
  }
  statements: {
    total: number
    byStatus: StatusCounts
    notReady: number
    missingReference: number
  }
  riskReviewsDueSoon?: number
  plots?: {
    active: number
    withWarnings: number
  }
  queues: ComplianceQueues
}

const STATEMENT_STATUSES = ['draft', 'submitted', 'available', 'withdrawn', 'archived'] as const
const CURRENT_REPORT_YEAR = new Date().getUTCFullYear()
const REPORT_YEARS = Array.from({ length: 6 }, (_, index) => CURRENT_REPORT_YEAR - index)

/** `value` is a bare `yyyy-MM-dd` calendar day: it renders as that day in every zone. */
function formatDeadlineDate(value: string, locale: string): string {
  return formatDisplayDate(value, locale || undefined) ?? value
}

function formatDate(value: string, locale: string): string {
  return formatDisplayDate(value, locale || undefined) ?? value
}

function formatDateTime(value: string, locale: string): string {
  return formatDisplayDateTime(value, locale || undefined) ?? value
}

function isPastDue(value: string): boolean {
  const date = new Date(value)
  return !Number.isNaN(date.getTime()) && date.getTime() < Date.now()
}

function QueueRow({ href, label, meta, metaClassName }: {
  href: string
  label: string
  meta: string
  metaClassName?: string
}) {
  return (
    <Link
      href={href}
      className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-4 py-2 text-sm hover:bg-muted/50 focus-visible:shadow-focus"
    >
      <span title={label} className="min-w-0 flex-1 basis-1/2 truncate font-medium">{label}</span>
      <span className={`min-w-0 max-w-full break-words text-xs tabular-nums ${metaClassName ?? 'text-muted-foreground'}`}>{meta}</span>
    </Link>
  )
}

function QueueCard({ title, href, emptyLabel, description, children }: {
  title: string
  href: string
  emptyLabel: string
  description?: string
  children: React.ReactNode[]
}) {
  return (
    <Card className="min-w-0 gap-0 py-0 shadow-none">
      <CardHeader className="px-4 py-3">
        <CardTitle>
          <Link href={href} className="flex items-center justify-between gap-2 hover:underline">
            {title}
            <ArrowUpRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          </Link>
        </CardTitle>
        {description ? <p className="text-xs text-status-warning-text">{description}</p> : null}
      </CardHeader>
      <CardContent className="p-0">
        {children.length > 0 ? (
          <div className="divide-y divide-border border-t border-border">{children}</div>
        ) : (
          <EmptyState size="sm" variant="subtle" title={emptyLabel} />
        )}
      </CardContent>
    </Card>
  )
}

function CommodityTotals({ statements }: { statements: AnnualReport['statements'] }) {
  const translate = useT()
  const locale = useLocale()
  const weight = new Intl.NumberFormat(locale, { maximumFractionDigits: 3 })
  const total = sumDecimals(statements.byCommodity.map(row => row.quantityKg))
  return (
    <div className="overflow-x-auto">
      <Table size="compact" aria-label={translate('eudr.annualReport.title')}>
        <TableHeader>
          <TableRow>
            <TableHead>{translate('eudr.statements.list.columns.commodity')}</TableHead>
            <TableHead className="text-right">{translate('eudr.overview.kpis.statements')}</TableHead>
            <TableHead className="text-right">{translate('eudr.statements.list.columns.quantityKg')}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {statements.byCommodity.map(row => (
            <TableRow key={row.commodity}>
              <TableCell className="font-medium">{translate(`eudr.commodity.${row.commodity}`)}</TableCell>
              <TableCell className="text-right tabular-nums">{row.count.toLocaleString(locale)}</TableCell>
              <TableCell className="text-right tabular-nums">{weight.format(row.quantityKg as `${number}`)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
        <TableFooter>
          <TableRow>
            <TableCell>{translate('eudr.annualReport.total')}</TableCell>
            <TableCell className="text-right tabular-nums">{statements.total.toLocaleString(locale)}</TableCell>
            <TableCell className="text-right tabular-nums">{weight.format(total.toFixed() as `${number}`)}</TableCell>
          </TableRow>
        </TableFooter>
      </Table>
    </div>
  )
}

function AnnualReportCard({ scopeVersion }: { scopeVersion: number }) {
  const translate = useT()
  const locale = useLocale()
  const [year, setYear] = React.useState(CURRENT_REPORT_YEAR)
  const [report, setReport] = React.useState<AnnualReport | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [downloadingFormat, setDownloadingFormat] = React.useState<'json' | 'csv' | null>(null)

  React.useEffect(() => {
    let cancelled = false
    async function loadReport() {
      setLoading(true)
      setError(null)
      try {
        const call = await apiCall<AnnualReport>(`/api/eudr/reports/annual?year=${year}`)
        if (cancelled) return
        if (!call.ok || !call.result) {
          setReport(null)
          setError(translate('eudr.annualReport.loadError'))
          return
        }
        setReport(call.result)
      } catch {
        if (!cancelled) {
          setReport(null)
          setError(translate('eudr.annualReport.loadError'))
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    void loadReport()
    return () => {
      cancelled = true
    }
  }, [scopeVersion, translate, year])

  const downloadReport = React.useCallback(async (format: 'json' | 'csv') => {
    setDownloadingFormat(format)
    try {
      const call = await apiCall<Blob>(
        `/api/eudr/reports/annual?year=${year}&format=${format}`,
        undefined,
        { parse: (response) => response.blob() },
      )
      if (!call.ok || !call.result) throw new Error('[internal] eudr annual report download failed')

      const objectUrl = URL.createObjectURL(call.result)
      const link = document.createElement('a')
      link.href = objectUrl
      link.download = `eudr-annual-report-${year}.${format}`
      document.body.appendChild(link)
      link.click()
      link.remove()
      URL.revokeObjectURL(objectUrl)
    } catch {
      flash(translate('eudr.annualReport.downloadError'), 'error')
    } finally {
      setDownloadingFormat(null)
    }
  }, [translate, year])

  return (
    <Card id="annual-report" className="scroll-mt-20 gap-3 py-4 shadow-none">
      <CardHeader className="flex flex-wrap items-end justify-between gap-3 px-4">
        <CardTitle className="self-center">{translate('eudr.annualReport.title')}</CardTitle>
        <div className="flex flex-wrap items-end gap-2">
          <FormField
            id="eudr-annual-report-year"
            label={translate('eudr.annualReport.yearLabel')}
            className="w-36"
          >
            <Select
              value={String(year)}
              onValueChange={(value) => {
                if (!value) return
                setYear(Number(value))
              }}
            >
              <SelectTrigger id="eudr-annual-report-year">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {REPORT_YEARS.map((reportYear) => (
                  <SelectItem key={reportYear} value={String(reportYear)}>
                    {reportYear}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </FormField>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => void downloadReport('json')}
              disabled={loading || !!error || downloadingFormat !== null}
            >
              <Download className="size-4" aria-hidden="true" />
              {translate('eudr.annualReport.downloadJson')}
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => void downloadReport('csv')}
              disabled={loading || !!error || downloadingFormat !== null}
            >
              <Download className="size-4" aria-hidden="true" />
              {translate('eudr.annualReport.downloadCsv')}
            </Button>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-3 px-0">
        {loading ? (
          <LoadingMessage label={translate('eudr.annualReport.loading')} />
        ) : error ? (
          <ErrorMessage label={error} />
        ) : report && report.statements.total > 0 ? (
          <>
            <CommodityTotals statements={report.statements} />
            <p className="sr-only">
              {translate('eudr.annualReport.totals', {
                statements: translatePlural(translate, locale, 'eudr.annualReport.statementsCount', report.statements.total),
                commodities: translatePlural(translate, locale, 'eudr.annualReport.commoditiesCount', report.statements.byCommodity.length),
              })}
            </p>
          </>
        ) : (
          <EmptyState
            size="sm"
            variant="subtle"
            title={translate('eudr.annualReport.empty')}
          />
        )}
        <div className="space-y-1 px-4 text-sm text-muted-foreground">
          <p>{translate('eudr.annualReport.summary')}</p>
          {report?.disclosure?.omittedBlocks.includes('countries') ? <p>{translate('eudr.annualReport.countriesOmitted')}</p> : null}
          {report?.disclosure?.omittedBlocks.includes('risk') ? <p>{translate('eudr.annualReport.riskOmitted')}</p> : null}
          {report?.disclosure?.legacyStatements ? <p>{translate('eudr.annualReport.legacy')}</p> : null}
        </div>
      </CardContent>
    </Card>
  )
}

export default function EudrOverviewPage() {
  const translate = useT()
  const locale = useLocale()
  const scopeVersion = useOrganizationScopeVersion()
  const [overview, setOverview] = React.useState<ComplianceOverview | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)

  React.useEffect(() => {
    let cancelled = false
    async function loadOverview() {
      setLoading(true)
      setError(null)
      try {
        const call = await apiCall<ComplianceOverview>('/api/eudr/dashboard/widgets/compliance-overview')
        if (cancelled) return
        if (!call.ok || !call.result) {
          setError(translate('eudr.overview.loadError'))
          return
        }
        setOverview(call.result)
      } catch {
        if (!cancelled) setError(translate('eudr.overview.loadError'))
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    void loadOverview()
    return () => {
      cancelled = true
    }
  }, [scopeVersion, translate])

  if (loading) {
    return (
      <Page>
        <PageBody>
          <LoadingMessage label={translate('eudr.overview.loading')} />
        </PageBody>
      </Page>
    )
  }

  if (error || !overview) {
    return (
      <Page>
        <PageBody>
          <ErrorMessage label={error ?? translate('eudr.overview.loadError')} />
        </PageBody>
      </Page>
    )
  }

  const queues = overview.queues ?? {}
  const commonWarning = queues.plotsWithWarnings?.[0]?.warnings[0]
  const sharedWarning = commonWarning && queues.plotsWithWarnings?.every(plot =>
    plot.warnings.length === 1 && plot.warnings[0] === commonWarning
  ) ? translate(`eudr.errors.${commonWarning}`) : undefined
  const recordUnavailableLabel = translate('eudr.common.recordUnavailable')

  return (
    <Page>
      <PageBody>
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h1 className="text-2xl font-bold tracking-tight">{translate('eudr.overview.title')}</h1>
            <div className="flex flex-wrap items-center gap-3">
              <Button asChild variant="outline" size="sm">
                <a href="#annual-report">{translate('eudr.annualReport.title')}</a>
              </Button>
              <Badge variant="warning">
                {translate('eudr.overview.deadlineCountdown', {
                  daysLeft: overview.deadline.daysLeft,
                  date: formatDeadlineDate(overview.deadline.date, locale),
                })}
              </Badge>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            {overview.mappingsInScope !== undefined ? (
              <Link href="/backend/eudr/product-mappings" className="block">
                <KpiCard
                  title={translate('eudr.overview.kpis.mappingsInScope')}
                  value={overview.mappingsInScope}
                  className="h-full p-3 transition-colors hover:bg-muted/50"
                />
              </Link>
            ) : null}
            {overview.plots ? (
              <Link href="/backend/eudr/plots" className="block">
                <KpiCard
                  title={translate('eudr.overview.kpis.activePlots')}
                  value={overview.plots.active}
                  className="h-full p-3 transition-colors hover:bg-muted/50"
                  footer={(
                    <p className="text-xs text-muted-foreground">
                      {translate('eudr.overview.kpis.plotsWithWarnings', { count: overview.plots.withWarnings })}
                    </p>
                  )}
                />
              </Link>
            ) : null}
            {overview.submissions ? (
              <Link href="/backend/eudr/evidence-submissions" className="block">
                <KpiCard
                  title={translate('eudr.overview.kpis.submissionsCompleteness')}
                  value={typeof overview.submissions.avgCompleteness === 'number'
                    ? Math.round(overview.submissions.avgCompleteness)
                    : null}
                  suffix="%"
                  className="h-full p-3 transition-colors hover:bg-muted/50"
                  footer={(
                    <p className="text-xs text-muted-foreground">
                      {translate('eudr.overview.kpis.submissionsIncomplete', { count: overview.submissions.incomplete })}
                    </p>
                  )}
                />
              </Link>
            ) : null}
            <Link href="/backend/eudr/statements" className="block">
              <KpiCard
                title={translate('eudr.overview.kpis.statements')}
                value={overview.statements.total}
                className="h-full p-3 transition-colors hover:bg-muted/50"
                footer={(
                  <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                    {STATEMENT_STATUSES.filter(status => overview.statements.byStatus[status] > 0).map((status) => (
                      <span key={status}>
                        {translate(`eudr.statementStatus.${status}`)}: {overview.statements.byStatus[status] ?? 0}
                      </span>
                    ))}
                  </div>
                )}
              />
            </Link>
          </div>

          <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-2">
            {queues.incompleteSubmissions ? (
              <QueueCard
                title={translate('eudr.overview.queues.incompleteSubmissions.title')}
                href="/backend/eudr/evidence-submissions"
                emptyLabel={translate('eudr.overview.queues.empty')}
              >
                {queues.incompleteSubmissions.map((item) => (
                  <QueueRow
                    key={item.id}
                    href={item.url}
                    label={item.label ?? recordUnavailableLabel}
                    meta={`${item.completeness}%`}
                  />
                ))}
              </QueueCard>
            ) : null}
            {queues.reviewsDue ? (
              <QueueCard
                title={translate('eudr.overview.queues.reviewsDue.title')}
                href="/backend/eudr/risk-assessments"
                emptyLabel={translate('eudr.overview.queues.empty')}
              >
                {queues.reviewsDue.map((item) => (
                  <QueueRow
                    key={item.id}
                    href={item.url}
                    label={item.label ?? recordUnavailableLabel}
                    meta={formatDate(item.dueAt, locale)}
                    metaClassName={isPastDue(item.dueAt) ? 'text-status-warning-text' : undefined}
                  />
                ))}
              </QueueCard>
            ) : null}
            {queues.amendWindow ? (
              <QueueCard
                title={translate('eudr.overview.queues.amendWindow.title')}
                href="/backend/eudr/statements?status=available"
                emptyLabel={translate('eudr.overview.queues.empty')}
              >
                {queues.amendWindow.map((item) => (
                  <QueueRow
                    key={item.id}
                    href={item.url}
                    label={item.label}
                    meta={translate('eudr.overview.queues.amendWindow.expires', { date: formatDateTime(item.expiresAt, locale) })}
                  />
                ))}
              </QueueCard>
            ) : null}
            {queues.plotsWithWarnings ? (
              <QueueCard
                title={translate('eudr.overview.queues.plotsWithWarnings.title')}
                href="/backend/eudr/plots"
                description={sharedWarning}
                emptyLabel={translate('eudr.overview.queues.empty')}
              >
                {queues.plotsWithWarnings.map((item) => (
                  <QueueRow
                    key={item.id}
                    href={item.url}
                    label={item.label}
                    meta={sharedWarning ? '' : item.warnings.map((code) => translate(`eudr.errors.${code}`)).join(', ')}
                    metaClassName="text-status-warning-text"
                  />
                ))}
              </QueueCard>
            ) : null}
          </div>

          <AnnualReportCard scopeVersion={scopeVersion} />
        </div>
      </PageBody>
    </Page>
  )
}
