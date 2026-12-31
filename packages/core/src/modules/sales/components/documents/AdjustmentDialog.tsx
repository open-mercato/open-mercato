// @ts-nocheck

"use client"

import * as React from 'react'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { useDialogKeyHandler } from '@open-mercato/ui/hooks/useDialogKeyHandler'
import { Alert } from '@open-mercato/ui/primitives/alert'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import { CrudForm, type CrudField, type CrudFormGroup } from '@open-mercato/ui/backend/CrudForm'
import { LoadingMessage } from '@open-mercato/ui/backend/detail'
import { collectCustomFieldValues } from '@open-mercato/ui/backend/utils/customFieldValues'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { collectPaginatedPages } from '@open-mercato/shared/lib/crud/pagination'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { normalizeCustomFieldResponse, normalizeCustomFieldValues } from '@open-mercato/shared/lib/custom-fields/normalize'
import { DictionaryEntrySelect, type DictionaryOption } from '@open-mercato/core/modules/dictionaries/components/DictionaryEntrySelect'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import { parseLocaleNumber, parseLocaleDecimal, formatLocaleNumberInput, formatLocaleDecimalInput } from '@open-mercato/shared/lib/number'
import type { SalesAdjustmentKind } from '../../data/entities'
import { E } from '#generated/entities.ids.generated'
import { Settings } from 'lucide-react'
import { extractCustomFieldValues, normalizeCustomFieldSubmitValue } from './customFieldHelpers'
import { autoFillOppositeAmount, toExactAmount, type CurrencyPrecision } from './lineItemUtils'
import { useCurrencyDecimalPlaces } from './currencyDecimalPlaces'
import { compareDecimals, decimalToNumber } from '@open-mercato/shared/lib/decimal'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('sales')

type TaxRateOption = {
  id: string
  name: string
  code: string | null
  rate: number | null
  isDefault: boolean
}

type AdjustmentFormState = {
  id?: string
  label: string
  code: string
  kind: SalesAdjustmentKind
  mode?: 'rate' | 'amount'
  calculatorKey: string
  rate: string
  amountNet: string
  amountGross: string
  position: string
  customFieldSetId?: string | null
  taxRateId?: string | null
  taxRateValue?: number | null
}

export type AdjustmentRowData = {
  id: string
  label: string | null
  code: string | null
  kind: SalesAdjustmentKind
  calculatorKey: string | null
  rate: number | null
  amountNet: number | null
  amountGross: number | null
  /** Exact decimal string of `amountNet`; prefer it over the float copy. */
  amountNetExact?: string | null
  /** Exact decimal string of `amountGross`; prefer it over the float copy. */
  amountGrossExact?: string | null
  currencyCode: string | null
  position: number
  customFields?: Record<string, unknown> | null
  customFieldSetId?: string | null
  metadata?: Record<string, unknown> | null
}

export type AdjustmentSubmitPayload = {
  id?: string
  label: string | null
  code: string | null
  kind: SalesAdjustmentKind
  calculatorKey: string | null
  rate?: number | null
  amountNet?: number | null
  amountGross?: number | null
  /** Exact decimal string of `amountNet`; prefer it over the float copy. */
  amountNetExact?: string | null
  /** Exact decimal string of `amountGross`; prefer it over the float copy. */
  amountGrossExact?: string | null
  position?: number | null
  currencyCode: string
  customFields?: Record<string, unknown> | null
  metadata?: Record<string, unknown> | null
}

type AdjustmentDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  kind: 'order' | 'quote'
  documentId?: string | null
  currencyCode: string | null | undefined
  kindOptions: DictionaryOption[]
  loadKindOptions: () => Promise<DictionaryOption[]>
  labels: {
    addTitle: string
    editTitle: string
    submitCreate: string
    submitUpdate: string
  }
  initialAdjustment?: AdjustmentRowData | null
  onSubmit: (payload: AdjustmentSubmitPayload) => Promise<void>
  onSubmitSuccess?: () => Promise<void> | void
}

const normalizeNumber = (value: unknown): number | null => {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim().length) {
    const parsed = Number(value)
    if (!Number.isNaN(parsed)) return parsed
  }
  return null
}

const formatTaxRateLabel = (rate: TaxRateOption): string => {
  const extras: string[] = []
  if (typeof rate.rate === 'number' && Number.isFinite(rate.rate)) {
    extras.push(`${rate.rate}%`)
  }
  if (rate.code) {
    extras.push(rate.code.toUpperCase())
  }
  if (!extras.length) return rate.name
  return `${rate.name} • ${extras.join(' · ')}`
}

