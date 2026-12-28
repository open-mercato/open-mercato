import * as React from 'react'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { updateCrud } from '@open-mercato/ui/backend/utils/crud'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { Button } from '@open-mercato/ui/primitives/button'
import { formatCurrency } from '@open-mercato/ui/utils/format'
import type { GuardedMutationRunner } from '../detail/hooks/useInteractionMutations'
import type { DealWithLines } from './dealLineRows'

type Props = {
  deal: DealWithLines
  canManage: boolean
  disabled: boolean
  runGuardedMutation: GuardedMutationRunner
  onChanged: () => Promise<void>
}

export function DealValueModeField({ deal, canManage, disabled, runGuardedMutation, onChanged }: Props) {
  const t = useT()
  const locale = useLocale()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const [saving, setSaving] = React.useState(false)
  const calculated = deal.valueMode === 'line_items'
  const action = t(calculated ? 'customers.deals.lineItems.mode.useManual' : 'customers.deals.lineItems.mode.useLines')

  async function change() {
    const total = formatCurrency(
      deal.calculatedValue?.amount ?? '0', deal.calculatedValue?.currencyCode ?? deal.valueCurrency, locale, null, { showAllDigits: true },
    )
    const accepted = await confirm({
      title: action,
      description: calculated
        ? t('customers.deals.lineItems.mode.manualDescription')
        : t('customers.deals.lineItems.mode.linesDescription', { total: total ?? '0' }),
      confirmText: action,
      cancelText: t('customers.companies.detail.actions.cancel'),
    })
    if (!accepted) return
    const valueMode = calculated ? 'manual' : 'line_items'
    setSaving(true)
    try {
      await runGuardedMutation(
        () => withScopedApiRequestHeaders(buildOptimisticLockHeader(deal.updatedAt), () =>
          updateCrud('customers/deals', { id: deal.id, valueMode }, { errorMessage: t('customers.deals.lineItems.mode.saveError') })),
        { operation: 'updateDealValueMode', id: deal.id, valueMode },
      )
      flash(t('customers.deals.detail.updateSuccess'), 'success')
      await onChanged()
    } catch (error) {
      if (!surfaceRecordConflict(error, t, { onRefresh: () => { void onChanged() } })) {
        flash(t('customers.deals.lineItems.mode.saveError'), 'error')
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{t('customers.deals.lineItems.mode.label')}</dt>
      <dd className="mt-0.5 space-y-2 text-sm">
        <p>{t(calculated ? 'customers.deals.lineItems.mode.lines' : 'customers.deals.lineItems.mode.manual')}</p>
        {canManage && (
          <Button type="button" size="sm" variant="outline" disabled={disabled || saving} onClick={() => { void change() }}>{action}</Button>
        )}
        {ConfirmDialogElement}
      </dd>
    </div>
  )
}
