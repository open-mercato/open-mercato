'use client'

import * as React from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Plus, ScrollText, Trash2 } from 'lucide-react'
import { Page, PageBody, PageHeader } from '@open-mercato/ui/backend/Page'
import { Button } from '@open-mercato/ui/primitives/button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { KeyIcon } from '@open-mercato/ui/primitives/key-icon'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { DataLoader } from '@open-mercato/ui/primitives/DataLoader'
import { DatePicker } from '@open-mercato/ui/primitives/date-picker'
import { ComboboxInput, type ComboboxOption } from '@open-mercato/ui/backend/inputs/ComboboxInput'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from '@open-mercato/ui/primitives/table'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { hasFeature } from '@open-mercato/shared/security/features'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { formatAmountUnits } from '../../../../lib/decimalAmount'
import { loadLedgerAccountLabelsByIds, loadLedgerAccountOptions } from '../../../lib/optionLoaders'
import { readRecentAccountIds, rememberRecentAccounts, withRecentAccountsFirst } from '../../../../lib/recentAccounts'
import { OrganizationRequiredNotice } from '../../../lib/OrganizationRequiredNotice'
import { useSelectedOrganizationId } from '../../../lib/selectedOrganization'
import { acquireIdempotencyKey, readIdempotencyErrorCode, releaseIdempotencyKey, settlesIntent } from '../../../lib/idempotencyKey'
import {
  addLine,
  buildManualJournalEntryPayload,
  createInitialFormState,
  DESCRIPTION_MAX_LENGTH,
  DOCUMENT_NUMBER_MAX_LENGTH,
  DOCUMENT_TYPE_MAX_LENGTH,
  isBlankLine,
  removeLine,
  summarizeJournalEntryForm,
  todayIsoDate,
  updateHeader,
  updateLine,
  type FormProblem,
  type JournalEntryFormHeader,
  type JournalEntryFormLine,
  type JournalEntryFormState,
  type LineProblem,
} from '../../../lib/journalEntryForm'
import {
  MANUAL_ENTRY_INTENT,
  NO_MANUAL_ENTRY_ERRORS,
  calendarDateToDate,
  dateToCalendarDate,
  mapManualEntryErrors,
  type ManualEntryErrors,
} from '../../../lib/journalEntryFormErrors'

type BaseCurrency = { code: string; decimalPlaces: number }
type CurrencyListItem = { id?: string; code?: string; decimalPlaces?: number; organizationId?: string }
type PostResponse = { journalEntryId?: string; sequenceNumber?: number; error?: string; details?: unknown }
type Translate = ReturnType<typeof useT>

const MUTATION_CONTEXT_ID = 'ledger-manual-journal-entry'
const FALLBACK_DECIMAL_PLACES = 2
const MAX_DECIMAL_PLACES = 4

function lineProblemMessage(problem: LineProblem, t: Translate, decimalPlaces: number): string {
  switch (problem) {
    case 'accountMissing':
      return t('ledger.journal_entries.create.lineProblem.accountMissing', 'Choose an account.')
    case 'amountMissing':
      return t('ledger.journal_entries.create.lineProblem.amountMissing', 'Enter a debit or a credit amount.')
    case 'bothSides':
      return t('ledger.journal_entries.create.lineProblem.bothSides', 'Enter either a debit or a credit, not both.')
    case 'debitInvalid':
    case 'creditInvalid':
    default:
      return t('ledger.journal_entries.create.lineProblem.amountInvalid', 'Enter a positive amount with at most {{places}} decimal places.', {
        places: decimalPlaces,
      })
  }
}