const mapTaxRateOption = (item: Record<string, unknown>): TaxRateOption | null => {
  const id = typeof item.id === 'string' ? item.id : null
  const name =
    typeof item.name === 'string' && item.name.trim().length
      ? item.name.trim()
      : typeof item.code === 'string'
        ? item.code
        : null
  if (!id || !name) return null
  const rate = normalizeNumber((item as any).rate)
  const code =
    typeof (item as any).code === 'string' && (item as any).code.trim().length
      ? (item as any).code.trim()
      : null
  const isDefault = Boolean((item as any).isDefault ?? (item as any).is_default)
  return { id, name, code, rate: Number.isFinite(rate) ? rate : null, isDefault }
}

const mergeTaxRateOptions = (
  options: TaxRateOption[],
  selected: TaxRateOption | null,
): TaxRateOption[] => {
  if (!selected) return options
  if (options.some((option) => option.id === selected.id)) return options
  return [selected, ...options]
}

const resolveModeFromAdjustment = (adjustment?: AdjustmentRowData | null): 'rate' | 'amount' => {
  if (!adjustment) return 'amount'
  const metadataMode =
    typeof adjustment.metadata === 'object' && adjustment.metadata
      ? (adjustment.metadata as any).calculationMode
      : null
  if (metadataMode === 'rate' || metadataMode === 'amount') return metadataMode
  const rateValue = normalizeNumber(adjustment.rate)
  const amountNetValue = normalizeNumber(adjustment.amountNet)
  const amountGrossValue = normalizeNumber(adjustment.amountGross)
  const hasAmounts = Number.isFinite(amountNetValue) || Number.isFinite(amountGrossValue)
  if (Number.isFinite(rateValue) && (rateValue !== 0 || !hasAmounts)) return 'rate'
  if (hasAmounts) return 'amount'
  return 'amount'
}

const PROVIDER_CALCULATOR_PREFIXES = ['shipping-provider:', 'payment-provider:']

