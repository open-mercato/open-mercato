'use client'

import * as React from 'react'
import { Scale } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { DatePicker } from '@open-mercato/ui/primitives/date-picker'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { hasFeature } from '@open-mercato/shared/security/features'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { formatBalance } from './chartOfAccountsTree'
import { formatLongDate } from './journalEntryDetail'
import { useSelectedOrganizationId } from './selectedOrganization'
import {
  ACCOUNT_BALANCE_FEATURE,
  accountBalanceFromResponse,
  accountBalancePrecondition,
  fromIsoDay,
  maxBalanceDay,
  toIsoDay,
  type AccountBalancePanelState,
  type AccountBalanceProblem,
} from './accountBalanceView'

export type AccountBalancePanelProps = {
  accountId: string
  accountOrganizationId: string
}

function problemTitle(problem: AccountBalanceProblem, t: TranslateFn): string {
  switch (problem) {
    case 'reporting_not_activated':
      return t('ledger.accounts.balancePanel.problem.notActivated', 'Balances are not active yet')
    case 'report_future_date_unsupported':
      return t('ledger.accounts.balancePanel.problem.futureDate', 'The date is in the future')
    case 'account_not_found':
      return t('ledger.accounts.balancePanel.problem.notFound', 'Account not found in the selected organization')
    case 'invalid_input':
      return t('ledger.accounts.balancePanel.problem.invalidDate', 'The date is not valid')
    default:
      return t('ledger.accounts.balancePanel.problem.unavailable', 'The balance is unavailable')
  }
}

export function AccountBalancePanel({ accountId, accountOrganizationId }: AccountBalancePanelProps) {
  const t = useT()
  const locale = useLocale()
  const { payload } = useBackendChrome()
  const selectedOrganizationId = useSelectedOrganizationId()
  const canViewReports = hasFeature(payload?.grantedFeatures, ACCOUNT_BALANCE_FEATURE)
  const canReadCurrencies = hasFeature(payload?.grantedFeatures, 'currencies.view')
  const precondition = accountBalancePrecondition({ canViewReports, selectedOrganizationId, accountOrganizationId })
  const blocked = precondition !== null

  const [asOf, setAsOf] = React.useState<string | null>(null)
  const [state, setState] = React.useState<AccountBalancePanelState>({ kind: 'loading' })
  const [currencyCode, setCurrencyCode] = React.useState<string | null>(null)
  const [reloadToken, setReloadToken] = React.useState(0)

  React.useEffect(() => {
    if (blocked) return
    let cancelled = false
    setState({ kind: 'loading' })
    const query = asOf ? `?asOf=${encodeURIComponent(asOf)}` : ''
    apiCall<Record<string, unknown>>(`/api/ledger/accounts/${encodeURIComponent(accountId)}/balance${query}`, undefined, { fallback: null })
      .then((call) => {
        if (!cancelled) setState(accountBalanceFromResponse(call.status, (call.result as Record<string, unknown> | null) ?? null))
      })
      .catch(() => {
        if (!cancelled) setState({ kind: 'failed' })
      })
    return () => {
      cancelled = true
    }
  }, [accountId, asOf, blocked, reloadToken])

  const currencyId = state.kind === 'available' ? state.currencyId : null
  React.useEffect(() => {
    if (!currencyId || !canReadCurrencies) return
    let cancelled = false
    apiCall<{ items?: Array<{ id: string; code?: string }> }>(
      `/api/currencies/currencies?id=${encodeURIComponent(currencyId)}`,
      undefined,
      { fallback: { items: [] } },
    )
      .then((call) => {
        const code = call.ok ? call.result?.items?.find((item) => item.id === currencyId)?.code : undefined
        if (!cancelled) setCurrencyCode(code ?? null)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [currencyId, canReadCurrencies])

  const shown = precondition ?? state
  if (shown.kind === 'hidden') return null

  const title = t('ledger.accounts.balancePanel.title', 'Account balance')
  const pickerDay = asOf ?? (state.kind === 'available' ? state.asOf : null)
  const lastDay = maxBalanceDay(new Date())

  return (
    <section className="mb-4 space-y-4 rounded-xl border bg-card p-6 text-card-foreground" aria-label={title} data-testid="account-balance-panel">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <h2 className="flex items-center gap-3 text-lg font-medium">
          <Scale className="size-5 text-muted-foreground" aria-hidden="true" />
          {title}
        </h2>
        {precondition ? null : (
          <label className="flex items-center gap-2 text-sm">
            <span className="shrink-0 whitespace-nowrap text-muted-foreground" data-testid="account-balance-as-of-label">{t('ledger.accounts.balancePanel.asOf', 'As of')}</span>
            <DatePicker
              value={pickerDay ? fromIsoDay(pickerDay) : null}
              onChange={(next) => { if (next) setAsOf(toIsoDay(next)) }}
              maxDate={lastDay}
              showClearButton={false}
              size="sm"
            />
          </label>
        )}
      </div>

      {shown.kind === 'organization_required' ? (
        <Alert status="information" data-testid="account-balance-organization-required">
          <AlertTitle>{t('ledger.common.organizationRequired.title', 'Choose one organization')}</AlertTitle>
          <AlertDescription>
            {t('ledger.accounts.balancePanel.organizationRequired', 'The balance covers one organization. Choose it in the organization switcher.')}
          </AlertDescription>
        </Alert>
      ) : null}

      {shown.kind === 'other_organization' ? (
        <Alert status="information" data-testid="account-balance-other-organization">
          <AlertDescription>
            {t('ledger.accounts.balancePanel.otherOrganization', 'This account belongs to another organization. Choose its organization to see the balance.')}
          </AlertDescription>
        </Alert>
      ) : null}

      {shown.kind === 'loading' ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground" data-testid="account-balance-loading">
          <Spinner size="sm" />
          {t('ledger.accounts.balancePanel.loading', 'Loading balance…')}
        </div>
      ) : null}

      {shown.kind === 'available' ? (
        <div data-testid="account-balance-value">
          <div className="text-xs font-medium text-muted-foreground">
            {t('ledger.accounts.balancePanel.balanceAsOf', 'Balance as of {{date}}', { date: formatLongDate(shown.asOf, locale) })}
          </div>
          <div className="text-2xl font-semibold tabular-nums">
            {formatBalance(shown.balance, locale)}
            {currencyCode ? <span className="ml-2 text-base font-medium text-muted-foreground">{currencyCode}</span> : null}
          </div>
        </div>
      ) : null}

      {shown.kind === 'problem' ? (
        <Alert status={shown.problem === 'reporting_not_activated' ? 'information' : 'warning'} data-testid={`account-balance-problem-${shown.problem}`}>
          <AlertTitle>{problemTitle(shown.problem, t)}</AlertTitle>
          {shown.message ? <AlertDescription>{shown.message}</AlertDescription> : null}
        </Alert>
      ) : null}

      {shown.kind === 'forbidden' ? (
        <Alert status="warning" data-testid="account-balance-forbidden">
          <AlertDescription>
            {t('ledger.accounts.balancePanel.forbidden', 'Viewing balances requires the ledger reports permission.')}
          </AlertDescription>
        </Alert>
      ) : null}

      {shown.kind === 'failed' ? (
        <Alert status="error" data-testid="account-balance-failed">
          <AlertTitle>{t('ledger.accounts.balancePanel.failed', 'The balance could not be loaded.')}</AlertTitle>
          <AlertDescription>
            <Button type="button" variant="outline" size="sm" onClick={() => setReloadToken((token) => token + 1)}>
              {t('ledger.accounts.balancePanel.retry', 'Try again')}
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}
    </section>
  )
}