function headerProblem(problem: FormProblem, t: Translate): { field: keyof JournalEntryFormHeader; message: string } | null {
  switch (problem) {
    case 'operationDateMissing':
    case 'operationDateInvalid':
      return { field: 'operationDate', message: t('ledger.journal_entries.create.problem.operationDate', 'Choose the operation date.') }
    case 'documentDateInvalid':
      return { field: 'documentDate', message: t('ledger.journal_entries.create.problem.documentDate', 'Choose a valid document date or leave it empty.') }
    case 'descriptionMissing':
      return { field: 'description', message: t('ledger.journal_entries.create.problem.descriptionMissing', 'Enter a description.') }
    case 'descriptionTooLong':
      return {
        field: 'description',
        message: t('ledger.journal_entries.create.problem.descriptionTooLong', 'The description can have at most {{max}} characters.', { max: DESCRIPTION_MAX_LENGTH }),
      }
    case 'documentTypeTooLong':
      return {
        field: 'documentType',
        message: t('ledger.journal_entries.create.problem.documentTypeTooLong', 'The document type can have at most {{max}} characters.', { max: DOCUMENT_TYPE_MAX_LENGTH }),
      }
    case 'documentNumberTooLong':
      return {
        field: 'documentNumber',
        message: t('ledger.journal_entries.create.problem.documentNumberTooLong', 'The document number can have at most {{max}} characters.', { max: DOCUMENT_NUMBER_MAX_LENGTH }),
      }
    default:
      return null
  }
}

function FieldError({ id, message }: { id: string; message?: string | null }) {
  if (!message) return null
  return (
    <p id={id} className="text-sm text-status-error-text" role="alert">
      {message}
    </p>
  )
}

function sentLineKeys(lines: readonly JournalEntryFormLine[]): string[] {
  return lines.filter((line) => !isBlankLine(line)).map((line) => line.key)
}

