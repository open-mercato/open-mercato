'use client'

import * as React from 'react'
import Link from 'next/link'
import { VersionHistoryAction, type VersionHistoryConfig } from '@open-mercato/ui/backend/version-history'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@open-mercato/ui/primitives/table'
import { FileText, ListOrdered } from 'lucide-react'
import { Page, PageBody, PageHeader } from '@open-mercato/ui/backend/Page'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { DataLoader } from '@open-mercato/ui/primitives/DataLoader'
import { KeyIcon } from '@open-mercato/ui/primitives/key-icon'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { RecordNotFoundState, ErrorMessage } from '@open-mercato/ui/backend/detail'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { hasFeature } from '@open-mercato/shared/security/features'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { formatAmountOrBlank, formatAmountUnits, formatPostedDecimal } from '../../../../lib/decimalAmount'
import {
  entryBalance,
  findPeriodForDate,
  formatLongDate,
  formatPeriodLabel,
  type FiscalPeriodSummary,
} from '../../../lib/journalEntryDetail'
import { REVERSE_FEATURES, reverseAvailability } from '../../../lib/reverseEntryAction'
import { ReverseEntryButton } from '../../../lib/ReverseEntryButton'
import { useSelectedOrganizationId } from '../../../lib/selectedOrganization'

type JournalEntryType = 'NORMAL' | 'OPENING' | 'CLOSING' | 'REVERSAL'

type JournalEntryLineRow = {
  id: string
  accountId: string
  accountNumber: string | null
  accountName: string | null
  description?: string | null
  costCenter?: string | null
  debit: string
  credit: string
  currencyId: string
  currencyCode?: string
  exchangeRate: string
  amountCurrency: string
}

type JournalEntryDetail = {
  id: string
  organizationId: string
  sequenceNumber: number
  postedAt: string
  operationDate: string
  documentType: string | null
  documentNumber: string | null
  documentDate: string | null
  postedBy: string | null
  description: string
  type: JournalEntryType
  currencyId: string
  referenceType: string | null
  referenceId: string | null
  lines?: JournalEntryLineRow[]
}

type EntryRef = { id: string; sequenceNumber: number }

type PeriodState = { status: 'loading' } | { status: 'found'; period: FiscalPeriodSummary } | { status: 'none' }

const PERIOD_PAGE_LIMIT = 20
const UNIT_RATE = '1.00000000'

function typeLabel(type: JournalEntryType, t: TranslateFn): string {
  switch (type) {
    case 'NORMAL':
      return t('ledger.journal_entries.type.normal', 'Normal')
    case 'OPENING':
      return t('ledger.journal_entries.type.opening', 'Opening')
    case 'CLOSING':
      return t('ledger.journal_entries.type.closing', 'Closing')
    case 'REVERSAL':
      return t('ledger.journal_entries.type.reversal', 'Reversal')
    default:
      return type
  }
}

type ScopedFiscalPeriod = FiscalPeriodSummary & { organizationId: string }

async function loadPeriods(): Promise<ScopedFiscalPeriod[] | null> {
  const periods: ScopedFiscalPeriod[] = []
  for (let page = 1; page <= PERIOD_PAGE_LIMIT; page += 1) {
    const call = await apiCall<{ items?: ScopedFiscalPeriod[]; totalPages?: number }>(
      `/api/ledger/fiscal-periods?page=${page}&pageSize=100&sortField=startDate&sortDir=asc`,
    )
    if (!call.ok) return null
    periods.push(...(call.result?.items ?? []))
    if (page >= (call.result?.totalPages ?? 1)) break
  }
  return periods
}

function ReadOnlyField({ label, children, className }: { label: string; children: React.ReactNode; className?: string }) {
  return (
    <div className={className}>
      <dt className="mb-1 text-xs font-medium text-muted-foreground">{label}</dt>
      <dd className="flex min-h-10 items-center rounded-md border border-input bg-muted/40 px-3 py-2 text-sm text-foreground">
        {children}
      </dd>
    </div>
  )
}

