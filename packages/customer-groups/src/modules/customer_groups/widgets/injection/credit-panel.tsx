"use client"

import * as React from 'react'
import Link from 'next/link'
import { CreditCard, History, Lock, Pencil, Plus, SlidersHorizontal } from 'lucide-react'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { hasFeature } from '@open-mercato/shared/security/features'
import type { InjectionWidgetComponentProps } from '@open-mercato/shared/modules/widgets/injection'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { InjectionSpot } from '@open-mercato/ui/backend/injection/InjectionSpot'
import { useModuleEnabled } from '@open-mercato/ui/backend/modules/useModuleEnabled'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { formatCurrency } from '@open-mercato/ui/utils/format'
import { AdjustCreditDialog, CreateCreditAccountDialog, EditCreditAccountDialog } from './credit-panel/CreditAccountDialogs'
import { CreditLedgerTable } from './credit-panel/CreditLedgerTable'
import {
  CREDIT_ACCOUNTS_API_PATH,
  CREDIT_ACCOUNTS_PAGE_SIZE,
  CREDIT_ADJUST_FEATURE,
  CREDIT_MANAGE_FEATURE,
  canCreateAccountFor,
  holdsPrepaidCredit,
  isAvailableBelowZero,
  mapCreditAccountRows,
  resolveCreditPanelOwner,
  type CreditAccountRow,
  type CreditMoney,
  type CreditPanelOwner,
} from './credit-panel/creditPanelData'

type AccountsState =
  | { status: 'loading' }
  | { status: 'ready'; customerId: string; accounts: CreditAccountRow[] }
  | { status: 'forbidden' }
  | { status: 'error' }

function formatMoney(money: CreditMoney | null, locale: string | undefined): string {
  if (!money) return '—'
  return formatCurrency(money.amount, money.currencyCode, locale) ?? money.amount
}

type CreditAccountCardProps = {
  row: CreditAccountRow
  ledgerVersion: number
  canManage: boolean
  canAdjust: boolean
  onEdit: (row: CreditAccountRow) => void
  onAdjust: (row: CreditAccountRow) => void
}