export function AdjustmentDialog({
  open,
  onOpenChange,
  kind,
  documentId,
  currencyCode,
  kindOptions,
  loadKindOptions,
  labels,
  initialAdjustment,
  onSubmit,
  onSubmitSuccess,
}: AdjustmentDialogProps) {
  const t = useT()
  const locale = useLocale()
  const parseUserNumber = React.useCallback((value: unknown): number | null => {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null
    return typeof value === 'string' ? parseLocaleNumber(value, locale) : null
  }, [locale])
  const parseUserAmount = React.useCallback((value: unknown): string | null => {
    if (typeof value === 'string') {
      const canonical = parseLocaleDecimal(value, locale)
      return canonical === null ? null : toExactAmount(canonical)
    }
    return toExactAmount(value)
  }, [locale])
  const formatStoredAmount = React.useCallback((exact: unknown, fallback: unknown): string | number => {
    const canonical = toExactAmount(exact)
    if (canonical !== null) return formatLocaleDecimalInput(canonical, locale)
    return typeof fallback === 'number' || typeof fallback === 'string' ? fallback : ''
  }, [locale])
  const currencyDecimalPlaces = useCurrencyDecimalPlaces(currencyCode)
  const currencyPrecision = React.useMemo<CurrencyPrecision>(
    () => ({ code: currencyCode, decimalPlaces: currencyDecimalPlaces }),
    [currencyCode, currencyDecimalPlaces],
  )
  const dialogContentRef = React.useRef<HTMLDivElement | null>(null)
  const entityId = kind === 'order' ? E.sales.sales_order_adjustment : E.sales.sales_quote_adjustment
  const initialMode: 'rate' | 'amount' = resolveModeFromAdjustment(initialAdjustment)
  const [mode, setMode] = React.useState<'rate' | 'amount'>(initialMode)
  const [formResetKey, setFormResetKey] = React.useState(0)
  const [isPreparing, setIsPreparing] = React.useState(true)
  const preparedSourceRef = React.useRef<string | null>(null)
  const adjustmentSourceKey = `${kind}:${initialAdjustment?.id ?? 'new'}`
  const [taxRates, setTaxRates] = React.useState<TaxRateOption[]>([])
  const [taxRatesLoadFailed, setTaxRatesLoadFailed] = React.useState(false)
  const [isLoadingTaxRates, setIsLoadingTaxRates] = React.useState(false)
  const taxRatesRef = React.useRef<TaxRateOption[]>([])
  const taxRatesLoadedRef = React.useRef(false)
  const taxRatesRequestIdRef = React.useRef(0)
  const isMountedRef = React.useRef(true)
  const selectedTaxRateIdRef = React.useRef<string | null>(null)
  const taxRateTriggerRef = React.useRef<HTMLButtonElement | null>(null)
  const retryTaxRatesButtonRef = React.useRef<HTMLButtonElement | null>(null)
  const lastAmountChangedRef = React.useRef<'net' | 'gross' | null>(null)

  React.useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
    }
  }, [])
  const [initialValues, setInitialValues] = React.useState<AdjustmentFormState>(() => ({
    id: undefined,
    label: '',
    code: '',
    kind: (kindOptions[0]?.value as SalesAdjustmentKind) ?? 'custom',
    mode: initialMode,
    calculatorKey: '',
    rate: '',
    amountNet: '',
    amountGross: '',
    position: '',
    customFieldSetId: null,
    taxRateId: null,
    taxRateValue: null,
  }))

  const taxRateMap = React.useMemo(
    () =>
      taxRates.reduce<Map<string, TaxRateOption>>((acc, rate) => {
        acc.set(rate.id, rate)
        return acc
      }, new Map()),
    [taxRates]
  )

  const resolveTaxRateValue = React.useCallback(
    (values: Record<string, unknown>): number | null => {
      const fallback = normalizeNumber((values as any)?.taxRateValue)
      if (Number.isFinite(fallback)) return fallback
      const rateId =
        typeof (values as any)?.taxRateId === 'string' && (values as any)?.taxRateId.trim().length
          ? (values as any)?.taxRateId.trim()
          : null
      if (rateId) {
        const option = taxRateMap.get(rateId)
        const parsed = normalizeNumber(option?.rate)
        if (Number.isFinite(parsed)) return parsed
      }
      return null
    },
    [taxRateMap]
  )

  const loadTaxRates = React.useCallback(async (options?: { force?: boolean; focusTriggerOnSuccess?: boolean }): Promise<TaxRateOption[]> => {
    if (!options?.force && taxRatesLoadedRef.current && taxRatesRef.current.length) return taxRatesRef.current
    const requestId = ++taxRatesRequestIdRef.current
    const isCurrent = () => isMountedRef.current && requestId === taxRatesRequestIdRef.current
    const preserveSelected = (nextRates: TaxRateOption[]): TaxRateOption[] => {
      const selectedId = selectedTaxRateIdRef.current
      if (!selectedId) return nextRates
      const existingSelected = taxRatesRef.current.find((rate) => rate.id === selectedId) ?? null
      return mergeTaxRateOptions(nextRates, existingSelected)
    }
    if (isMountedRef.current) {
      setIsLoadingTaxRates(true)
    }
    const collectedItems: Record<string, unknown>[] = []
    try {
      const collected = await collectPaginatedPages<Record<string, unknown>>(
        async (page) => {
          if (!isCurrent()) {
            return { items: [] }
          }
          const response = await apiCall<{
            items?: Array<Record<string, unknown>>
            pageSize?: number
            totalPages?: number
            totalIsCapped?: boolean
          }>(
            `/api/sales/tax-rates?page=${page}&pageSize=100`,
            undefined,
            { fallback: { items: [] } },
          )
          if (!isCurrent()) {
            return { items: [] }
          }
          if (!response.ok) {
            throw new Error('Failed to load tax rates')
          }
          const pageItems = Array.isArray(response.result?.items) ? response.result.items : []
          collectedItems.push(...pageItems)
          return {
            items: pageItems,
            pageSize: typeof response.result?.pageSize === 'number' ? response.result.pageSize : null,
            totalPages: typeof response.result?.totalPages === 'number' ? response.result.totalPages : null,
            totalIsCapped: response.result?.totalIsCapped === true,
          }
        },
        { pageSize: 100, maxPages: 50 },
      )
      if (!isCurrent()) {
        return taxRatesRef.current
      }
      if (!collected.complete) {
        throw new Error('Tax rates list is incomplete')
      }
      const parsed = preserveSelected(
        collected.items
          .map<TaxRateOption | null>((item) => mapTaxRateOption(item))
          .filter((entry): entry is TaxRateOption => Boolean(entry)),
      )
      taxRatesRef.current = parsed
      taxRatesLoadedRef.current = true
      setTaxRates(parsed)
      setTaxRatesLoadFailed(false)
      if (options?.focusTriggerOnSuccess && parsed.length > 0 && typeof window !== 'undefined') {
        window.requestAnimationFrame(() => {
          if (isMountedRef.current) {
            taxRateTriggerRef.current?.focus()
          }
        })
      }
      return parsed
    } catch (err) {
      if (!isCurrent()) {
        return taxRatesRef.current
      }
      logger.error('sales.tax-rates.fetch', { err })
      reportTelemetryError(err, { module: 'sales', code: 'sales.tax_rates_fetch_failed' })
      taxRatesLoadedRef.current = false
      if (collectedItems.length > 0) {
        const partialParsed = preserveSelected(
          collectedItems
            .map<TaxRateOption | null>((item) => mapTaxRateOption(item))
            .filter((entry): entry is TaxRateOption => Boolean(entry)),
        )
        if (partialParsed.length > 0) {
          taxRatesRef.current = partialParsed
          setTaxRates(partialParsed)
        }
      }
      setTaxRatesLoadFailed(true)
      return taxRatesRef.current
    } finally {
      if (isCurrent()) {
        setIsLoadingTaxRates(false)
      }
    }
  }, [])

  const loadTaxRateById = React.useCallback(async (taxRateId: string): Promise<TaxRateOption | null> => {
    const response = await apiCall<{ items?: Array<Record<string, unknown>> }>(
      `/api/sales/tax-rates?id=${encodeURIComponent(taxRateId)}&pageSize=1`,
      undefined,
      { fallback: { items: [] } },
    )
    const items = Array.isArray(response.result?.items) ? response.result.items : []
    return (
      items
        .map<TaxRateOption | null>((item) => mapTaxRateOption(item))
        .find((entry): entry is TaxRateOption => entry?.id === taxRateId) ?? null
    )
  }, [])

  React.useEffect(() => {
    const selectedId =
      typeof initialValues.taxRateId === 'string' && initialValues.taxRateId.trim().length
        ? initialValues.taxRateId.trim()
        : null
    selectedTaxRateIdRef.current = selectedId
    if (!selectedId || taxRates.some((rate) => rate.id === selectedId)) return
    let cancelled = false
    loadTaxRateById(selectedId)
      .then((selected) => {
        if (cancelled || !isMountedRef.current) return
        taxRatesRef.current = mergeTaxRateOptions(taxRatesRef.current, selected)
        setTaxRates((current) => mergeTaxRateOptions(current, selected))
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [initialValues.taxRateId, loadTaxRateById, taxRates])

  const applyOppositeAmount = React.useCallback(
    (
      source: 'net' | 'gross',
      rawValue: string,
      values: Record<string, unknown>,
      setFormValue?: (key: string, value: unknown) => void
    ) => {
      if (mode !== 'amount') return
      if (!rawValue || rawValue.trim() === '') {
        if (!setFormValue) return
        setFormValue(source === 'net' ? 'amountGross' : 'amountNet', '')
        return
      }
      const rateValue = resolveTaxRateValue(values)
      if (!Number.isFinite(rateValue)) return
      const exact = parseUserAmount(rawValue)
      if (exact === null) return
      if (!setFormValue) return
      if (source === 'net') {
        setFormValue('amountGross', formatLocaleDecimalInput(autoFillOppositeAmount('net', exact, rateValue, currencyPrecision), locale))
      } else {
        setFormValue('amountNet', formatLocaleDecimalInput(autoFillOppositeAmount('gross', exact, rateValue, currencyPrecision), locale))
      }
    },
    [currencyPrecision, locale, mode, parseUserAmount, resolveTaxRateValue]
  )

  React.useEffect(() => {
    if (!open) {
      preparedSourceRef.current = null
      taxRatesRequestIdRef.current += 1
      setIsLoadingTaxRates(false)
      setTaxRatesLoadFailed(false)
      setIsPreparing(true)
      return
    }
    if (preparedSourceRef.current === adjustmentSourceKey) return
    setIsPreparing(true)
    let mounted = true
    if (!kindOptions.length) {
      void loadKindOptions()
    }
    const prepare = async () => {
      const rates = await loadTaxRates()
      if (!mounted) return
      const metaTaxRateId =
        typeof initialAdjustment?.metadata === 'object' &&
        initialAdjustment?.metadata &&
        typeof (initialAdjustment.metadata as any).taxRateId === 'string'
          ? (initialAdjustment.metadata as any).taxRateId
          : null
      const metaTaxRateValue =
        typeof initialAdjustment?.metadata === 'object' &&
        initialAdjustment?.metadata &&
        Number.isFinite(normalizeNumber((initialAdjustment.metadata as any).taxRate))
          ? Number(normalizeNumber((initialAdjustment.metadata as any).taxRate))
          : null
      const defaultRate = rates.find((rate) => rate.isDefault) ?? null
      const resolvedMode = resolveModeFromAdjustment(initialAdjustment)
      const next: AdjustmentFormState = {
        id: initialAdjustment?.id,
        label: initialAdjustment?.label ?? '',
        code: initialAdjustment?.code ?? '',
        kind: initialAdjustment?.kind ?? (kindOptions[0]?.value as SalesAdjustmentKind) ?? 'custom',
        mode: resolvedMode,
        calculatorKey: initialAdjustment?.calculatorKey ?? '',
        rate: initialAdjustment?.rate ?? '',
        amountNet: formatStoredAmount(initialAdjustment?.amountNetExact, initialAdjustment?.amountNet),
        amountGross: formatStoredAmount(initialAdjustment?.amountGrossExact, initialAdjustment?.amountGross),
        position: initialAdjustment?.position ?? '',
        customFieldSetId: initialAdjustment?.customFieldSetId ?? null,
        taxRateId: metaTaxRateId ?? defaultRate?.id ?? null,
        taxRateValue:
          metaTaxRateValue ??
          (Number.isFinite(defaultRate?.rate ?? null) ? (defaultRate?.rate as number) : null),
      }
      const customValues = extractCustomFieldValues(initialAdjustment as Record<string, unknown> | null)
      setInitialValues({ ...next, ...customValues })
      setMode(resolvedMode)
      setFormResetKey((prev) => prev + 1)
      preparedSourceRef.current = adjustmentSourceKey
      setIsPreparing(false)
    }
    prepare().catch(() => {})
    return () => {
      mounted = false
    }
  }, [adjustmentSourceKey, formatStoredAmount, initialAdjustment, kindOptions, loadKindOptions, loadTaxRates, open])

  const fields = React.useMemo<CrudField<AdjustmentFormState>[]>(() => {
    const percentSuffix = (
      <div className="flex h-9 items-center rounded-r-md border border-l-0 bg-muted px-3 text-sm font-semibold text-muted-foreground">
        %
      </div>
    )
    return [
      {
        id: 'label',
        label: t('sales.documents.adjustments.label', 'Label'),
        type: 'text',
        placeholder: t('sales.documents.adjustments.labelPlaceholder', 'e.g. Shipping fee'),
        required: true,
      },
      {
        id: 'code',
        label: t('sales.documents.adjustments.code', 'Code'),
        type: 'text',
        placeholder: t('sales.documents.adjustments.codePlaceholder', 'PROMO10'),
      },
      {
        id: 'kind',
        label: t('sales.documents.adjustments.kindLabel', 'Kind'),
        type: 'custom',
        required: true,
        component: ({ value, setValue }) => (
          <DictionaryEntrySelect
            value={typeof value === 'string' ? value : undefined}
            onChange={(next) => setValue(next ?? 'custom')}
            fetchOptions={loadKindOptions}
            allowInlineCreate={false}
            manageHref="/backend/config/sales#adjustment-kinds"
            selectClassName="w-full"
            sortOptions="none"
            labels={{
              placeholder: t('sales.documents.adjustments.kindSelect.placeholder', 'Select adjustment kind…'),
              addLabel: t('sales.config.adjustmentKinds.actions.add', 'Add adjustment kind'),
              addPrompt: t(
                'sales.config.adjustmentKinds.dialog.createDescription',
                'Define a reusable adjustment kind shown in document adjustment dialogs.'
              ),
              dialogTitle: t('sales.config.adjustmentKinds.dialog.createTitle', 'Create adjustment kind'),
              valueLabel: t('sales.config.adjustmentKinds.form.codeLabel', 'Code'),
              valuePlaceholder: t('sales.config.adjustmentKinds.form.codePlaceholder', 'e.g. discount'),
              labelLabel: t('sales.config.adjustmentKinds.form.labelLabel', 'Label'),
              labelPlaceholder: t('sales.config.adjustmentKinds.form.labelPlaceholder', 'e.g. Discount'),
              emptyError: t('sales.config.adjustmentKinds.errors.required', 'Code is required.'),
              cancelLabel: t('ui.actions.cancel', 'Cancel'),
              saveLabel: t('ui.actions.save', 'Save'),
              saveShortcutHint: t('ui.actions.saveShortcut', 'Cmd/Ctrl + Enter'),
              successCreateLabel: t('sales.config.adjustmentKinds.messages.created', 'Adjustment kind created.'),
              errorLoad: t('sales.config.adjustmentKinds.errors.load', 'Failed to load adjustment kinds.'),
              errorSave: t('sales.config.adjustmentKinds.errors.save', 'Failed to save adjustment kind.'),
              loadingLabel: t('sales.config.adjustmentKinds.loading', 'Loading adjustment kinds…'),
              manageTitle: t('sales.config.adjustmentKinds.title', 'Adjustment kinds'),
            }}
            showLabelInput={false}
          />
        ),
      },
      {
        id: 'calculatorKey',
        label: t('sales.documents.adjustments.calculatorKey', 'Calculator key'),
        type: 'text',
        placeholder: 'optional',
      },
      {
        id: 'mode',
        label: t('sales.documents.adjustments.amountMode', 'Calculation mode'),
        type: 'custom',
        component: ({ value, setValue }) => {
          const currentMode = value === 'rate' || value === 'amount' ? value : mode
          return (
            <div className="inline-flex rounded-md border bg-muted/50 p-1 text-sm font-medium">
              {(['rate', 'amount'] as const).map((option) => (
                <button
                  key={option}
                  type="button"
                  className={`rounded px-3 py-1 transition-colors ${
                    currentMode === option ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground'
                  }`}
                  onClick={() => {
                    setMode(option)
                    setValue?.(option)
                    if (option === 'rate') {
                      const form = dialogContentRef.current?.querySelector('form')
                      const rateInput = form?.querySelector<HTMLInputElement>('input[name="rate"]')
                      rateInput?.focus()
                    }
                  }}
                >
                  {option === 'rate'
                    ? t('sales.documents.adjustments.mode.rate', 'Percentage')
                    : t('sales.documents.adjustments.mode.amount', 'Fixed amount')}
                </button>
              ))}
            </div>
          )
        },
      },
      {
        id: 'rate',
        label: t('sales.documents.adjustments.rate', 'Rate'),
        type: 'custom',
        placeholder: '0.00',
        required: mode === 'rate',
        component: ({ value, setValue }) => (
          <div className="flex items-center">
            <Input
              value={typeof value === 'string' ? value : typeof value === 'number' ? formatLocaleNumberInput(value, locale) : ''}
              onChange={(event) => setValue(event.target.value)}
              placeholder="0.00"
              disabled={mode !== 'rate'}
              className="rounded-r-none"
            />
            {percentSuffix}
          </div>
        ),
      },
      {
        id: 'amountNet',
        label: t('sales.documents.adjustments.amountNet', 'Net amount'),
        type: 'custom',
        placeholder: '0.00',
        required: mode === 'amount',
        disabled: mode !== 'amount',
        layout: 'half',
        component: ({ value, setValue, setFormValue, values }) => (
          <Input
            value={typeof value === 'string' ? value : typeof value === 'number' ? formatLocaleNumberInput(value, locale) : ''}
            onChange={(event) => {
              setValue(event.target.value)
              lastAmountChangedRef.current = 'net'
              applyOppositeAmount('net', event.target.value, values ?? {}, setFormValue)
            }}
            placeholder="0.00"
            disabled={mode !== 'amount'}
          />
        ),
      },
      {
        id: 'amountGross',
        label: t('sales.documents.adjustments.amountGross', 'Gross amount'),
        type: 'custom',
        placeholder: '0.00',
        disabled: mode !== 'amount',
        layout: 'half',
        component: ({ value, setValue, setFormValue, values }) => (
          <Input
            value={typeof value === 'string' ? value : typeof value === 'number' ? formatLocaleNumberInput(value, locale) : ''}
            onChange={(event) => {
              setValue(event.target.value)
              lastAmountChangedRef.current = 'gross'
              applyOppositeAmount('gross', event.target.value, values ?? {}, setFormValue)
            }}
            placeholder="0.00"
            disabled={mode !== 'amount'}
          />
        ),
      },
      {
        id: 'taxRateId',
        label: t('sales.documents.adjustments.taxRate', 'Tax class'),
        type: 'custom',
        layout: 'half',
        component: ({ labelId, value, setValue, setFormValue, values }) => {
          const resolvedValue =
            typeof value === 'string' && value.trim().length
              ? value
              : null
          const rateId =
            resolvedValue ??
            (() => {
              const rateValue = normalizeNumber(
                (values as any)?.taxRateValue ?? (values as any)?.taxRate
              )
              if (!Number.isFinite(rateValue)) return null
              const match = taxRatesRef.current.find(
                (rate) => Number.isFinite(rate.rate) && rate.rate === rateValue
              )
              return match?.id ?? null
            })()
          const selectedTaxRate = rateId ? taxRateMap.get(rateId) ?? null : null
          const handleChange = (event: React.ChangeEvent<HTMLSelectElement>) => {
            const nextId = event.target.value || null
            const option = nextId ? taxRateMap.get(nextId) ?? null : null
            setValue(nextId)
            const normalizedRate = normalizeNumber(option?.rate)
            setFormValue?.('taxRateValue', Number.isFinite(normalizedRate) ? normalizedRate : null)
            const rateNumeric = Number.isFinite(normalizedRate) ? normalizedRate : null
            if (rateNumeric === null) return
            const lastChanged = lastAmountChangedRef.current
            if (mode !== 'amount') return
            if (lastChanged === 'gross') {
              const gross = parseUserAmount(values?.amountGross)
              if (gross !== null) {
                setFormValue?.('amountNet', formatLocaleDecimalInput(autoFillOppositeAmount('gross', gross, rateNumeric, currencyPrecision), locale))
              }
              return
            }
            const net = parseUserAmount(values?.amountNet)
            if (net !== null) {
              setFormValue?.('amountGross', formatLocaleDecimalInput(autoFillOppositeAmount('net', net, rateNumeric, currencyPrecision), locale))
            }
          }
          return (
            <div>
              <div className="flex items-center gap-2">
                <Select
                  value={rateId || undefined}
                  onValueChange={(value) => handleChange({ target: { value } } as React.ChangeEvent<HTMLSelectElement>)}
                  disabled={!taxRates.length}
                >
                  <SelectTrigger ref={taxRateTriggerRef} aria-labelledby={labelId}>
                    <SelectValue
                      placeholder={
                        taxRates.length || taxRatesLoadFailed
                          ? t('sales.documents.adjustments.taxRate.placeholder', 'No tax class selected')
                          : t('sales.documents.adjustments.taxRate.empty', 'No tax classes available')
                      }
                    >
                      {selectedTaxRate ? formatTaxRateLabel(selectedTaxRate) : undefined}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {taxRates.map((rate) => (
                      <SelectItem key={rate.id} value={rate.id}>
                        {formatTaxRateLabel(rate)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  onClick={() => {
                    if (typeof window !== 'undefined') {
                      window.open('/backend/config/sales?section=tax-rates', '_blank', 'noopener,noreferrer')
                    }
                  }}
                  title={t('sales.documents.adjustments.taxRate.manage', 'Manage tax classes')}
                >
                  <Settings className="h-4 w-4" />
                  <span className="sr-only">
                    {t('sales.documents.adjustments.taxRate.manage', 'Manage tax classes')}
                  </span>
                </Button>
              </div>
              {taxRatesLoadFailed ? (
                <Alert
                  status="error"
                  style="lighter"
                  size="xs"
                  className="mt-field-hint"
                  action={
                    <Button
                      ref={retryTaxRatesButtonRef}
                      type="button"
                      variant="link"
                      size="2xs"
                      className="h-auto px-0"
                      disabled={isLoadingTaxRates}
                      onClick={() => {
                        const hadFocus =
                          typeof document !== 'undefined' &&
                          document.activeElement === retryTaxRatesButtonRef.current
                        void loadTaxRates({ force: true, focusTriggerOnSuccess: hadFocus })
                      }}
                    >
                      {t('sales.documents.adjustments.taxRate.retry', 'Try again')}
                    </Button>
                  }
                >
                  {t('sales.documents.adjustments.taxRate.loadError', 'Could not load tax classes.')}
                </Alert>
              ) : null}
            </div>
          )
        },
      },
      {
        id: 'taxRateValue',
        label: '',
        type: 'custom',
        component: () => null,
      },
      {
        id: 'position',
        label: t('sales.documents.adjustments.position', 'Position'),
        type: 'number',
        placeholder: '0',
      },
      {
        id: 'currencyDisplay',
        label: t('sales.documents.adjustments.currency', 'Currency'),
        type: 'custom',
        component: () => (
          <Badge variant="outline" className="px-3 py-2 text-sm font-semibold">
            {currencyCode ? currencyCode.toUpperCase() : t('sales.documents.adjustments.currencyPlaceholder', 'e.g. USD')}
          </Badge>
        ),
      },
    ]
  }, [applyOppositeAmount, currencyCode, currencyPrecision, isLoadingTaxRates, loadKindOptions, loadTaxRates, locale, mode, parseUserAmount, t, taxRates, taxRatesLoadFailed, taxRateMap])

  const groups = React.useMemo<CrudFormGroup[]>(() => {
    return [
      { id: 'adjustment-core', fields },
      {
        id: 'adjustment-custom',
        column: 2,
        title: t('entities.customFields.title', 'Custom fields'),
        kind: 'customFields',
      },
    ]
  }, [fields, t])

  const resolveFormMode = React.useCallback(
    (values: Record<string, unknown>): 'rate' | 'amount' => {
      const raw = values.mode
      if (raw === 'rate' || raw === 'amount') return raw
      return mode
    },
    [mode]
  )

  const handleSubmit = React.useCallback(
    async (values: Record<string, unknown>) => {
      const calculationMode = resolveFormMode(values)
      const resolvedCurrency = currencyCode ? currencyCode.toUpperCase() : ''
      if (!resolvedCurrency || resolvedCurrency.length !== 3) {
        throw createCrudFormError(
          t('sales.documents.adjustments.errorCurrency', 'Currency is required.'),
          { currencyCode: t('sales.documents.adjustments.errorCurrency', 'Currency is required.') }
        )
      }
      const label = typeof values.label === 'string' ? values.label.trim() : ''
      if (!label.length) {
        throw createCrudFormError(
          t('sales.documents.adjustments.labelRequired', 'Label is required.'),
          { label: t('sales.documents.adjustments.labelRequired', 'Label is required.') }
        )
      }
      const percentageRate = parseUserNumber(values.rate)
      const amountNet = parseUserAmount(values.amountNet)
      const amountGross = parseUserAmount(values.amountGross)
      if (calculationMode === 'rate') {
        if (!Number.isFinite(percentageRate)) {
          throw createCrudFormError(
            t('sales.documents.adjustments.errorRate', 'Enter a percentage rate.'),
            { rate: t('sales.documents.adjustments.errorRate', 'Enter a percentage rate.') }
          )
        }
      } else {
        if (amountNet === null && amountGross === null) {
          throw createCrudFormError(
            t('sales.documents.adjustments.errorAmount', 'Provide at least one amount.'),
            { amountNet: t('sales.documents.adjustments.errorAmount', 'Provide at least one amount.') }
          )
        }
      }
      const resolvedKind =
        typeof values.kind === 'string' && values.kind.trim().length ? values.kind.trim() : 'custom'
      if (resolvedKind === 'return') {
        const hasNonZeroValue =
          calculationMode === 'rate'
            ? Number.isFinite(percentageRate) && percentageRate !== 0
            : (amountNet !== null && compareDecimals(amountNet, 0) !== 0) ||
              (amountGross !== null && compareDecimals(amountGross, 0) !== 0)
        if (!hasNonZeroValue) {
          const message = t(
            'sales.documents.adjustments.errorReturnZero',
            'Return adjustments must use a non-zero amount. Create the return through the Returns tab instead.'
          )
          throw createCrudFormError(message, { amountNet: message })
        }
      }
      const customFields = collectCustomFieldValues(values, {
        transform: (value) => normalizeCustomFieldSubmitValue(value),
      })
      const rateValue = resolveTaxRateValue(values)
      const selectedRateId =
        typeof values.taxRateId === 'string' && values.taxRateId.trim().length
          ? values.taxRateId
          : null
      const metadata: Record<string, unknown> = {
        ...(typeof initialAdjustment?.metadata === 'object' && initialAdjustment?.metadata
          ? initialAdjustment.metadata
          : {}),
      }
      const isEditingProviderAdjustment =
        typeof initialAdjustment?.calculatorKey === 'string' &&
        PROVIDER_CALCULATOR_PREFIXES.some((prefix) =>
          (initialAdjustment?.calculatorKey ?? '').startsWith(prefix)
        )
      if (selectedRateId) metadata.taxRateId = selectedRateId
      if (Number.isFinite(rateValue)) metadata.taxRate = rateValue
      if (isEditingProviderAdjustment) {
        metadata.manualOverride = true
      }
      metadata.calculationMode = calculationMode

      const payload: AdjustmentSubmitPayload = {
        id: typeof values.id === 'string' ? values.id : initialAdjustment?.id,
        label,
        code:
          typeof values.code === 'string' && values.code.trim().length ? values.code.trim() : null,
        kind:
          typeof values.kind === 'string' && values.kind.trim().length
            ? (values.kind as SalesAdjustmentKind)
            : 'custom',
        calculatorKey:
          typeof values.calculatorKey === 'string' && values.calculatorKey.trim().length
            ? values.calculatorKey.trim()
            : null,
        rate: calculationMode === 'rate' && Number.isFinite(percentageRate) ? percentageRate : null,
        amountNet: calculationMode === 'amount' && amountNet !== null ? decimalToNumber(amountNet) : null,
        amountGross: calculationMode === 'amount' && amountGross !== null ? decimalToNumber(amountGross) : null,
        amountNetExact: calculationMode === 'amount' ? amountNet : null,
        amountGrossExact: calculationMode === 'amount' ? amountGross : null,
        position: Number.isFinite(normalizeNumber(values.position)) ? Number(normalizeNumber(values.position)) : null,
        currencyCode: resolvedCurrency,
        customFields: Object.keys(customFields).length ? normalizeCustomFieldValues(customFields) : null,
        metadata: Object.keys(metadata).length ? metadata : null,
      }
      await onSubmit(payload)
      if (!documentId && !onSubmitSuccess) {
        onOpenChange(false)
      }
    },
    [
      currencyCode,
      documentId,
      initialAdjustment?.calculatorKey,
      initialAdjustment?.id,
      initialAdjustment?.metadata,
      onOpenChange,
      onSubmit,
      onSubmitSuccess,
      parseUserAmount,
      parseUserNumber,
      resolveFormMode,
      resolveTaxRateValue,
      t,
    ]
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
        className="sm:max-w-5xl"
        onKeyDown={handleKeyDown}
        ref={dialogContentRef}
      >
        <DialogHeader>
          <DialogTitle>{initialAdjustment ? labels.editTitle : labels.addTitle}</DialogTitle>
        </DialogHeader>
        {isPreparing || preparedSourceRef.current !== adjustmentSourceKey ? (
          <LoadingMessage label={t('sales.documents.adjustments.loading', 'Loading adjustments…')} />
        ) : (
          <CrudForm<AdjustmentFormState>
            key={formResetKey}
            formId={documentId ? `record-lock:sales.${kind}:${documentId}` : undefined}
            resourceKind={documentId ? `sales.${kind}` : undefined}
            resourceId={documentId ?? undefined}
            embedded
            fields={fields}
            groups={groups}
            entityId={entityId}
            initialValues={initialValues}
            submitLabel={initialAdjustment ? labels.submitUpdate : labels.submitCreate}
            onSubmit={handleSubmit}
            onSubmitSuccess={async () => {
              if (onSubmitSuccess) {
                await onSubmitSuccess()
              }
              onOpenChange(false)
            }}
            loadingMessage={t('sales.documents.adjustments.loading', 'Loading adjustments…')}
            customFieldsLoadingMessage={t('ui.forms.loading', 'Loading data...')}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}