function SectionCard({ title, children, testId }: { title: string; children: React.ReactNode; testId?: string }) {
  return (
    <section className="space-y-4 rounded-xl border bg-card p-6 text-card-foreground" aria-label={title} data-testid={testId}>
      <h2 className="flex items-center gap-3 text-lg font-medium">
        <FileText className="size-5 text-muted-foreground" aria-hidden="true" />
        {title}
      </h2>
      {children}
    </section>
  )
}

export default function JournalEntryDetailPage({ params }: { params?: { id?: string } }) {
  const t = useT()
  const locale = useLocale()
  const id = params?.id
  const { payload } = useBackendChrome()
  const scopeVersion = useOrganizationScopeVersion()
  const canViewPeriods = hasFeature(payload?.grantedFeatures, 'ledger.periods.view')
  const canViewAccounts = hasFeature(payload?.grantedFeatures, 'ledger.accounts.view')
  const canViewCurrencies = hasFeature(payload?.grantedFeatures, 'currencies.view')
  const canPostEntries = hasFeature(payload?.grantedFeatures, REVERSE_FEATURES[0])
  const canViewEntries = hasFeature(payload?.grantedFeatures, REVERSE_FEATURES[1])
  const selectedOrganizationId = useSelectedOrganizationId()

  const [entry, setEntry] = React.useState<JournalEntryDetail | null>(null)
  const [original, setOriginal] = React.useState<EntryRef | null>(null)
  const [reversal, setReversal] = React.useState<EntryRef | null>(null)
  const historyConfig = React.useMemo<VersionHistoryConfig | null>(
    () => (entry ? { resourceKind: 'ledger.journal_entry', resourceId: entry.id, organizationId: entry.organizationId } : null),
    [entry],
  )
  const [periodState, setPeriodState] = React.useState<PeriodState>({ status: 'loading' })
  const [entryCurrencyCode, setEntryCurrencyCode] = React.useState<string | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [isNotFound, setIsNotFound] = React.useState(false)

  React.useEffect(() => {
    let cancelled = false
    setIsNotFound(false)
    setError(null)
    setOriginal(null)
    setReversal(null)
    async function load() {
      try {
        const response = await apiCall<{ items: JournalEntryDetail[] }>(
          `/api/ledger/journal-entries?id=${encodeURIComponent(String(id))}`,
        )
        if (cancelled) return
        if (response.ok && response.result && response.result.items.length > 0) {
          const loaded = response.result.items[0]
          setEntry(loaded)

          if (loaded.type === 'REVERSAL' && loaded.referenceType === 'journal_entry' && loaded.referenceId) {
            const originalCall = await apiCall<{ items: EntryRef[] }>(
              `/api/ledger/journal-entries?id=${encodeURIComponent(loaded.referenceId)}`,
              undefined,
              { fallback: { items: [] } },
            )
            const item = originalCall.result?.items?.[0]
            if (!cancelled && item) setOriginal({ id: item.id, sequenceNumber: item.sequenceNumber })
          } else if (loaded.type !== 'REVERSAL') {
            const reversalCall = await apiCall<{ items: EntryRef[] }>(
              `/api/ledger/journal-entries?type=REVERSAL&referenceId=${encodeURIComponent(loaded.id)}&pageSize=1`,
              undefined,
              { fallback: { items: [] } },
            )
            const item = reversalCall.result?.items?.[0]
            if (!cancelled && item) setReversal({ id: item.id, sequenceNumber: item.sequenceNumber })
          }
        } else if (!response.ok) {
          setError(t('ledger.journal_entries.detail.errors.load', 'Failed to load this journal entry'))
        } else {
          setIsNotFound(true)
        }
      } catch {
        if (!cancelled) setError(t('ledger.journal_entries.detail.errors.load', 'Failed to load this journal entry'))
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    load()
    return () => {
      cancelled = true
    }
  }, [id, t, scopeVersion])

  React.useEffect(() => {
    if (!entry) return
    let cancelled = false
    if (!canViewPeriods) {
      setPeriodState({ status: 'none' })
      return
    }
    loadPeriods()
      .then((periods) => {
        if (cancelled) return
        const period = periods ? findPeriodForDate(periods, entry.operationDate, entry.organizationId) : null
        setPeriodState(period ? { status: 'found', period } : { status: 'none' })
      })
      .catch(() => {
        if (!cancelled) setPeriodState({ status: 'none' })
      })
    return () => {
      cancelled = true
    }
  }, [entry, canViewPeriods, scopeVersion])

  React.useEffect(() => {
    if (!entry) return
    const fromLines = (entry.lines ?? []).find((line) => line.currencyId === entry.currencyId && line.currencyCode && line.currencyCode !== line.currencyId)
    if (fromLines?.currencyCode) {
      setEntryCurrencyCode(fromLines.currencyCode)
      return
    }
    if (!canViewCurrencies) return
    let cancelled = false
    apiCall<{ items?: Array<{ id: string; code?: string }> }>(
      `/api/currencies/currencies?id=${encodeURIComponent(entry.currencyId)}`,
      undefined,
      { fallback: { items: [] } },
    )
      .then((call) => {
        const code = call.ok ? call.result?.items?.find((item) => item.id === entry.currencyId)?.code : undefined
        if (!cancelled && code) setEntryCurrencyCode(code)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [entry, canViewCurrencies])

  if (loading) {
    return (
      <Page>
        <PageBody>
          <DataLoader isLoading loadingMessage={t('ledger.journal_entries.detail.loading', 'Loading journal entry…')}>
            <></>
          </DataLoader>
        </PageBody>
      </Page>
    )
  }

  if (isNotFound) {
    return (
      <Page>
        <PageBody>
          <RecordNotFoundState
            label={t('ledger.journal_entries.detail.errors.notFound', 'Journal entry not found.')}
            backHref="/backend/ledger/journal-entries"
            backLabel={t('ledger.journal_entries.detail.backToList', 'Back to journal entries')}
          />
        </PageBody>
      </Page>
    )
  }

  if (error || !entry) {
    return (
      <Page>
        <PageBody>
          <ErrorMessage
            label={error ?? t('ledger.journal_entries.detail.errors.notFound', 'Journal entry not found.')}
          />
        </PageBody>
      </Page>
    )
  }

  const lines = entry.lines ?? []
  const balance = entryBalance(lines)
  const showCostCenter = lines.some((line) => typeof line.costCenter === 'string' && line.costCenter.length > 0)
  const showOriginalCurrency = lines.some((line) => line.exchangeRate !== UNIT_RATE)
  const documentParts = [entry.documentType, entry.documentNumber].filter(Boolean).join(' ')
  const reference = documentParts
    ? `${documentParts}${entry.documentDate ? ` (${formatLongDate(entry.documentDate, locale)})` : ''}`
    : '—'
  const typeText = typeLabel(entry.type, t)
  const reverse = reverseAvailability({
    entry,
    hasReversal: reversal !== null,
    canPost: canPostEntries,
    canView: canViewEntries,
    selectedOrganizationId,
  })

  return (
    <Page>
      <PageHeader
        appearance="page"
        title={t('ledger.journal_entries.detail.title', 'Journal entry #{{number}}', { number: entry.sequenceNumber })}
        description={t('ledger.journal_entries.detail.subtitle', '{{type}} · {{description}}', {
          type: typeText,
          description: entry.description,
        })}
        leading={(
          <KeyIcon size={48}>
            <FileText aria-hidden="true" />
          </KeyIcon>
        )}
      />
      <PageBody>
        <div className="space-y-4">
          <SectionCard title={t('ledger.journal_entries.detail.document.title', 'Document details')} testId="journal-entry-document">
            <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <ReadOnlyField label={t('ledger.journal_entries.detail.field.type', 'Entry type')}>{typeText}</ReadOnlyField>
              <ReadOnlyField label={t('ledger.journal_entries.detail.field.operationDate', 'Operation date')}>
                {formatLongDate(entry.operationDate, locale)}
              </ReadOnlyField>
              <ReadOnlyField label={t('ledger.journal_entries.detail.field.postingDate', 'Posting date')}>
                {formatLongDate(entry.postedAt, locale)}
              </ReadOnlyField>
              <ReadOnlyField label={t('ledger.journal_entries.detail.field.period', 'Period')}>
                {periodState.status === 'found'
                  ? formatPeriodLabel(periodState.period, locale)
                  : periodState.status === 'loading' ? '…' : '—'}
              </ReadOnlyField>
              <ReadOnlyField className="lg:col-span-2" label={t('ledger.journal_entries.detail.field.description', 'Entry description')}>
                {entry.description}
              </ReadOnlyField>
              <ReadOnlyField label={t('ledger.journal_entries.detail.field.reference', 'Reference')}>{reference}</ReadOnlyField>
              <div className="grid grid-cols-2 gap-4">
                <ReadOnlyField label={t('ledger.journal_entries.detail.field.currency', 'Currency')}>
                  {entryCurrencyCode ?? entry.currencyId}
                </ReadOnlyField>
                <ReadOnlyField label={t('ledger.journal_entries.detail.field.number', 'Number')}>{entry.sequenceNumber}</ReadOnlyField>
              </div>
              {original ? (
                <ReadOnlyField label={t('ledger.journal_entries.detail.field.reverses', 'Reverses entry')}>
                  <Link className="text-primary underline" href={`/backend/ledger/journal-entries/${encodeURIComponent(original.id)}`}>
                    #{original.sequenceNumber}
                  </Link>
                </ReadOnlyField>
              ) : null}
              {reversal ? (
                <ReadOnlyField label={t('ledger.journal_entries.detail.field.reversedBy', 'Reversed by entry')}>
                  <Link className="text-primary underline" href={`/backend/ledger/journal-entries/${encodeURIComponent(reversal.id)}`}>
                    #{reversal.sequenceNumber}
                  </Link>
                </ReadOnlyField>
              ) : null}
              {entry.postedBy ? (
                <ReadOnlyField label={t('ledger.journal_entries.detail.field.postedBy', 'Posted by')}>
                  <span className="font-mono text-xs">{entry.postedBy}</span>
                </ReadOnlyField>
              ) : null}
            </dl>
            {periodState.status === 'found' ? (
              <div>
                <StatusBadge variant={periodState.period.isLocked ? 'neutral' : 'success'} dot>
                  {periodState.period.isLocked
                    ? t('ledger.journal_entries.detail.period.locked', 'Period locked')
                    : t('ledger.journal_entries.detail.period.open', 'Period open')}
                </StatusBadge>
              </div>
            ) : null}
          </SectionCard>

          <SectionCard title={t('ledger.journal_entries.detail.lines.title', 'Entry lines')} testId="journal-entry-lines">
            <div className="overflow-x-auto">
              <Table>
                <TableHeader className="text-xs">
                  <TableRow>
                    <TableHead className="w-8 px-2 py-2">#</TableHead>
                    <TableHead className="px-3 py-2">{t('ledger.journal_entries.detail.lines.columns.account', 'Account')}</TableHead>
                    <TableHead className="px-3 py-2">{t('ledger.journal_entries.detail.lines.columns.description', 'Line description')}</TableHead>
                    {showCostCenter ? (
                      <TableHead className="px-3 py-2">{t('ledger.journal_entries.detail.lines.columns.costCenter', 'Cost center')}</TableHead>
                    ) : null}
                    <TableHead className="px-3 py-2 text-right">{t('ledger.journal_entries.detail.lines.columns.debit', 'Debit')}</TableHead>
                    <TableHead className="px-3 py-2 text-right">{t('ledger.journal_entries.detail.lines.columns.credit', 'Credit')}</TableHead>
                    {showOriginalCurrency ? (
                      <>
                        <TableHead className="px-3 py-2">{t('ledger.journal_entries.detail.lines.columns.currency', 'Currency')}</TableHead>
                        <TableHead className="px-3 py-2 text-right">{t('ledger.journal_entries.detail.lines.columns.exchangeRate', 'Exchange rate')}</TableHead>
                        <TableHead className="px-3 py-2 text-right">{t('ledger.journal_entries.detail.lines.columns.originalAmount', 'Original amount')}</TableHead>
                      </>
                    ) : null}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {lines.map((line, index) => (
                    <TableRow key={line.id}>
                      <TableCell className="px-2 py-3 text-xs text-muted-foreground">{index + 1}</TableCell>
                      <TableCell className="px-3 py-3">
                        <span className="font-mono">{line.accountNumber ?? line.accountId}</span>
                        {line.accountName ? <span> {line.accountName}</span> : null}
                      </TableCell>
                      <TableCell className="px-3 py-3">{line.description || '—'}</TableCell>
                      {showCostCenter ? <TableCell className="px-3 py-3">{line.costCenter || '—'}</TableCell> : null}
                      <TableCell className="px-3 py-3 text-right font-mono tabular-nums">{formatAmountOrBlank(line.debit, locale)}</TableCell>
                      <TableCell className="px-3 py-3 text-right font-mono tabular-nums">{formatAmountOrBlank(line.credit, locale)}</TableCell>
                      {showOriginalCurrency ? (
                        <>
                          <TableCell className="px-3 py-3">{line.currencyCode || line.currencyId}</TableCell>
                          <TableCell className="px-3 py-3 text-right font-mono tabular-nums">{formatPostedDecimal(line.exchangeRate, locale)}</TableCell>
                          <TableCell className="px-3 py-3 text-right font-mono tabular-nums">{formatPostedDecimal(line.amountCurrency, locale)}</TableCell>
                        </>
                      ) : null}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
            <div
              className="flex flex-wrap items-center gap-6 rounded-md border px-4 py-4"
              data-testid="journal-entry-totals"
            >
              <div>
                <div className="text-xs font-medium text-muted-foreground">{t('ledger.journal_entries.detail.totals.debit', 'Debit')}</div>
                <div className="text-lg font-semibold tabular-nums" data-testid="journal-entry-total-debit">{formatAmountUnits(balance.debit, locale)}</div>
              </div>
              <div>
                <div className="text-xs font-medium text-muted-foreground">{t('ledger.journal_entries.detail.totals.credit', 'Credit')}</div>
                <div className="text-lg font-semibold tabular-nums" data-testid="journal-entry-total-credit">{formatAmountUnits(balance.credit, locale)}</div>
              </div>
              <div>
                <div className="text-xs font-medium text-muted-foreground">{t('ledger.journal_entries.detail.totals.difference', 'Difference')}</div>
                <div
                  className={balance.balanced ? 'text-lg font-semibold tabular-nums text-primary' : 'text-lg font-semibold tabular-nums text-status-error-text'}
                  data-testid="journal-entry-total-difference"
                >
                  {formatAmountUnits(balance.difference, locale)}
                </div>
              </div>
              <div className="ml-auto">
                {balance.balanced ? (
                  <StatusBadge variant="success" dot>
                    {t('ledger.journal_entries.detail.totals.balanced', 'Balanced')}
                  </StatusBadge>
                ) : (
                  <StatusBadge variant="error" dot>
                    {t('ledger.journal_entries.detail.totals.unbalanced', 'Not balanced')}
                  </StatusBadge>
                )}
              </div>
            </div>
            {balance.balanced ? null : (
              <Alert status="warning">
                <AlertDescription>
                  {t(
                    'ledger.journal_entries.detail.totals.unbalancedHint',
                    'Debit and credit of this entry differ by {{difference}}. A posted entry must balance; report this entry to an administrator.',
                    { difference: formatAmountUnits(balance.difference, locale) },
                  )}
                </AlertDescription>
              </Alert>
            )}
          </SectionCard>

          <div className="flex flex-wrap items-start gap-3">
            {canViewAccounts ? (
              <Button variant="outline" asChild>
                <Link href="/backend/ledger/accounts">
                  <ListOrdered className="size-4" aria-hidden="true" />
                  {t('ledger.journal_entries.detail.links.chartOfAccounts', 'Open chart of accounts')}
                </Link>
              </Button>
            ) : null}
            <VersionHistoryAction config={historyConfig} t={t} autoCheckAcl />
            {reverse.visible ? (
              <ReverseEntryButton
                entry={entry}
                disabledReason={reverse.disabledReason}
                reversalSequenceNumber={reversal?.sequenceNumber ?? null}
              />
            ) : null}
          </div>
        </div>
      </PageBody>
    </Page>
  )
}