function CreditAccountCard({ row, ledgerVersion, canManage, canAdjust, onEdit, onAdjust }: CreditAccountCardProps) {
  const t = useT()
  const locale = useLocale()
  const [ledgerOpen, setLedgerOpen] = React.useState(false)
  const holdLabel = row.isOnHold
    ? t('customer_groups.groups.creditTab.status.onHold', 'On hold')
    : t('customer_groups.groups.creditTab.status.active', 'Active')

  return (
    <li className="rounded-md border border-border bg-card px-3 py-3" data-testid={`credit-account-${row.id}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-foreground">{row.currencyCode}</span>
            <StatusBadge variant={row.isOnHold ? 'warning' : 'success'} dot>
              {holdLabel}
            </StatusBadge>
          </div>
          <dl className="grid grid-cols-1 gap-x-4 gap-y-2 text-xs text-muted-foreground sm:grid-cols-3">
            <div>
              <dt>{t('customer_groups.groups.creditTab.field.exposure', 'Exposure')}</dt>
              <dd className="text-base font-semibold text-foreground" data-testid="credit-account-exposure">
                {formatMoney(row.exposure, locale)}
              </dd>
            </div>
            <div>
              <dt>{t('customer_groups.groups.creditTab.field.limit', 'Limit')}</dt>
              <dd className="text-sm text-foreground" data-testid="credit-account-limit">
                {formatMoney(row.creditLimit, locale)}
              </dd>
            </div>
            <div>
              <dt>{t('customer_groups.groups.creditTab.field.available', 'Available')}</dt>
              <dd className="text-sm text-foreground" data-testid="credit-account-available">
                {formatMoney(row.available, locale)}
              </dd>
            </div>
          </dl>
          {row.isOnHold && row.holdReason ? (
            <p className="break-words text-xs text-muted-foreground">
              {t('customer_groups.groups.creditTab.field.holdReason', 'Hold reason')}: {row.holdReason}
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {canManage ? (
            <IconButton
              type="button"
              variant="ghost"
              size="xs"
              aria-label={t('customer_groups.groups.creditTab.editDialog.title', 'Edit credit account')}
              onClick={() => onEdit(row)}
            >
              <Pencil className="size-4" aria-hidden />
            </IconButton>
          ) : null}
          {canAdjust ? (
            <IconButton
              type="button"
              variant="ghost"
              size="xs"
              aria-label={t('customer_groups.groups.creditTab.adjustDialog.title', 'Post credit adjustment')}
              onClick={() => onAdjust(row)}
            >
              <SlidersHorizontal className="size-4" aria-hidden />
            </IconButton>
          ) : null}
          <IconButton
            type="button"
            variant="ghost"
            size="xs"
            aria-label={
              ledgerOpen
                ? t('customer_groups.groups.creditTab.ledger.hide', 'Hide ledger')
                : t('customer_groups.groups.creditTab.ledger.show', 'Show ledger')
            }
            aria-expanded={ledgerOpen}
            onClick={() => setLedgerOpen((current) => !current)}
          >
            <History className="size-4" aria-hidden />
          </IconButton>
        </div>
      </div>
      {isAvailableBelowZero(row) ? (
        <Alert status="warning" size="sm" className="mt-3" data-testid="credit-account-warning-below-zero">
          <AlertDescription>
            {t(
              'customer_groups.groups.creditTab.warnings.availableBelowZero',
              'Available credit is below zero; new on-account orders are refused.',
            )}
          </AlertDescription>
        </Alert>
      ) : null}
      {holdsPrepaidCredit(row) ? (
        <Alert status="warning" size="sm" className="mt-3" data-testid="credit-account-warning-prepaid">
          <AlertDescription>
            {t('customer_groups.groups.creditTab.warnings.prepaid', 'This customer holds prepaid credit.')}
          </AlertDescription>
        </Alert>
      ) : null}
      {ledgerOpen ? (
        <div className="mt-3 border-t border-border pt-3">
          <CreditLedgerTable key={ledgerVersion} accountId={row.id} />
        </div>
      ) : null}
    </li>
  )
}

function OwnerNotice({ owner, hasAccounts }: { owner: CreditPanelOwner; hasAccounts: boolean }) {
  const t = useT()
  const customersEnabled = useModuleEnabled('customers') === true
  if (owner.kind === 'personWithCompany') {
    return (
      <Alert status="information" size="sm">
        <AlertDescription>
          <span>
            {t(
              'customer_groups.groups.creditTab.company.managedOnCompany',
              'Credit for {company} is managed on the company page.',
              { company: owner.company.displayName },
            )}
          </span>
          {customersEnabled ? (
            <>
              {' '}
              <Link
                href={`/backend/customers/companies-v2/${encodeURIComponent(owner.company.id)}`}
                className="font-medium underline underline-offset-4"
              >
                {t('customer_groups.groups.creditTab.company.openCompany', 'Open the company page')}
              </Link>
            </>
          ) : null}
          {hasAccounts ? (
            <span className="mt-1 block">
              {t(
                'customer_groups.groups.creditTab.company.personAccountUnused',
                'Checkout uses the company’s credit account, not the person-level accounts below.',
              )}
            </span>
          ) : null}
        </AlertDescription>
      </Alert>
    )
  }
  if (owner.kind === 'personCompanyUnknown') {
    return (
      <Alert status="information" size="sm">
        <AlertDescription>
          {t(
            'customer_groups.groups.creditTab.company.createOnCompany',
            'Credit accounts of a person who belongs to a company are created on the company page.',
          )}
        </AlertDescription>
      </Alert>
    )
  }
  return null
}

export function CreditPanelWidget({ context }: InjectionWidgetComponentProps<unknown, unknown>) {
  const t = useT()
  const owner = React.useMemo(() => resolveCreditPanelOwner(context), [context])
  const customerId = owner?.customerId ?? null
  const [state, setState] = React.useState<AccountsState>({ status: 'loading' })
  const [ledgerVersion, setLedgerVersion] = React.useState(0)
  const [createOpen, setCreateOpen] = React.useState(false)
  const [editingAccount, setEditingAccount] = React.useState<CreditAccountRow | null>(null)
  const [adjustingAccount, setAdjustingAccount] = React.useState<CreditAccountRow | null>(null)
  const { payload: chromePayload, isReady: chromeReady } = useBackendChrome()
  const canManage = chromeReady && hasFeature(chromePayload?.grantedFeatures, CREDIT_MANAGE_FEATURE)
  const canAdjust = chromeReady && hasFeature(chromePayload?.grantedFeatures, CREDIT_ADJUST_FEATURE)

  const latestRequest = React.useRef(0)

  const loadAccounts = React.useCallback(async () => {
    if (!customerId) return
    const requestId = latestRequest.current + 1
    latestRequest.current = requestId
    const settle = (next: AccountsState) => {
      if (latestRequest.current === requestId) setState(next)
    }
    try {
      const res = await apiCall<{ items?: unknown[] }>(
        `${CREDIT_ACCOUNTS_API_PATH}?customerId=${encodeURIComponent(customerId)}&pageSize=${CREDIT_ACCOUNTS_PAGE_SIZE}`,
      )
      if (res.status === 403) {
        settle({ status: 'forbidden' })
        return
      }
      if (!res.ok || !res.result) {
        settle({ status: 'error' })
        return
      }
      settle({ status: 'ready', customerId, accounts: mapCreditAccountRows(res.result.items) })
    } catch {
      settle({ status: 'error' })
    }
  }, [customerId])

  React.useEffect(() => {
    setState({ status: 'loading' })
    void loadAccounts()
  }, [loadAccounts])

  const closeCreate = React.useCallback(() => setCreateOpen(false), [])
  const closeEdit = React.useCallback(() => setEditingAccount(null), [])
  const closeAdjust = React.useCallback(() => setAdjustingAccount(null), [])
  const reloadAccounts = React.useCallback(() => {
    void loadAccounts()
  }, [loadAccounts])
  const reloadAfterAdjust = React.useCallback(() => {
    setLedgerVersion((current) => current + 1)
    void loadAccounts()
  }, [loadAccounts])

  if (!owner) return null

  const accounts = state.status === 'ready' ? state.accounts : []
  const hidesEmptyState = owner.kind === 'personWithCompany'
  const showsCreate = canManage && state.status === 'ready' && canCreateAccountFor(owner)

  return (
    <div className="space-y-3">
      {showsCreate ? (
        <div className="flex justify-end">
          <Button type="button" variant="outline" size="sm" onClick={() => setCreateOpen(true)}>
            <Plus className="size-4" aria-hidden />
            {t('customer_groups.groups.creditTab.create', 'Create credit account')}
          </Button>
        </div>
      ) : null}
      {state.status === 'forbidden' ? null : <OwnerNotice owner={owner} hasAccounts={accounts.length > 0} />}
      {state.status === 'loading' ? (
        <LoadingMessage label={t('customer_groups.groups.creditTab.loading', 'Loading credit accounts…')} />
      ) : state.status === 'error' ? (
        <ErrorMessage label={t('customer_groups.groups.creditTab.errors.load', 'Failed to load the credit accounts.')} />
      ) : state.status === 'forbidden' ? (
        <EmptyState
          size="sm"
          icon={<Lock className="h-5 w-5" aria-hidden />}
          title={t('customer_groups.groups.creditTab.noAccess.title', 'No access to credit accounts')}
          description={t(
            'customer_groups.groups.creditTab.noAccess.description',
            'You do not have permission to view this customer’s credit accounts.',
          )}
        />
      ) : accounts.length === 0 ? (
        hidesEmptyState ? null : (
          <EmptyState
            size="sm"
            icon={<CreditCard className="h-5 w-5" aria-hidden />}
            title={t('customer_groups.groups.creditTab.empty.title', 'No credit account')}
            description={t(
              'customer_groups.groups.creditTab.empty.description',
              'This customer has no credit account yet. Credit accounts are created by an operator.',
            )}
          />
        )
      ) : (
        <ul className="space-y-2" aria-label={t('customer_groups.groups.creditTab.listLabel', 'Credit accounts')}>
          {accounts.map((row) => (
            <CreditAccountCard
              key={row.id}
              row={row}
              ledgerVersion={ledgerVersion}
              canManage={canManage}
              canAdjust={canAdjust}
              onEdit={setEditingAccount}
              onAdjust={setAdjustingAccount}
            />
          ))}
        </ul>
      )}
      {state.status === 'forbidden' ? null : (
        <Alert status="information" size="sm">
          <AlertDescription>
            {t(
              'customer_groups.groups.creditTab.settlementNotice',
              'Payments are not settled automatically. Record a received payment as a negative adjustment.',
            )}
          </AlertDescription>
        </Alert>
      )}
      {state.status === 'ready' && state.customerId === owner.customerId ? (
        <InjectionSpot
          key={state.customerId}
          spotId="detail:customer_groups.credit:sections"
          context={{ customerId: state.customerId }}
        />
      ) : null}
      {canManage ? (
        <>
          <CreateCreditAccountDialog open={createOpen} customerId={owner.customerId} onClose={closeCreate} onSaved={reloadAccounts} />
          <EditCreditAccountDialog account={editingAccount} onClose={closeEdit} onSaved={reloadAccounts} />
        </>
      ) : null}
      {canAdjust ? <AdjustCreditDialog account={adjustingAccount} onClose={closeAdjust} onPosted={reloadAfterAdjust} /> : null}
    </div>
  )
}

export default CreditPanelWidget
