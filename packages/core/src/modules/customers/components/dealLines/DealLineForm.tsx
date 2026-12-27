import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { CrudForm, type CrudField } from '@open-mercato/ui/backend/CrudForm'
import { createCrud, updateCrud } from '@open-mercato/ui/backend/utils/crud'
import { extractOptimisticLockConflict } from '@open-mercato/ui/backend/utils/optimisticLock'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { isDealCurrencyCode, normalizeDealCurrency } from '../../lib/dealLineCalculator'
import { parseDealAmount } from '../detail/create/dealNumericInput'
import type { GuardedMutationRunner } from '../detail/hooks/useInteractionMutations'
import { DealLineAmount } from './DealLineAmount'
import { DealLineCurrencyStep } from './DealLineCurrencyStep'
import { readDealLineValues } from './dealLineFormValues'
import {
  dealLineResource, readDealLineParent, readDealLineVersion, type DealLineParent, type DealWithLines, type EditableDealLine,
} from './dealLineRows'

const formHandle = 'crud-form:customers.customer_deal_line_item'
const currencyErrors = ['DEAL_CURRENCY_REQUIRED', 'DEAL_CURRENCY_INVALID', 'DEAL_CURRENCY_UNAVAILABLE']

export type DealLineFormProps = {
  deal: DealWithLines
  line: EditableDealLine | null
  active: React.RefObject<boolean>
  saving: boolean
  setSaving: (saving: boolean) => void
  runGuardedMutation: GuardedMutationRunner
  onStale: () => void
  dismiss: () => void
  saved: () => void
}

