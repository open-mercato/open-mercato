"use client"

import * as React from 'react'
import { CreditCard } from 'lucide-react'
import { CrudForm, type CrudField, type CrudFormGroup } from '@open-mercato/ui/backend/CrudForm'
import { useBackendChromePolicy } from '@open-mercato/ui/backend/BackendChromeProvider'
import { LookupSelect, type LookupSelectItem } from '@open-mercato/ui/backend/inputs'
import { hasFeature } from '@open-mercato/shared/security/features'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { collectCustomFieldValues } from '@open-mercato/ui/backend/utils/customFieldValues'
import { createCrud, updateCrud } from '@open-mercato/ui/backend/utils/crud'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { salesDocumentMutationVersion } from './optimisticLock'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { useDialogKeyHandler } from '@open-mercato/ui/hooks/useDialogKeyHandler'
import { Input } from '@open-mercato/ui/primitives/input'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { E } from '#generated/entities.ids.generated'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import { formatLocaleDecimalInput, parseLocaleDecimal } from '@open-mercato/shared/lib/number'
import { compareDecimals, decimalToNumber, decimalToString, isDecimalInput } from '@open-mercato/shared/lib/decimal'
import { normalizeCustomFieldSubmitValue, extractCustomFieldValues } from './customFieldHelpers'
import { localizePaymentMethodName } from '../../lib/paymentMethodLabels'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('sales')

export type PaymentTotals = {
  paidTotalAmount?: number | null
  refundedTotalAmount?: number | null
  outstandingAmount?: number | null
}

export type PaymentFormData = {
  id?: string | null
  updatedAt?: string | null
  amount?: number | string | null
  paymentMethodId?: string | null
  paymentReference?: string | null
  receivedAt?: string | null
  currencyCode?: string | null
  statusEntryId?: string | null
  customValues?: Record<string, unknown> | null
  customFieldSetId?: string | null
}

type PaymentMethodOption = {
  id: string
  name: string
  code: string
}

type StatusOption = {
  id: string
  value: string
  label: string
  color: string | null
}

type PaymentDialogProps = {
  open: boolean
  mode: 'create' | 'edit'
  payment?: PaymentFormData | null
  currencyCode: string | null | undefined
  orderId: string
  organizationId: string | null
  tenantId: string | null
  documentUpdatedAt?: string | null
  onOpenChange: (open: boolean) => void
  onSaved?: (totals?: PaymentTotals | null) => void | Promise<void>
}

// The amount field is a hand-rolled text input, so the raw string a user typed reaches
// the submit handler carrying the separator the surrounding UI displays — `110,70` under
// Polish (issue #5828, same defect class as #5552). A blank/absent value keeps the old
// "must be a positive amount" message; only genuinely unparseable input returns null.
const parseAmountInput = (value: unknown, locale?: string): string | null => {
  if (typeof value === 'number') return Number.isFinite(value) ? decimalToString(value) : null
  if (typeof value !== 'string') return '0'
  if (!value.trim()) return '0'
  return parseLocaleDecimal(value, locale)
}