export default function CreateManualJournalEntryPage() {
  const t = useT()
  const locale = useLocale()
  const router = useRouter()
  const { payload } = useBackendChrome()
  const canPost =
    hasFeature(payload?.grantedFeatures, 'ledger.entries.post') && hasFeature(payload?.grantedFeatures, 'ledger.accounts.view')
  const canReadCurrencies = hasFeature(payload?.grantedFeatures, 'currencies.view')
  const organizationId = useSelectedOrganizationId()
  const organizationName = payload?.currentOrganization?.name ?? ''
  const scopeVersion = useOrganizationScopeVersion()

  const [form, setForm] = React.useState<JournalEntryFormState>(() => createInitialFormState(todayIsoDate()))
  const [touched, setTouched] = React.useState(false)
  const [serverErrors, setServerErrors] = React.useState<ManualEntryErrors>(NO_MANUAL_ENTRY_ERRORS)
  const [baseCurrency, setBaseCurrency] = React.useState<BaseCurrency | null>(null)
  const [submitting, setSubmitting] = React.useState(false)
  const submittingRef = React.useRef(false)
  const accountLabels = React.useRef(new Map<string, string>())

  React.useEffect(() => {
    setForm(createInitialFormState(todayIsoDate()))
    setTouched(false)
    setServerErrors(NO_MANUAL_ENTRY_ERRORS)
    accountLabels.current.clear()
  }, [scopeVersion, organizationId])

  React.useEffect(() => {
    setBaseCurrency(null)
    if (!organizationId || !canReadCurrencies) return
    let cancelled = false
    apiCall<{ items?: CurrencyListItem[] }>('/api/currencies/currencies?isBase=true&page=1&pageSize=100', undefined, {
      fallback: { items: [] },
    }).then((call) => {
      if (cancelled) return
      const match = (call.result?.items ?? []).find((item) => item.organizationId === organizationId && item.code)
      if (!match) return
      const places = Number(match.decimalPlaces)
      setBaseCurrency({
        code: String(match.code),
        decimalPlaces: Number.isInteger(places) && places >= 0 && places <= MAX_DECIMAL_PLACES ? places : FALLBACK_DECIMAL_PLACES,
      })
    })
    return () => {
      cancelled = true
    }
  }, [organizationId, scopeVersion, canReadCurrencies])

  const decimalPlaces = baseCurrency?.decimalPlaces ?? FALLBACK_DECIMAL_PLACES
  const currencyCode = baseCurrency?.code ?? ''
  const summary = React.useMemo(() => summarizeJournalEntryForm(form, { decimalPlaces }), [form, decimalPlaces])
  const toDisplay = React.useCallback(
    (units: bigint) => formatAmountUnits(units * 10n ** BigInt(MAX_DECIMAL_PLACES - decimalPlaces), locale),
    [decimalPlaces, locale],
  )

  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const { runMutation, retryLastMutation } = useGuardedMutation<{
    formId: string
    resourceKind: string
    resourceId: string
    retryLastMutation: () => Promise<boolean>
  }>({
    contextId: MUTATION_CONTEXT_ID,
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })

  const editHeader = (patch: Partial<JournalEntryFormHeader>) => {
    setForm((current) => updateHeader(current, patch))
    setServerErrors(NO_MANUAL_ENTRY_ERRORS)
  }

  const editLine = (key: string, patch: Parameters<typeof updateLine>[2]) => {
    setForm((current) => updateLine(current, key, patch))
    setServerErrors(NO_MANUAL_ENTRY_ERRORS)
  }

  const loadAccounts = React.useCallback(
    async (query?: string): Promise<ComboboxOption[]> => {
      const loaded = await loadLedgerAccountOptions(query, { organizationId })
      const options = loaded.map((option) => ({ value: String(option.value), label: String(option.label) }))
      const recentIds = !query?.trim() && organizationId ? readRecentAccountIds(organizationId) : []
      const missingIds = recentIds.filter((id) => !options.some((option) => option.value === id))
      const recentLabels = missingIds.length ? await loadLedgerAccountLabelsByIds(missingIds) : {}
      const ordered = withRecentAccountsFirst(options, recentIds, recentLabels)
      for (const option of ordered) accountLabels.current.set(option.value, option.label)
      return ordered
    },
    [organizationId],
  )

  const submit = async () => {
    setTouched(true)
    if (submittingRef.current || !canPost || !organizationId) return
    const body = buildManualJournalEntryPayload(form, { decimalPlaces })
    if (!body) return
    submittingRef.current = true
    const confirmed = await confirm({
      title: t('ledger.journal_entries.create.confirm.title', 'Post the journal entry?'),
      text: t(
        'ledger.journal_entries.create.confirm.text',
        'The entry will be posted to the general ledger. This cannot be undone; it can only be corrected by a reversal.',
      ),
      confirmText: t('ledger.journal_entries.create.confirm.confirm', 'Post'),
    }).catch(() => false)
    if (!confirmed) {
      submittingRef.current = false
      return
    }
    setSubmitting(true)
    setServerErrors(NO_MANUAL_ENTRY_ERRORS)
    const lineKeys = sentLineKeys(form.lines)
    try {
      const idempotencyKey = await acquireIdempotencyKey(MANUAL_ENTRY_INTENT, body)
      await runMutation({
        operation: async () => {
          const call = await apiCall<PostResponse>('/api/ledger/journal-entries', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
            body: JSON.stringify(body),
          })
          if (settlesIntent(call.status, readIdempotencyErrorCode(call.result))) releaseIdempotencyKey(MANUAL_ENTRY_INTENT)
          const journalEntryId = call.ok ? call.result?.journalEntryId : undefined
          if (journalEntryId) {
            rememberRecentAccounts(organizationId, body.lines.map((line) => line.accountId))
            flash(t('ledger.journal_entries.create.flash.posted', 'Journal entry no. {{number}} posted', { number: call.result?.sequenceNumber ?? '' }), 'success')
            router.push(`/backend/ledger/journal-entries/${encodeURIComponent(journalEntryId)}`)
            return
          }
          setServerErrors(mapManualEntryErrors(call.status, call.result, lineKeys, t))
        },
        context: { formId: MUTATION_CONTEXT_ID, resourceKind: 'ledger.journal_entry', resourceId: '', retryLastMutation },
        mutationPayload: body,
      })
    } catch {
      setServerErrors({ ...NO_MANUAL_ENTRY_ERRORS, form: t('ledger.journal_entries.create.error.generic', 'The journal entry could not be posted. Try again.') })
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }

  if (!payload || organizationId === undefined) {
    return (
      <Page>
        <PageBody>
          <DataLoader isLoading loadingMessage={t('ledger.journal_entries.create.loading', 'Loading…')}>
            {null}
          </DataLoader>
        </PageBody>
      </Page>
    )
  }

  if (!canPost) {
    return (
      <Page>
        <PageBody>
          <Alert status="warning" data-testid="ledger-manual-entry-forbidden">
            <AlertTitle>{t('ledger.journal_entries.create.forbidden.title', 'You cannot post journal entries')}</AlertTitle>
            <AlertDescription>
              {t('ledger.journal_entries.create.forbidden.description', 'Posting requires the “Post and reverse journal entries” and “View chart of accounts” permissions.')}
            </AlertDescription>
          </Alert>
        </PageBody>
      </Page>
    )
  }

  if (organizationId === null) {
    return (
      <Page>
        <PageBody>
          <OrganizationRequiredNotice
            testId="ledger-manual-entry-organization-required"
            title={t('ledger.journal_entries.create.organizationRequired.title', 'Choose one organization')}
            description={t(
              'ledger.journal_entries.create.organizationRequired.description',
              'A journal entry is posted in one organization. Choose it in the organization switcher.',
            )}
          />
        </PageBody>
      </Page>
    )
  }

  const headerErrors: Partial<Record<keyof JournalEntryFormHeader, string>> = { ...serverErrors.header }
  if (touched) {
    for (const problem of summary.problems) {
      const mapped = headerProblem(problem, t)
      if (mapped && !headerErrors[mapped.field]) headerErrors[mapped.field] = mapped.message
    }
  }
  const absoluteDifference = summary.differenceUnits < 0n ? -summary.differenceUnits : summary.differenceUnits
  const balanceMessage = summary.filledLineCount < 2
    ? t('ledger.journal_entries.create.balance.tooFewLines', 'Add at least two lines.')
    : summary.balanced
      ? t('ledger.journal_entries.create.balance.balanced', 'Balanced')
      : t('ledger.journal_entries.create.balance.notBalanced', 'Not balanced')
  const isBalanced = summary.balanced && summary.filledLineCount >= 2
  const postDisabled = submitting || !summary.canPost
  const postBlockers: string[] = []
  if (!summary.canPost && (touched || summary.filledLineCount > 0)) {
    for (const problem of summary.problems) {
      const mapped = headerProblem(problem, t)
      if (mapped) postBlockers.push(mapped.message)
    }
    if (summary.problems.includes('tooFewLines')) postBlockers.push(t('ledger.journal_entries.create.balance.tooFewLines', 'Add at least two lines.'))
    if (summary.problems.includes('notBalanced') && summary.differenceUnits !== 0n) {
      postBlockers.push(currencyCode
        ? t('ledger.journal_entries.create.blockers.notBalanced', 'Debits and credits differ by {{amount}} {{currency}}.', {
            amount: toDisplay(absoluteDifference),
            currency: currencyCode,
          })
        : t('ledger.journal_entries.create.blockers.notBalancedNoCurrency', 'Debits and credits differ by {{amount}}.', {
            amount: toDisplay(absoluteDifference),
          }))
    }
    form.lines.forEach((line, index) => {
      for (const problem of summary.lineProblems[line.key] ?? []) {
        postBlockers.push(t('ledger.journal_entries.create.blockers.line', 'Line {{line}}: {{problem}}', {
          line: index + 1,
          problem: lineProblemMessage(problem, t, decimalPlaces),
        }))
      }
    })
  }

  return (
    <Page>
      <PageHeader
        appearance="page"
        title={t('ledger.journal_entries.create.title', 'New journal entry')}
        description={t('ledger.journal_entries.create.subtitle', 'Organization: {{organization}}', { organization: organizationName })}
        leading={(
          <KeyIcon size={48}>
            <ScrollText aria-hidden="true" />
          </KeyIcon>
        )}
      />
      <PageBody>
        <form
          className="space-y-6"
          data-testid="ledger-manual-entry-form"
          noValidate
          onSubmit={(event) => {
            event.preventDefault()
            void submit()
          }}
        >
          <section className="space-y-4 rounded-lg border border-border bg-card p-4">
            <h2 className="text-base font-semibold">{t('ledger.journal_entries.create.section.details', 'Entry details')}</h2>
            <div className="grid gap-4 md:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="manual-entry-operation-date">{t('ledger.journal_entries.create.field.operationDate', 'Operation date')}</Label>
                <DatePicker
                  id="manual-entry-operation-date"
                  value={calendarDateToDate(form.header.operationDate)}
                  onChange={(value) => editHeader({ operationDate: dateToCalendarDate(value) })}
                  required
                />
                <FieldError id="manual-entry-operation-date-error" message={headerErrors.operationDate} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="manual-entry-document-date">{t('ledger.journal_entries.create.field.documentDate', 'Document date')}</Label>
                <DatePicker
                  id="manual-entry-document-date"
                  value={calendarDateToDate(form.header.documentDate)}
                  onChange={(value) => editHeader({ documentDate: dateToCalendarDate(value) })}
                  showClearButton
                />
                <FieldError id="manual-entry-document-date-error" message={headerErrors.documentDate} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="manual-entry-document-type">{t('ledger.journal_entries.create.field.documentType', 'Document type')}</Label>
                <Input
                  id="manual-entry-document-type"
                  value={form.header.documentType}
                  maxLength={DOCUMENT_TYPE_MAX_LENGTH}
                  onChange={(event) => editHeader({ documentType: event.target.value })}
                />
                <FieldError id="manual-entry-document-type-error" message={headerErrors.documentType} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="manual-entry-document-number">{t('ledger.journal_entries.create.field.documentNumber', 'Document number')}</Label>
                <Input
                  id="manual-entry-document-number"
                  value={form.header.documentNumber}
                  maxLength={DOCUMENT_NUMBER_MAX_LENGTH}
                  onChange={(event) => editHeader({ documentNumber: event.target.value })}
                />
                <FieldError id="manual-entry-document-number-error" message={headerErrors.documentNumber} />
              </div>
              <div className="space-y-1 md:col-span-2">
                <Label htmlFor="manual-entry-description">{t('ledger.journal_entries.create.field.description', 'Description')}</Label>
                <Textarea
                  id="manual-entry-description"
                  value={form.header.description}
                  maxLength={DESCRIPTION_MAX_LENGTH}
                  required
                  onChange={(event) => editHeader({ description: event.target.value })}
                />
                <FieldError id="manual-entry-description-error" message={headerErrors.description} />
              </div>
            </div>
          </section>

          <section className="space-y-4 rounded-lg border border-border bg-card p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-base font-semibold">{t('ledger.journal_entries.create.section.lines', 'Lines')}</h2>
              <span data-testid="ledger-manual-entry-balance" aria-live="polite">
                <StatusBadge variant={isBalanced ? 'success' : 'warning'} dot>
                  {balanceMessage}
                </StatusBadge>
              </span>
            </div>
            <div className="overflow-x-auto">
              <Table className="min-w-160" data-testid="ledger-manual-entry-lines">
                <TableHeader>
                  <TableRow className="border-b border-border text-left text-muted-foreground">
                    <TableHead className="w-10 py-2 pr-2 font-medium">#</TableHead>
                    <TableHead className="py-2 pr-2 font-medium">{t('ledger.journal_entries.create.column.account', 'Account')}</TableHead>
                    <TableHead className="w-40 py-2 pr-2 text-right font-medium">
                      {t('ledger.journal_entries.create.column.debit', 'Debit {{currency}}', { currency: currencyCode })}
                    </TableHead>
                    <TableHead className="w-40 py-2 pr-2 text-right font-medium">
                      {t('ledger.journal_entries.create.column.credit', 'Credit {{currency}}', { currency: currencyCode })}
                    </TableHead>
                    <TableHead className="w-12 py-2">
                      <span className="sr-only">{t('ledger.journal_entries.create.column.actions', 'Actions')}</span>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {form.lines.map((line, index) => {
                    const showLocal = touched || line.debit.trim() !== '' || line.credit.trim() !== ''
                    const localMessages = showLocal
                      ? (summary.lineProblems[line.key] ?? []).map((problem) => lineProblemMessage(problem, t, decimalPlaces))
                      : []
                    const messages = [...new Set([...localMessages, ...(serverErrors.lines[line.key] ?? [])])]
                    const lineNumber = index + 1
                    return (
                      <React.Fragment key={line.key}>
                        <TableRow className="align-top" data-testid={`ledger-manual-entry-line-${index}`}>
                          <TableCell className="py-2 pr-2 pt-4 text-muted-foreground">{lineNumber}</TableCell>
                          <TableCell className="py-2 pr-2">
                            <ComboboxInput
                              id={`manual-entry-line-${index}-account`}
                              value={line.accountId ?? ''}
                              onChange={(next) => editLine(line.key, { accountId: next || null })}
                              loadSuggestions={loadAccounts}
                              resolveLabel={(value) => accountLabels.current.get(value) ?? value}
                              placeholder={t('ledger.journal_entries.create.placeholder.account', 'Search by account number or name')}
                              allowCustomValues={false}
                              clearable
                            />
                          </TableCell>
                          <TableCell className="py-2 pr-2">
                            <Input
                              id={`manual-entry-line-${index}-debit`}
                              aria-label={t('ledger.journal_entries.create.aria.debit', 'Debit, line {{line}}', { line: lineNumber })}
                              inputMode="decimal"
                              className="text-right tabular-nums"
                              value={line.debit}
                              onChange={(event) => editLine(line.key, { debit: event.target.value })}
                            />
                          </TableCell>
                          <TableCell className="py-2 pr-2">
                            <Input
                              id={`manual-entry-line-${index}-credit`}
                              aria-label={t('ledger.journal_entries.create.aria.credit', 'Credit, line {{line}}', { line: lineNumber })}
                              inputMode="decimal"
                              className="text-right tabular-nums"
                              value={line.credit}
                              onChange={(event) => editLine(line.key, { credit: event.target.value })}
                            />
                          </TableCell>
                          <TableCell className="py-2">
                            <IconButton
                              type="button"
                              variant="ghost"
                              aria-label={t('ledger.journal_entries.create.action.removeLine', 'Remove line {{line}}', { line: lineNumber })}
                              disabled={form.lines.length <= 2}
                              onClick={() => {
                                setForm((current) => removeLine(current, line.key))
                                setServerErrors(NO_MANUAL_ENTRY_ERRORS)
                              }}
                            >
                              <Trash2 aria-hidden="true" />
                            </IconButton>
                          </TableCell>
                        </TableRow>
                        {messages.length > 0 ? (
                          <TableRow data-testid={`ledger-manual-entry-line-${index}-errors`}>
                            <TableCell />
                            <TableCell colSpan={4} className="pb-2">
                              {messages.map((message) => (
                                <p key={message} className="text-sm text-status-error-text" role="alert">
                                  {message}
                                </p>
                              ))}
                            </TableCell>
                          </TableRow>
                        ) : null}
                      </React.Fragment>
                    )
                  })}
                </TableBody>
                <TableFooter>
                  <TableRow className="border-t border-border font-medium">
                    <TableCell />
                    <TableCell className="py-2 pr-2">{t('ledger.journal_entries.create.totals', 'Totals')}</TableCell>
                    <TableCell className="py-2 pr-2 text-right tabular-nums" data-testid="ledger-manual-entry-total-debit">
                      {toDisplay(summary.totalDebitUnits)}
                    </TableCell>
                    <TableCell className="py-2 pr-2 text-right tabular-nums" data-testid="ledger-manual-entry-total-credit">
                      {toDisplay(summary.totalCreditUnits)}
                    </TableCell>
                    <TableCell />
                  </TableRow>
                </TableFooter>
              </Table>
            </div>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setForm((current) => addLine(current))
                setServerErrors(NO_MANUAL_ENTRY_ERRORS)
              }}
            >
              <Plus className="mr-2 h-4 w-4" aria-hidden="true" />
              {t('ledger.journal_entries.create.action.addLine', 'Add line')}
            </Button>
          </section>

          {postBlockers.length > 0 && !submitting ? (
            <Alert status="warning" data-testid="ledger-manual-entry-blockers">
              <AlertTitle>{t('ledger.journal_entries.create.blockers.title', 'Cannot post yet')}</AlertTitle>
              <AlertDescription>
                <ul className="list-disc space-y-1 pl-5">
                  {[...new Set(postBlockers)].map((message) => (
                    <li key={message}>{message}</li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          ) : null}

          {serverErrors.form ? (
            <Alert status="error" data-testid="ledger-manual-entry-error">
              <AlertDescription>{serverErrors.form}</AlertDescription>
            </Alert>
          ) : null}

          <div className="flex flex-wrap justify-end gap-2">
            <Button asChild variant="outline">
              <Link href="/backend/ledger/journal-entries">{t('ledger.journal_entries.create.action.cancel', 'Cancel')}</Link>
            </Button>
            <Button type="submit" disabled={postDisabled} data-testid="ledger-manual-entry-post">
              {submitting
                ? t('ledger.journal_entries.create.action.posting', 'Posting…')
                : t('ledger.journal_entries.create.action.post', 'Post')}
            </Button>
          </div>
        </form>
        {ConfirmDialogElement}
      </PageBody>
    </Page>
  )
}