export default function DealLineForm({
  deal, line, active, saving, setSaving, runGuardedMutation, onStale, dismiss, saved,
}: DealLineFormProps) {
  const t = useT()
  const formId = React.useId()
  const [clientMutationId] = React.useState(() => crypto.randomUUID())
  const [parent, setParent] = React.useState<DealLineParent>(deal)
  const [currencyProblem, setCurrencyProblem] = React.useState<string | null>(null)
  const currency = line?.unitPrice.currencyCode ?? normalizeDealCurrency(parent.valueCurrency)
  const [pricedCurrency, setPricedCurrency] = React.useState(currency)
  const needsCurrency = !line && (currencyProblem !== null || !isDealCurrencyCode(currency))
  const needsReview = !needsCurrency && isDealCurrencyCode(pricedCurrency) && pricedCurrency !== currency
  const switchesValue = !line && !parent.calculatedValue && parent.valueMode === 'manual'
  const replacedAmount = switchesValue ? parent.valueAmount : null

  const fields = React.useMemo<CrudField[]>(() => {
    const inCurrency = (label: string) => isDealCurrencyCode(pricedCurrency) ? `${label} (${pricedCurrency})` : label
    const amount = { type: 'decimal' as const, required: true, disabled: saving, parseValue: parseDealAmount }
    return [
      { id: 'name', type: 'text', label: t('customers.deals.lineItems.fields.name'), required: true, maxLength: 200, disabled: saving },
      { id: 'sku', type: 'text', label: t('customers.deals.lineItems.fields.sku'), maxLength: 100, disabled: saving },
      { ...amount, id: 'quantity', label: t('customers.deals.lineItems.fields.quantity'), layout: 'half' },
      { ...amount, id: 'unitPrice', label: inCurrency(t('customers.deals.lineItems.fields.unitPrice')), layout: 'half' },
      {
        id: 'discountType',
        type: 'select',
        label: t('customers.deals.lineItems.fields.discount'),
        required: true,
        disabled: saving,
        layout: 'half',
        options: (['none', 'percent', 'fixed'] as const)
          .map((value) => ({ value, label: t(`customers.deals.lineItems.discountTypes.${value}`) })),
      },
      {
        ...amount,
        id: 'discountPercent',
        label: t('customers.deals.lineItems.fields.discountPercent'),
        layout: 'half',
        visibleWhen: { field: 'discountType', equals: 'percent' },
      },
      {
        ...amount,
        id: 'discountAmount',
        label: inCurrency(t('customers.deals.lineItems.fields.discountAmount')),
        description: t('customers.deals.lineItems.discountAmountHelp'),
        layout: 'half',
        visibleWhen: { field: 'discountType', equals: 'fixed' },
      },
      ...(replacedAmount === null ? [] : [{
        id: 'calculateValue',
        type: 'checkbox' as const,
        label: t('customers.deals.lineItems.calculateValue'),
        description: (
          <span className="flex flex-wrap items-baseline gap-1">
            {t('customers.deals.lineItems.calculateValueHelp')}
            <DealLineAmount amount={replacedAmount} currencyCode={parent.valueCurrency} />
          </span>
        ),
        disabled: saving,
      }]),
    ]
  }, [parent.valueCurrency, pricedCurrency, replacedAmount, saving, t])

  const initialValues = React.useMemo<Record<string, unknown>>(() => line ? {
    id: line.id,
    updatedAt: line.updatedAt,
    name: line.name,
    sku: line.sku ?? '',
    quantity: line.quantity,
    unitPrice: line.unitPrice.amount,
    discountType: line.discountType ?? 'none',
    discountPercent: line.discountPercent ?? undefined,
    discountAmount: line.discountAmount?.amount,
  } : { quantity: '1', discountType: 'none' }, [line])

  async function recover(error: unknown): Promise<unknown> {
    onStale()
    const { status, code, message } = error as { status?: number; code?: string; message?: string }
    if (status === undefined) return createCrudFormError(t('customers.deals.lineItems.unknownOutcome'))
    const conflicted = extractOptimisticLockConflict(error) !== null
    const currencyRejected = code !== undefined && currencyErrors.includes(code)
    if (!conflicted && !currencyRejected && code !== 'DEAL_LINES_CURRENCY_MISMATCH') return error
    try {
      if (conflicted && line && await readDealLineVersion(line.id) !== line.updatedAt) return error
      setParent(await readDealLineParent(deal.id))
    } catch {
      return createCrudFormError(t('customers.deals.lineItems.refreshError'))
    }
    if (conflicted) return createCrudFormError(t('customers.deals.lineItems.dealChanged'))
    const reason = message ?? t('customers.deals.lineItems.saveError')
    if (currencyRejected) setCurrencyProblem(reason)
    return createCrudFormError(reason)
  }

  async function submit(values: Record<string, unknown>) {
    if (!active.current) throw createCrudFormError(t('customers.deals.lineItems.canceled'))
    if (needsCurrency) throw createCrudFormError(currencyProblem ?? t('customers.deals.lineItems.currencyStep.description'))
    if (needsReview) throw createCrudFormError(t('customers.deals.lineItems.currencyReview.required'))
    const input = { ...readDealLineValues(values, currency, t), expectedDealUpdatedAt: parent.updatedAt }
    const init = { errorMessage: t('customers.deals.lineItems.saveError') }
    setSaving(true)
    try {
      if (line) {
        await updateCrud(dealLineResource, { id: line.id, ...input }, init)
        return
      }
      const calculates = switchesValue && (replacedAmount === null || values.calculateValue === true)
      const { result } = await createCrud<{ id: string }>(dealLineResource, {
        dealId: deal.id, clientMutationId, ...input, ...(calculates ? { valueMode: 'line_items' } : {}),
      }, init)
      return { resourceId: result?.id }
    } catch (error) {
      const failure = await recover(error)
      setSaving(false)
      throw failure
    }
  }

  return (
    <div className="space-y-4">
      {needsCurrency && (
        <DealLineCurrencyStep
          dealId={deal.id}
          parent={parent}
          problem={currencyProblem}
          saving={saving}
          setSaving={setSaving}
          runGuardedMutation={runGuardedMutation}
          onParentRead={(fresh) => { setParent(fresh); onStale() }}
          onSaved={(saved) => { setPricedCurrency(saved); setCurrencyProblem(null) }}
        />
      )}
      {needsReview && (
        <Alert status="warning" style="lighter" size="default" footer={(
          <Button type="button" size="sm" variant="outline" disabled={saving} onClick={() => setPricedCurrency(currency)}>
            {t('customers.deals.lineItems.currencyReview.confirm', { currency })}
          </Button>
        )}>
          <AlertDescription>{t('customers.deals.lineItems.currencyReview.changed', { from: pricedCurrency, to: currency })}</AlertDescription>
        </Alert>
      )}
      <CrudForm<Record<string, unknown>>
        embedded
        formId={formId}
        injectionSpotId={formHandle}
        replacementHandle={formHandle}
        resourceKind="customers.deal.line.item"
        customFieldsManageMode="hidden"
        fields={fields}
        initialValues={initialValues}
        hideFooterActions
        onSubmit={submit}
        onSubmitSuccess={() => { if (active.current) saved() }}
      />
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="outline" disabled={saving} onClick={dismiss}>
          {t('customers.companies.detail.actions.cancel')}
        </Button>
        <Button type="submit" form={formId} disabled={saving || needsCurrency || needsReview}>
          {t('customers.companies.detail.actions.save')}
        </Button>
      </div>
    </div>
  )
}