export function PaymentDialog({
  open,
  mode,
  payment,
  currencyCode,
  orderId,
  organizationId,
  tenantId,
  documentUpdatedAt,
  onOpenChange,
  onSaved,
}: PaymentDialogProps) {
  const t = useT()
  const locale = useLocale()
  const { state: chromePolicyState, features } = useBackendChromePolicy()
  const canManageOrders = chromePolicyState === 'ready' && hasFeature(features, 'sales.orders.manage')
  const canChangeOrderStatus = mode === 'create' && canManageOrders
  const dialogContentRef = React.useRef<HTMLDivElement | null>(null)
  const initializedDialogKeyRef = React.useRef<string | null>(null)
  const lastSavedTotalsRef = React.useRef<PaymentTotals | null>(null)
  const [formResetKey, setFormResetKey] = React.useState(0)
  const [paymentMethods, setPaymentMethods] = React.useState<PaymentMethodOption[]>([])
  const [methodsLoading, setMethodsLoading] = React.useState(false)
  const [paymentStatuses, setPaymentStatuses] = React.useState<StatusOption[]>([])
  const [paymentStatusLoading, setPaymentStatusLoading] = React.useState(false)
  const [documentStatuses, setDocumentStatuses] = React.useState<StatusOption[]>([])
  const [documentStatusLoading, setDocumentStatusLoading] = React.useState(false)

  const currencyLabel = React.useMemo(() => {
    const code = currencyCode ? currencyCode.toUpperCase() : ''
    if (!code) return t('sales.documents.detail.empty', 'Not set')
    return code
  }, [currencyCode, t])

  const initialValues = React.useMemo(
    () => ({
      amount: isDecimalInput(payment?.amount) ? formatLocaleDecimalInput(payment.amount, locale) : '',
      paymentMethodId: payment?.paymentMethodId ?? '',
      paymentReference: payment?.paymentReference ?? '',
      receivedAt: payment?.receivedAt ? payment.receivedAt.slice(0, 10) : '',
      statusEntryId: payment?.statusEntryId ?? '',
      documentStatusEntryId: '',
      customFieldSetId: payment?.customFieldSetId ?? '',
      ...extractCustomFieldValues(payment),
    }),
    [
      locale,
      payment?.amount,
      payment?.customFieldSetId,
      payment?.customValues,
      payment?.paymentMethodId,
      payment?.paymentReference,
      payment?.receivedAt,
      payment?.statusEntryId,
    ],
  )

  const loadPaymentMethods = React.useCallback(
    async (query?: string): Promise<PaymentMethodOption[]> => {
      setMethodsLoading(true)
      try {
        const params = new URLSearchParams({ page: '1', pageSize: '100', isActive: 'true' })
        if (query && query.trim().length) params.set('search', query.trim())
        const response = await apiCall<{ items?: Array<Record<string, unknown>> }>(
          `/api/sales/payment-methods?${params.toString()}`,
          undefined,
          { fallback: { items: [] } }
        )
        if (response.ok && Array.isArray(response.result?.items)) {
          const options = response.result.items
            .map((item) => {
              const id = typeof item.id === 'string' ? item.id : null
              if (!id) return null
              const name = typeof item.name === 'string' ? item.name : null
              const code = typeof item.code === 'string' ? item.code : null
              return {
                id,
                name: name ?? code ?? id,
                code: code ?? id,
              }
            })
            .filter((entry): entry is PaymentMethodOption => !!entry)
          if (!query) setPaymentMethods(options)
          return options
        }
        if (!query) setPaymentMethods([])
        return []
      } catch (err) {
        logger.error('sales.payments.methods.load', { err })
        return []
      } finally {
        setMethodsLoading(false)
      }
    },
    []
  )

  const fetchPaymentMethodItems = React.useCallback(
    async (query?: string): Promise<LookupSelectItem[]> => {
      const term = query?.trim().toLowerCase() ?? ''
      let options: PaymentMethodOption[]
      if (!term.length) {
        options = paymentMethods.length ? paymentMethods : await loadPaymentMethods()
      } else {
        const [cachedOrLoaded, remoteMatches] = await Promise.all([
          paymentMethods.length ? Promise.resolve(paymentMethods) : loadPaymentMethods(),
          loadPaymentMethods(query),
        ])
        const merged = new Map<string, PaymentMethodOption>()
        for (const option of cachedOrLoaded) merged.set(option.id, option)
        for (const option of remoteMatches) merged.set(option.id, option)
        options = Array.from(merged.values())
      }
      return options
        .map((option) => ({
          option,
          displayName: localizePaymentMethodName(t, option.name, option.code) || option.name,
        }))
        .filter(
          ({ option, displayName }) =>
            !term.length ||
            displayName.toLowerCase().includes(term) ||
            option.name.toLowerCase().includes(term) ||
            option.code.toLowerCase().includes(term)
        )
        .map<LookupSelectItem>(({ option, displayName }) => ({
          id: option.id,
          title: displayName,
          subtitle: option.code,
          icon: <CreditCard className="h-4 w-4 text-muted-foreground" />,
        }))
    },
    [loadPaymentMethods, paymentMethods, t]
  )

  const shortcutLabel = t('sales.documents.payments.saveShortcut', 'Save ⌘⏎ / Ctrl+Enter')
  const renderStatusIcon = React.useCallback(
    (color?: string | null) => (
      <span
        className="h-2.5 w-2.5 rounded-full border border-border/70"
        style={color ? { backgroundColor: color, borderColor: color } : undefined}
      />
    ),
    [],
  )

  const loadDocumentStatuses = React.useCallback(async (): Promise<StatusOption[]> => {
    setDocumentStatusLoading(true)
    try {
      const params = new URLSearchParams({ page: '1', pageSize: '100' })
      const response = await apiCall<{ items?: Array<Record<string, unknown>> }>(
        `/api/sales/order-statuses?${params.toString()}`,
        undefined,
        { fallback: { items: [] } },
      )
      const items = Array.isArray(response.result?.items) ? response.result.items : []
      const mapped = items
        .map((entry) => {
          const id = typeof entry.id === 'string' ? entry.id : null
          const value = typeof entry.value === 'string' ? entry.value : null
          if (!id || !value) return null
          const label =
            typeof entry.label === 'string' && entry.label.trim().length
              ? entry.label
              : value
          const color =
            typeof entry.color === 'string' && entry.color.trim().length ? entry.color : null
          return { id, value, label, color }
        })
        .filter((entry): entry is StatusOption => Boolean(entry))
      setDocumentStatuses(mapped)
      return mapped
    } catch (err) {
      logger.error('sales.payments.statuses.load', { err })
      setDocumentStatuses([])
      return []
    } finally {
      setDocumentStatusLoading(false)
    }
  }, [])

  const loadPaymentStatuses = React.useCallback(async (): Promise<StatusOption[]> => {
    setPaymentStatusLoading(true)
    try {
      const params = new URLSearchParams({ page: '1', pageSize: '100' })
      const response = await apiCall<{ items?: Array<Record<string, unknown>> }>(
        `/api/sales/payment-statuses?${params.toString()}`,
        undefined,
        { fallback: { items: [] } },
      )
      const items = Array.isArray(response.result?.items) ? response.result.items : []
      const mapped = items
        .map((entry) => {
          const id = typeof entry.id === 'string' ? entry.id : null
          const value = typeof entry.value === 'string' ? entry.value : null
          if (!id || !value) return null
          const label =
            typeof entry.label === 'string' && entry.label.trim().length
              ? entry.label
              : value
          const color =
            typeof entry.color === 'string' && entry.color.trim().length ? entry.color : null
          return { id, value, label, color }
        })
        .filter((entry): entry is StatusOption => Boolean(entry))
      setPaymentStatuses(mapped)
      return mapped
    } catch (err) {
      logger.error('sales.payments.statuses.load', { err })
      setPaymentStatuses([])
      return []
    } finally {
      setPaymentStatusLoading(false)
    }
  }, [])

  React.useEffect(() => {
    if (!open) {
      initializedDialogKeyRef.current = null
      return
    }
    const dialogKey = `${orderId}:${mode}:${payment?.id ?? 'new'}`
    if (initializedDialogKeyRef.current === dialogKey) return
    initializedDialogKeyRef.current = dialogKey
    setFormResetKey((prev) => prev + 1)
    if (!paymentMethods.length) {
      void loadPaymentMethods()
    }
    if (!paymentStatuses.length) {
      void loadPaymentStatuses()
    }
  }, [
    loadPaymentStatuses,
    loadPaymentMethods,
    mode,
    open,
    orderId,
    payment?.id,
    paymentStatuses.length,
    paymentMethods.length,
  ])

  React.useEffect(() => {
    if (!open || !canChangeOrderStatus) return
    if (!documentStatuses.length) {
      void loadDocumentStatuses()
    }
  }, [canChangeOrderStatus, documentStatuses.length, loadDocumentStatuses, open])

  const fetchDocumentStatusItems = React.useCallback(
    async (query?: string): Promise<LookupSelectItem[]> => {
      const options =
        documentStatuses.length && !query ? documentStatuses : await loadDocumentStatuses()
      const term = query?.trim().toLowerCase() ?? ''
      return options
        .filter(
          (option) =>
            !term.length ||
            option.label.toLowerCase().includes(term) ||
            option.value.toLowerCase().includes(term),
        )
        .map<LookupSelectItem>((option) => ({
          id: option.id,
          title: option.label,
          subtitle: option.value,
          icon: renderStatusIcon(option.color),
        }))
    },
    [documentStatuses, loadDocumentStatuses, renderStatusIcon],
  )

  const fetchPaymentStatusItems = React.useCallback(
    async (query?: string): Promise<LookupSelectItem[]> => {
      const options =
        paymentStatuses.length && !query ? paymentStatuses : await loadPaymentStatuses()
      const term = query?.trim().toLowerCase() ?? ''
      return options
        .filter(
          (option) =>
            !term.length ||
            option.label.toLowerCase().includes(term) ||
            option.value.toLowerCase().includes(term),
        )
        .map<LookupSelectItem>((option) => ({
          id: option.id,
          title: option.label,
          subtitle: option.value,
          icon: renderStatusIcon(option.color),
        }))
    },
    [loadPaymentStatuses, paymentStatuses, renderStatusIcon],
  )

  const fields = React.useMemo<CrudField[]>(
    () => [
      {
        id: 'amount',
        label: t('sales.documents.payments.amount', 'Amount'),
        type: 'custom',
        required: true,
        component: ({ value, setValue }) => {
          const normalized = typeof value === 'number' ? value : typeof value === 'string' ? value : ''
          return (
            <div className="flex items-center gap-2">
              <Input
                type="text"
                inputMode="decimal"
                value={normalized as string | number}
                onChange={(event) => setValue(event.target.value)}
                placeholder="0.00"
              />
              <span className="rounded-full border border-border/70 bg-muted/50 px-3 py-1 text-xs font-semibold uppercase text-foreground">
                {currencyLabel}
              </span>
            </div>
          )
        },
      },
      {
        id: 'paymentMethodId',
        label: t('sales.documents.payments.method', 'Method'),
        type: 'custom',
        component: ({ value, setValue }) => {
          const currentValue = typeof value === 'string' && value.length ? value : null
          return (
            <LookupSelect
              value={currentValue}
              onChange={(next) => setValue(next ?? '')}
              fetchItems={fetchPaymentMethodItems}
              searchPlaceholder={t('sales.documents.payments.methodPlaceholder', 'Search payment method')}
              emptyLabel={t('sales.documents.payments.methodsEmpty', 'No payment methods')}
              loadingLabel={t('sales.documents.payments.loadingMethods', 'Loading payment methods…')}
              selectedHintLabel={(id) =>
                t('sales.documents.payments.methodSelected', 'Selected method: {{id}}', { id })
              }
              minQuery={0}
            />
          )
        },
      },
      {
        id: 'statusEntryId',
        label: t('sales.documents.payments.status', 'Status'),
        type: 'custom',
        component: ({ value, setValue }) => {
          const currentValue = typeof value === 'string' && value.length ? value : null
          return (
            <LookupSelect
              value={currentValue}
              onChange={(next) => setValue(next ?? '')}
              fetchItems={fetchPaymentStatusItems}
              placeholder={t('sales.documents.payments.statusPlaceholder', 'Select status')}
              loading={paymentStatusLoading}
              minQuery={0}
            />
          )
        },
      },
      ...(canChangeOrderStatus
        ? ([
            {
              id: 'documentStatusEntryId',
              label: t('sales.documents.status.changeDocument', 'Change order/quote status'),
              type: 'custom',
              component: ({ value, setValue }) => {
                const currentValue = typeof value === 'string' && value.length ? value : null
                return (
                  <LookupSelect
                    value={currentValue}
                    onChange={(next) => setValue(next ?? '')}
                    fetchItems={fetchDocumentStatusItems}
                    placeholder={t(
                      'sales.documents.status.documentPlaceholder',
                      'Select new order/quote status',
                    )}
                    loading={documentStatusLoading}
                    minQuery={0}
                  />
                )
              },
            },
          ] as CrudField[])
        : []),
      {
        id: 'paymentReference',
        label: t('sales.documents.payments.reference', 'Reference'),
        type: 'text',
        placeholder: t('sales.documents.payments.referencePlaceholder', 'External reference or note'),
      },
      {
        id: 'receivedAt',
        label: t('sales.documents.payments.receivedAt', 'Received at'),
        type: 'date',
      },
    ],
    [
      canChangeOrderStatus,
      currencyLabel,
      documentStatusLoading,
      fetchPaymentStatusItems,
      fetchDocumentStatusItems,
      fetchPaymentMethodItems,
      paymentStatusLoading,
      t,
    ],
  )

  const groups = React.useMemo<CrudFormGroup[]>(
    () => {
      const base: CrudFormGroup[] = [
        {
          id: 'paymentDetails',
          title: t('sales.documents.payments.form.title', 'Payment details'),
          column: 1,
          fields: ['amount', 'paymentMethodId', 'statusEntryId'],
        },
      ]
      if (canChangeOrderStatus) {
        base.push({
          id: 'statusChanges',
          title: t('sales.documents.status.sectionTitle', 'Status changes'),
          column: 1,
          fields: ['documentStatusEntryId'],
        })
      }
      base.push({
        id: 'paymentReference',
        title: t('sales.documents.payments.reference', 'Reference'),
        column: 2,
        fields: ['paymentReference', 'receivedAt'],
      })
      base.push({
        id: 'paymentCustomFields',
        title: t('entities.customFields.title', 'Custom fields'),
        column: 2,
        kind: 'customFields',
      })
      return base
    },
    [canChangeOrderStatus, t],
  )

  const handleSubmit = React.useCallback(
    async (values: Record<string, unknown>) => {
      const resolvedCurrency = currencyCode ? currencyCode.toUpperCase() : ''
      const amountValue = parseAmountInput(values.amount, locale)
      if (!resolvedCurrency.trim()) {
        throw createCrudFormError(t('sales.documents.payments.currencyRequired', 'Currency is required.'))
      }
      if (amountValue === null) {
        const message = t('sales.documents.payments.amountInvalid', 'Enter the amount as a number.')
        throw createCrudFormError(message, { amount: message })
      }
      if (compareDecimals(amountValue, 0) <= 0) {
        throw createCrudFormError(t('sales.documents.payments.amountRequired', 'Enter a positive amount.'), {
          amount: t('sales.documents.payments.amountRequired', 'Enter a positive amount.'),
        })
      }

      const payload: Record<string, unknown> = {
        orderId,
        amount: decimalToNumber(amountValue),
        amountExact: amountValue,
        currencyCode: resolvedCurrency,
        paymentReference:
          typeof values.paymentReference === 'string' && values.paymentReference.trim().length
            ? values.paymentReference.trim()
            : undefined,
        paymentMethodId:
          typeof values.paymentMethodId === 'string' && values.paymentMethodId.trim().length
            ? values.paymentMethodId
            : undefined,
        statusEntryId:
          typeof values.statusEntryId === 'string' && values.statusEntryId.trim().length
            ? values.statusEntryId
            : undefined,
        customFieldSetId:
          typeof values.customFieldSetId === 'string' && values.customFieldSetId.trim().length
            ? values.customFieldSetId.trim()
            : undefined,
        organizationId: organizationId ?? undefined,
        tenantId: tenantId ?? undefined,
      }
      const documentStatusEntryId =
        canChangeOrderStatus &&
        typeof values.documentStatusEntryId === 'string' &&
        values.documentStatusEntryId.trim().length
          ? values.documentStatusEntryId
          : null
      if (documentStatusEntryId) {
        payload.documentStatusEntryId = documentStatusEntryId
      }
      if (typeof values.receivedAt === 'string' && values.receivedAt.trim().length) {
        payload.receivedAt = new Date(values.receivedAt)
      }
      const customFields = collectCustomFieldValues(values, {
        transform: normalizeCustomFieldSubmitValue,
      })
      if (Object.keys(customFields).length) payload.customFields = customFields

      const action = payment?.id ? updateCrud : createCrud
      lastSavedTotalsRef.current = null
      const result = await withScopedApiRequestHeaders(
        // The server guards the PARENT order's aggregate version (Gap A) for
        // both create and update, so send the order's `updated_at`.
        buildOptimisticLockHeader(salesDocumentMutationVersion({ kind: 'order', id: orderId, updatedAt: documentUpdatedAt }, t)),
        () =>
          action(
            'sales/payments',
            payment?.id ? { id: payment.id, ...payload } : payload,
            {
              errorMessage: t('sales.documents.payments.errorSave', 'Failed to save payment.'),
            }
          )
      )
      if (result.ok) {
        const totals = (result.result as any)?.orderTotals as PaymentTotals | undefined
        lastSavedTotalsRef.current = totals ?? null
      }
    },
    [canChangeOrderStatus, currencyCode, documentUpdatedAt, locale, orderId, organizationId, payment?.id, t, tenantId]
  )

  const handleSubmitForm = React.useCallback(
    () => dialogContentRef.current?.querySelector('form')?.requestSubmit(),
    [],
  )
  const handleKeyDown = useDialogKeyHandler({
    onConfirm: handleSubmitForm,
    onCancel: () => onOpenChange(false),
  })

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        ref={dialogContentRef}
        className="sm:max-w-5xl"
        onKeyDown={handleKeyDown}
      >
        <DialogHeader>
          <DialogTitle>
            {mode === 'edit'
              ? t('sales.documents.payments.edit', 'Edit payment')
              : t('sales.documents.payments.add', 'Add payment')}
          </DialogTitle>
        </DialogHeader>
        <CrudForm
          key={formResetKey}
          formId={`record-lock:sales.order:${orderId}`}
          resourceKind="sales.order"
          resourceId={orderId}
          embedded
          entityId={E.sales.sales_payment}
          fields={fields}
          groups={groups}
          initialValues={initialValues}
          customFieldsetBindings={{ [E.sales.sales_payment]: { valueKey: 'customFieldSetId' } }}
          submitLabel={shortcutLabel}
          onSubmit={handleSubmit}
          onSubmitSuccess={async () => {
            const totals = lastSavedTotalsRef.current
            lastSavedTotalsRef.current = null
            if (onSaved) {
              await onSaved(totals)
            }
            onOpenChange(false)
          }}
          loadingMessage={t('sales.documents.payments.loading', 'Loading payments…')}
          customFieldsLoadingMessage={t('ui.forms.loading', 'Loading data...')}
          contentHeader={
            methodsLoading ? (
              <p className="flex items-center gap-2 text-xs text-muted-foreground">
                <Spinner className="h-3.5 w-3.5 animate-spin" />
                {t('sales.documents.payments.loadingMethods', 'Loading payment methods…')}
              </p>
            ) : null
          }
        />
      </DialogContent>
    </Dialog>
  )
}
