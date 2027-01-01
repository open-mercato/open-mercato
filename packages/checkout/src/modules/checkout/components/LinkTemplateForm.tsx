"use client"

import * as React from 'react'
import { useSearchParams } from 'next/navigation'
import { useT, useLocale, type TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { formatLocaleDecimalInput, formatLocaleNumberInput, parseLocaleDecimal } from '@open-mercato/shared/lib/number'
import { decimalToNumber, decimalToString, resolveExactDecimal } from '@open-mercato/shared/lib/decimal'
import {
  AlertTriangle,
  BadgeCheck,
  CircleDollarSign,
  Eye,
  FileCheck2,
  FileText,
  IdCard,
  MessageSquare,
  Plus,
  Send,
  Shield,
  Sparkles,
  Trash2,
  WalletCards,
} from 'lucide-react'
import { slugify } from '@open-mercato/shared/lib/slugify'
import { CrudForm, type CrudField, type CrudFormGroup, type CrudFormGroupComponentProps } from '@open-mercato/ui/backend/CrudForm'
import { ComboboxInput, type ComboboxOption } from '@open-mercato/ui/backend/inputs'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { RecordNotFoundState } from '@open-mercato/ui/backend/detail'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { SwitchableMarkdownInput } from '@open-mercato/ui/backend/inputs'
import {
  mergeCheckoutLegalDocumentDefaults,
  type CheckoutLegalDocumentDefaultItem,
} from '../lib/optionalLegalServices'
import { apiCall, apiCallOrThrow, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { collectCustomFieldValues } from '@open-mercato/ui/backend/utils/customFieldValues'
import { Button } from '@open-mercato/ui/primitives/button'
import { ColorPicker } from '@open-mercato/ui/primitives/color-picker'
import { Input } from '@open-mercato/ui/primitives/input'
import { PasswordInput } from '@open-mercato/ui/primitives/password-input'
import { Label } from '@open-mercato/ui/primitives/label'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@open-mercato/ui/primitives/tabs'
import { CHECKOUT_ENTITY_IDS } from '../lib/constants'
import { createCheckoutCustomFieldTextResolver } from '../lib/customFieldTranslations'
import { getLocalizedDefaultCheckoutCustomerFields } from '../lib/defaults'
import type { CustomerFieldDefinitionInput, PriceListItemInput } from '../data/validators'
import { getGatewayProviderConfigurationMessageKey } from '../lib/gatewayProviderAvailability'
import { findUncollectedPayerFields, PAYER_FIELD_CUSTOMER_FIELD_KEYS } from '../lib/payerFieldRequirements'
import { readCustomerFieldsSectionError } from '../lib/customerFieldErrors'
import { isRecordNotFoundError } from '../lib/recordNotFound'
import { CheckoutCurrencySelect } from './CheckoutCurrencySelect'
import { CustomerFieldsEditor } from './CustomerFieldsEditor'
import { GatewaySettingsFields } from './GatewaySettingsFields'
import { LogoUploadField } from './LogoUploadField'
import {
  CartTemplateLinesField,
  CheckoutTypeSection,
  hydrateCartTemplateLines,
  readCartTemplateLineDrafts,
  toCartTemplateLinesPayload,
} from './SimpleCheckoutFields'

type Props = {
  mode: 'link' | 'template'
  recordId?: string
}

type FormValues = Record<string, unknown>

type ProviderDescriptor = {
  providerKey: string
  label: string
  isConfigured?: boolean
  requiresConfiguration?: boolean
  configurationStatus?: 'configured' | 'missing_credentials' | 'disabled' | 'unmanaged' | null
  requiresPayerFields?: string[]
}

type TemplateSummary = {
  id: string
  name: string
  title?: string | null
  pricingMode?: string | null
  gatewayProviderKey?: string | null
}

type LegalDocumentValue = {
  title: string
  markdown: string
  required: boolean
}

type LegalDocumentsValue = {
  terms: LegalDocumentValue
  privacyPolicy: LegalDocumentValue
}

type PriceListItem = PriceListItemInput
// `amount` stays a raw locale-typed string while a row is being edited (issue #5828) —
// converted to an exact decimal string only at submit time.
type PriceListEditorItem = Omit<PriceListItem, 'amount'> & { amount: number | string }

const DEFAULT_COLORS = {
  primaryColor: '#1E3A8A',
  secondaryColor: '#F59E0B',
  backgroundColor: '#F8F4EE',
} as const

const SETTINGS_TABS_LIST_CLASS = 'h-auto w-full justify-start overflow-x-auto rounded-none border-b border-border bg-transparent p-0'
const SETTINGS_TABS_TRIGGER_CLASS = 'mr-8 h-auto rounded-none border-b-2 border-transparent bg-transparent px-0 py-2.5 text-sm font-medium text-muted-foreground shadow-none transition-colors hover:bg-transparent hover:text-foreground aria-selected:border-accent-indigo aria-selected:bg-transparent aria-selected:text-foreground aria-selected:shadow-none last:mr-0'

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function readNumberInputValue(value: unknown, locale?: string): string {
  if (typeof value === 'number' && Number.isFinite(value)) return formatLocaleNumberInput(value, locale)
  if (typeof value === 'string') return value
  return ''
}

// Money fields stay a raw locale-typed string while being edited (issue #5828) so an
// in-progress decimal separator is never dropped mid-keystroke; this converts to the
// canonical exact decimal string the API accepts right before submission, so no digit is
// lost to a float.
export function toSubmittedAmountExact(value: unknown, locale?: string): string | null {
  if (typeof value === 'number') return Number.isFinite(value) ? decimalToString(value) : null
  if (typeof value !== 'string') return null
  if (!value.trim()) return null
  return parseLocaleDecimal(value, locale)
}

/** Float copy of {@link toSubmittedAmountExact}. */
export function toSubmittedAmount(value: unknown, locale?: string): number | null {
  const exact = toSubmittedAmountExact(value, locale)
  return exact === null ? null : decimalToNumber(exact)
}


function isUnparseableAmount(value: unknown, locale?: string): boolean {
  return typeof value === 'string' && value.trim().length > 0 && toSubmittedAmountExact(value, locale) === null
}

// `toSubmittedAmount` turns unparseable text into `null`, which the API then reads as "no
// amount" (or, for a price-list row, coerces to 0), so the typed value would be lost silently
// (issue #6311). Collects the money fields of the active pricing mode that hold text the
// locale-aware parser cannot read, keyed by form path, so submission can stop with a field error.
export function collectUnparseableAmountPaths(values: Record<string, unknown>, locale?: string): string[] {
  const pricingMode = readString(values.pricingMode) || 'fixed'
  const candidates: Array<[string, unknown]> = values.checkoutType === 'simple_checkout'
    ? [
      ['flatRateShippingAmount', values.flatRateShippingAmount],
      ['flatRateShippingTaxRate', values.flatRateShippingTaxRate],
      ...readCartTemplateLineDrafts(values.cartTemplateLines).map((line, index): [string, unknown] => [`cartTemplateLines.${index}.unitPriceOverride`, line.unitPriceAmount]),
    ]
    : pricingMode === 'custom_amount'
      ? [['customAmountMin', values.customAmountMin], ['customAmountMax', values.customAmountMax]]
      : pricingMode === 'price_list'
        ? normalizePriceListItems(values.priceListItems).map((item, index) => [`priceListItems.${index}.amount`, item.amount])
        : [['fixedPriceAmount', values.fixedPriceAmount], ['fixedPriceOriginalAmount', values.fixedPriceOriginalAmount]]
  return candidates.filter(([, value]) => isUnparseableAmount(value, locale)).map(([path]) => path)
}

function readBoolean(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function cloneDefaultCustomerFields(t?: TranslateFn): CustomerFieldDefinitionInput[] {
  return getLocalizedDefaultCheckoutCustomerFields(t).map((field) => ({
    ...field,
    placeholder: typeof field.placeholder === 'string' ? field.placeholder : undefined,
  }))
}

function createDefaultLegalDocuments(): LegalDocumentsValue {
  return {
    terms: { title: '', markdown: '', required: false },
    privacyPolicy: { title: '', markdown: '', required: false },
  }
}

function createDefaultValues(t?: TranslateFn): FormValues {
  return {
    name: '',
    title: '',
    subtitle: '',
    description: '',
    slug: '',
    logoAttachmentId: null,
    logoUrl: null,
    ...DEFAULT_COLORS,
    themeMode: 'auto',
    displayCustomFieldsOnPage: false,
    checkoutType: 'pay_link',
    salesChannelId: null,
    flatRateShippingAmount: null,
    flatRateShippingCurrencyCode: 'USD',
    flatRateShippingLabel: '',
    flatRateShippingTaxRate: null,
    cartTemplateLines: [],
    pricingMode: 'fixed',
    fixedPriceAmount: null,
    fixedPriceCurrencyCode: 'USD',
    fixedPriceIncludesTax: true,
    fixedPriceOriginalAmount: null,
    customAmountMin: null,
    customAmountMax: null,
    customAmountCurrencyCode: 'USD',
    priceListItems: [],
    gatewayProviderKey: '',
    gatewaySettings: {},
    templateId: null,
    customFieldsetCode: null,
    collectCustomerDetails: true,
    customerFieldsSchema: cloneDefaultCustomerFields(t),
    legalDocuments: createDefaultLegalDocuments(),
    status: 'draft',
    maxCompletions: null,
    password: '',
    successTitle: '',
    successMessage: '',
    cancelTitle: '',
    cancelMessage: '',
    errorTitle: '',
    errorMessage: '',
    startEmailSubject: '',
    startEmailBody: '',
    sendStartEmail: true,
    successEmailSubject: '',
    successEmailBody: '',
    sendSuccessEmail: true,
    errorEmailSubject: '',
    errorEmailBody: '',
    sendErrorEmail: true,
  }
}

function normalizePriceListItems(value: unknown): PriceListEditorItem[] {
  if (!Array.isArray(value)) return []
  return value
    .map((item) => {
      if (!isRecord(item)) return null
      const id = readString(item.id).trim()
      const description = readString(item.description)
      // Preserve a string amount as-is — a row mid-edit carries the raw locale-typed text
      // (issue #5828); re-coercing it with `Number()` here would corrupt it on every render.
      const amount =
        typeof item.amount === 'number' || typeof item.amount === 'string' ? item.amount : 0
      const currencyCode = readString(item.currencyCode).trim().toUpperCase()
      return {
        id: id || `item_${Date.now()}`,
        description,
        amount,
        currencyCode: currencyCode || 'USD',
      }
    })
    .filter((item): item is PriceListEditorItem => item !== null)
}

function hydratePriceListItems(value: unknown, locale?: string): PriceListEditorItem[] {
  if (!Array.isArray(value)) return []
  return normalizePriceListItems(
    value.map((item) => {
      if (!isRecord(item)) return item
      const amount = toAmountInputValue(resolveExactDecimal(item.amountExact, item.amount), locale)
      return amount === null ? item : { ...item, amount }
    }),
  )
}

function normalizeCustomerFields(value: unknown, t?: TranslateFn): CustomerFieldDefinitionInput[] {
  if (!Array.isArray(value)) return cloneDefaultCustomerFields(t)
  return value.reduce<CustomerFieldDefinitionInput[]>((result, field, index) => {
    if (!isRecord(field)) return result
    const key = readString(field.key).trim()
    const label = readString(field.label).trim()
    const kind = readString(field.kind)
    if (!key || !label) return result
    if (!['text', 'multiline', 'boolean', 'select', 'radio'].includes(kind)) return result
    const options = Array.isArray(field.options)
      ? field.options.reduce<Array<{ value: string; label: string }>>((optionResult, option) => {
          if (!isRecord(option)) return optionResult
          const valuePart = readString(option.value).trim()
          const labelPart = readString(option.label).trim()
          if (!valuePart || !labelPart) return optionResult
          optionResult.push({ value: valuePart, label: labelPart })
          return optionResult
        }, [])
      : []
    result.push({
      key,
      label,
      kind: kind as CustomerFieldDefinitionInput['kind'],
      required: readBoolean(field.required),
      fixed: readBoolean(field.fixed),
      placeholder: readString(field.placeholder).trim() || undefined,
      options,
      sortOrder: typeof field.sortOrder === 'number' ? field.sortOrder : index,
    })
    return result
  }, [])
}

function readCustomerFields(value: unknown, t?: TranslateFn): CustomerFieldDefinitionInput[] {
  return Array.isArray(value) ? value as CustomerFieldDefinitionInput[] : cloneDefaultCustomerFields(t)
}

function normalizeLegalDocuments(value: unknown): LegalDocumentsValue {
  const defaults = createDefaultLegalDocuments()
  if (!isRecord(value)) return defaults
  const normalizeDocument = (raw: unknown, fallback: LegalDocumentValue): LegalDocumentValue => {
    if (!isRecord(raw)) return fallback
    return {
      title: readString(raw.title),
      markdown: readString(raw.markdown),
      required: readBoolean(raw.required),
    }
  }
  return {
    terms: normalizeDocument(value.terms, defaults.terms),
    privacyPolicy: normalizeDocument(value.privacyPolicy, defaults.privacyPolicy),
  }
}

function toAmountInputValue(exact: string | null, locale?: string): string | null {
  return exact === null ? null : formatLocaleDecimalInput(exact, locale)
}

export function normalizeFormValues(value: FormValues | null | undefined, t?: TranslateFn, locale?: string): FormValues {
  const defaults = createDefaultValues(t)
  const source = isRecord(value) ? value : {}
  const customFields = isRecord(source.customFields) ? source.customFields : {}

  const prefixedCustomFieldValues = Object.fromEntries(
    Object.entries(customFields).map(([key, fieldValue]) => [`cf_${key}`, fieldValue]),
  )

  return {
    ...defaults,
    ...source,
    ...prefixedCustomFieldValues,
    logoAttachmentId: readString(source.logoAttachmentId).trim() || null,
    logoUrl: readString(source.logoUrl).trim() || null,
    primaryColor: readString(source.primaryColor).trim() || defaults.primaryColor,
    secondaryColor: readString(source.secondaryColor).trim() || defaults.secondaryColor,
    backgroundColor: readString(source.backgroundColor).trim() || defaults.backgroundColor,
    gatewayProviderKey: readString(source.gatewayProviderKey).trim(),
    gatewaySettings: isRecord(source.gatewaySettings) ? source.gatewaySettings : {},
    customFieldsetCode: readString(source.customFieldsetCode).trim() || null,
    collectCustomerDetails: readBoolean(source.collectCustomerDetails, true),
    customerFieldsSchema: normalizeCustomerFields(source.customerFieldsSchema, t),
    legalDocuments: normalizeLegalDocuments(source.legalDocuments),
    priceListItems: hydratePriceListItems(source.priceListItems, locale),
    fixedPriceAmount: toAmountInputValue(resolveExactDecimal(source.fixedPriceAmountExact, source.fixedPriceAmount), locale),
    fixedPriceOriginalAmount: toAmountInputValue(
      resolveExactDecimal(source.fixedPriceOriginalAmountExact, source.fixedPriceOriginalAmount),
      locale,
    ),
    customAmountMin: toAmountInputValue(resolveExactDecimal(source.customAmountMinExact, source.customAmountMin), locale),
    customAmountMax: toAmountInputValue(resolveExactDecimal(source.customAmountMaxExact, source.customAmountMax), locale),
    fixedPriceCurrencyCode: readString(source.fixedPriceCurrencyCode).trim().toUpperCase() || 'USD',
    customAmountCurrencyCode: readString(source.customAmountCurrencyCode).trim().toUpperCase() || 'USD',
    checkoutType: source.checkoutType === 'simple_checkout' ? 'simple_checkout' : 'pay_link',
    salesChannelId: readString(source.salesChannelId).trim() || null,
    flatRateShippingAmount: isRecord(source.flatRateShipping)
      ? toAmountInputValue(resolveExactDecimal(source.flatRateShipping.amount, null), locale)
      : source.flatRateShippingAmount ?? null,
    flatRateShippingCurrencyCode: (isRecord(source.flatRateShipping) ? readString(source.flatRateShipping.currencyCode) : readString(source.flatRateShippingCurrencyCode)).trim().toUpperCase() || 'USD',
    flatRateShippingLabel: readString(source.flatRateShippingLabel),
    flatRateShippingTaxRate: toAmountInputValue(resolveExactDecimal(source.flatRateShippingTaxRate, null), locale),
    cartTemplateLines: hydrateCartTemplateLines(source.cartTemplateLines, locale),
    sendStartEmail: readBoolean(source.sendStartEmail, true),
    sendSuccessEmail: readBoolean(source.sendSuccessEmail, true),
    sendErrorEmail: readBoolean(source.sendErrorEmail, true),
  }
}

function buildSettingsPayload(values: FormValues, mode: Props['mode'], locale: string, publish: boolean): FormValues {
  const { flatRateShippingAmount, flatRateShippingCurrencyCode, cartTemplateLines, ...formValues } = values
  const flatRateAmount = toSubmittedAmountExact(flatRateShippingAmount, locale)
  return {
    ...formValues,
    status: publish ? 'active' : values.status,
    flatRateShipping: flatRateAmount === null
      ? null
      : { amount: flatRateAmount, currencyCode: readString(flatRateShippingCurrencyCode) || 'USD' },
    flatRateShippingTaxRate: toSubmittedAmountExact(values.flatRateShippingTaxRate, locale),
    ...(mode === 'link'
      ? { cartTemplateLines: values.checkoutType === 'simple_checkout' ? toCartTemplateLinesPayload(readCartTemplateLineDrafts(cartTemplateLines), locale) : [] }
      : {}),
    fixedPriceAmount: toSubmittedAmountExact(values.fixedPriceAmount, locale),
    fixedPriceOriginalAmount: toSubmittedAmountExact(values.fixedPriceOriginalAmount, locale),
    customAmountMin: toSubmittedAmountExact(values.customAmountMin, locale),
    customAmountMax: toSubmittedAmountExact(values.customAmountMax, locale),
    priceListItems: normalizePriceListItems(values.priceListItems).map((item) => ({
      ...item,
      amount: toSubmittedAmountExact(item.amount, locale) ?? Number.NaN,
    })),
    customFields: collectCustomFieldValues(values),
  }
}

function comparableSubmittedValue(value: unknown): string | undefined {
  return JSON.stringify(value, (_key, entry: unknown) => isRecord(entry)
    ? Object.fromEntries(Object.entries(entry).sort(([left], [right]) => left.localeCompare(right)))
    : entry)
}

function readError(errors: Record<string, string>, path: string): string | undefined {
  if (!path) return undefined
  if (errors[path]) return errors[path]
  const prefix = `${path}.`
  const nestedEntry = Object.entries(errors).find(([key]) => key.startsWith(prefix))
  return nestedEntry?.[1]
}

function readDirectError(errors: Record<string, string>, path: string): string | undefined {
  if (!path) return undefined
  return errors[path]
}

function readAnyError(errors: Record<string, string>, ...paths: string[]): string | undefined {
  for (const path of paths) {
    const error = readError(errors, path)
    if (error) return error
  }
  return undefined
}

function toTemplateOption(template: TemplateSummary): ComboboxOption {
  const title = typeof template.title === 'string' ? template.title.trim() : ''
  const provider = typeof template.gatewayProviderKey === 'string' ? template.gatewayProviderKey.trim() : ''
  const parts = [title, provider].filter((part) => part.length > 0)
  return {
    value: template.id,
    label: template.name,
    description: parts.length > 0 ? parts.join(' • ') : null,
  }
}

function errorInputClassName(error?: string): string | undefined {
  return error ? 'border-destructive aria-invalid:ring-destructive' : undefined
}

function SectionLabel({
  label,
  hint,
  error,
  required,
  children,
}: {
  label: string
  hint?: string
  error?: string
  required?: boolean
  children: React.ReactNode
}) {
  return (
    <div className="space-y-2">
      <div className="space-y-1">
        <Label className="gap-0">
          {label}
          {required ? <span className="text-destructive"> *</span> : null}
        </Label>
        {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
        {error ? <p className="text-xs text-destructive">{error}</p> : null}
      </div>
      {children}
    </div>
  )
}

function ColorField({
  label,
  value,
  onChange,
  error,
}: {
  label: string
  value: string
  onChange: (next: string) => void
  error?: string
}) {
  const pickerValue = /^#([0-9a-fA-F]{6})$/.test(value) ? value : '#000000'
  return (
    <SectionLabel label={label} error={error}>
      <div className="flex items-center gap-3">
        <ColorPicker
          value={pickerValue}
          onChange={(next) => onChange(next.toUpperCase())}
          aria-label={label}
        />
        <Input
          value={value}
          onChange={(event) => onChange(event.target.value.toUpperCase())}
          placeholder="#1E3A8A"
          className={error ? `min-w-0 ${errorInputClassName(error)}` : 'min-w-0'}
          aria-invalid={Boolean(error)}
        />
      </div>
    </SectionLabel>
  )
}

export function PriceListEditor({
  value,
  onChange,
  error,
}: {
  value: PriceListEditorItem[]
  onChange: (next: PriceListEditorItem[]) => void
  error?: string
}) {
  const t = useT()
  const locale = useLocale()
  const items = Array.isArray(value) ? value : []

  const updateItem = React.useCallback(
    (index: number, patch: Partial<PriceListEditorItem>) => {
      onChange(items.map((item, currentIndex) => (currentIndex === index ? { ...item, ...patch } : item)))
    },
    [items, onChange],
  )

  const addItem = React.useCallback(() => {
    onChange([
      ...items,
      {
        id: `item_${items.length + 1}`,
        description: '',
        amount: 0,
        currencyCode: items[0]?.currencyCode ?? 'USD',
      },
    ])
  }, [items, onChange])

  return (
    <div className="space-y-4">
      <Alert status="information">
        <AlertDescription>
          {t('checkout.linkTemplateForm.priceList.notices.singleCurrency')}
        </AlertDescription>
      </Alert>
      {error ? <p className="text-xs text-destructive">{error}</p> : null}

      <div className="overflow-hidden rounded-xl border border-border/70 bg-background">
        {items.length > 0 ? (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px] table-fixed">
              <thead className="border-b bg-muted/30">
                <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <th className="px-3 py-2 w-[22%]">{t('checkout.linkTemplateForm.priceList.columns.itemCode')}</th>
                  <th className="px-3 py-2">{t('checkout.linkTemplateForm.priceList.columns.description')}</th>
                  <th className="px-3 py-2 w-[16%]">{t('checkout.linkTemplateForm.priceList.columns.amount')}</th>
                  <th className="px-3 py-2 w-[24%]">{t('checkout.linkTemplateForm.priceList.columns.currency')}</th>
                  <th className="px-3 py-2 w-[110px] text-right">{t('checkout.linkTemplateForm.priceList.columns.actions')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/70">
                {items.map((item, index) => (
                  <tr key={`${item.id}:${index}`} className="align-top">
                    <td className="px-3 py-2">
                      <Input
                        value={item.id}
                        onChange={(event) => updateItem(index, { id: event.target.value })}
                        placeholder={t('checkout.linkTemplateForm.priceList.placeholders.itemCode')}
                        aria-label={t('checkout.linkTemplateForm.priceList.aria.itemCode', { index: index + 1 })}
                        className="h-8"
                      />
                    </td>
                    <td className="px-3 py-2">
                      <Input
                        value={item.description}
                        onChange={(event) => updateItem(index, { description: event.target.value })}
                        placeholder={t('checkout.linkTemplateForm.priceList.placeholders.description')}
                        aria-label={t('checkout.linkTemplateForm.priceList.aria.description', { index: index + 1 })}
                        className="h-8"
                      />
                    </td>
                    <td className="px-3 py-2">
                      <Input
                        type="text"
                        inputMode="decimal"
                        value={readNumberInputValue(item.amount, locale)}
                        onChange={(event) =>
                          updateItem(index, {
                            // Stays raw while editing — re-parsing and re-serializing on every
                            // keystroke would drop an in-progress decimal separator (e.g. typing
                            // "110,70" collapses to "11070" the instant the comma is typed,
                            // issue #5828). Converted to a number at submit time instead.
                            amount: event.target.value,
                          })
                        }
                        placeholder="0.00"
                        aria-label={t('checkout.linkTemplateForm.priceList.aria.amount', { index: index + 1 })}
                        className="h-8"
                      />
                    </td>
                    <td className="px-3 py-2">
                      <CheckoutCurrencySelect
                        value={item.currencyCode}
                        onChange={(next) => updateItem(index, { currencyCode: next })}
                        placeholder={t('checkout.currencySelect.placeholder')}
                      />
                    </td>
                    <td className="px-3 py-2 text-right">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => onChange(items.filter((_, currentIndex) => currentIndex !== index))}
                      >
                        <Trash2 className="mr-2 h-4 w-4" />
                        {t('checkout.common.actions.remove')}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="px-4 py-8">
            <Alert status="information">
              <AlertDescription>
                {t('checkout.linkTemplateForm.priceList.notices.empty')}
              </AlertDescription>
            </Alert>
          </div>
        )}
      </div>

      <Button type="button" variant="outline" size="sm" onClick={addItem}>
        <Plus className="mr-2 h-4 w-4" />
        {t('checkout.linkTemplateForm.priceList.actions.addItem')}
      </Button>
    </div>
  )
}

export function PricingSection({ values, setValue, errors }: CrudFormGroupComponentProps) {
  const t = useT()
  const locale = useLocale()
  const pricingMode = readString(values.pricingMode) || 'fixed'
  const pricingModeError = readError(errors, 'pricingMode')
  const fixedPriceAmountError = readError(errors, 'fixedPriceAmount')
  const fixedPriceCurrencyError = readError(errors, 'fixedPriceCurrencyCode')
  const fixedPriceOriginalAmountError = readError(errors, 'fixedPriceOriginalAmount')
  const customAmountMinError = readError(errors, 'customAmountMin')
  const customAmountMaxError = readError(errors, 'customAmountMax')
  const customAmountCurrencyError = readError(errors, 'customAmountCurrencyCode')
  const priceListItemsError = readError(errors, 'priceListItems')

  return (
    <div className="space-y-4">
      {pricingModeError ? <p className="text-xs text-destructive">{pricingModeError}</p> : null}
      <div className="flex flex-wrap gap-2">
        {[
          { id: 'fixed', label: t('checkout.linkTemplateForm.pricing.modes.fixed'), icon: CircleDollarSign },
          { id: 'custom_amount', label: t('checkout.linkTemplateForm.pricing.modes.customAmount'), icon: WalletCards },
          { id: 'price_list', label: t('checkout.linkTemplateForm.pricing.modes.priceList'), icon: FileText },
        ].map((mode) => {
          const Icon = mode.icon
          const active = pricingMode === mode.id
          return (
            <Button
              key={mode.id}
              type="button"
              variant={active ? 'default' : 'outline'}
              size="sm"
              onClick={() => setValue('pricingMode', mode.id)}
            >
              <Icon className="mr-2 h-4 w-4" />
              {mode.label}
            </Button>
          )
        })}
      </div>

      {pricingMode === 'fixed' ? (
        <div className="grid gap-4 md:grid-cols-2">
          <SectionLabel label={t('checkout.linkTemplateForm.pricing.fields.amount')} error={fixedPriceAmountError} required>
            <Input
              type="text"
              inputMode="decimal"
              value={readNumberInputValue(values.fixedPriceAmount, locale)}
              onChange={(event) => setValue('fixedPriceAmount', event.target.value)}
              placeholder="150"
              className={errorInputClassName(fixedPriceAmountError)}
              aria-invalid={Boolean(fixedPriceAmountError)}
            />
          </SectionLabel>

          <SectionLabel label={t('checkout.linkTemplateForm.pricing.fields.currency')} error={fixedPriceCurrencyError} required>
            <CheckoutCurrencySelect
              value={readString(values.fixedPriceCurrencyCode) || 'USD'}
              onChange={(next) => setValue('fixedPriceCurrencyCode', next)}
              placeholder={t('checkout.currencySelect.placeholder')}
            />
          </SectionLabel>

          <SectionLabel
            label={t('checkout.linkTemplateForm.pricing.fields.compareAtPrice')}
            hint={t('checkout.linkTemplateForm.pricing.hints.compareAtPrice')}
            error={fixedPriceOriginalAmountError}
          >
            <Input
              type="text"
              inputMode="decimal"
              value={readNumberInputValue(values.fixedPriceOriginalAmount, locale)}
              onChange={(event) => setValue('fixedPriceOriginalAmount', event.target.value)}
              placeholder="200"
              className={errorInputClassName(fixedPriceOriginalAmountError)}
              aria-invalid={Boolean(fixedPriceOriginalAmountError)}
            />
          </SectionLabel>

          <div className="flex items-end">
            <label className="flex items-center gap-2 rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-sm">
              <input
                type="checkbox"
                checked={readBoolean(values.fixedPriceIncludesTax, true)}
                onChange={(event) => setValue('fixedPriceIncludesTax', event.target.checked)}
              />
              {t('checkout.linkTemplateForm.pricing.fields.includesTax')}
            </label>
          </div>
        </div>
      ) : null}

      {pricingMode === 'custom_amount' ? (
        <div className="grid gap-4 md:grid-cols-3">
          <SectionLabel label={t('checkout.linkTemplateForm.pricing.fields.minimumAmount')} error={customAmountMinError} required>
            <Input
              type="text"
              inputMode="decimal"
              value={readNumberInputValue(values.customAmountMin, locale)}
              onChange={(event) => setValue('customAmountMin', event.target.value)}
              placeholder="10"
              className={errorInputClassName(customAmountMinError)}
              aria-invalid={Boolean(customAmountMinError)}
            />
          </SectionLabel>

          <SectionLabel label={t('checkout.linkTemplateForm.pricing.fields.maximumAmount')} error={customAmountMaxError} required>
            <Input
              type="text"
              inputMode="decimal"
              value={readNumberInputValue(values.customAmountMax, locale)}
              onChange={(event) => setValue('customAmountMax', event.target.value)}
              placeholder="500"
              className={errorInputClassName(customAmountMaxError)}
              aria-invalid={Boolean(customAmountMaxError)}
            />
          </SectionLabel>

          <SectionLabel label={t('checkout.linkTemplateForm.pricing.fields.currency')} error={customAmountCurrencyError} required>
            <CheckoutCurrencySelect
              value={readString(values.customAmountCurrencyCode) || 'USD'}
              onChange={(next) => setValue('customAmountCurrencyCode', next)}
              placeholder={t('checkout.currencySelect.placeholder')}
            />
          </SectionLabel>
        </div>
      ) : null}

      {pricingMode === 'price_list' ? (
        <PriceListEditor
          value={normalizePriceListItems(values.priceListItems)}
          onChange={(next) => setValue('priceListItems', next)}
          error={priceListItemsError}
        />
      ) : null}
    </div>
  )
}

function GeneralSection({
  values,
  setValue,
  errors,
  mode,
  templateOptions,
  loadTemplateSuggestions,
  applyTemplate,
  isApplyingTemplate,
}: CrudFormGroupComponentProps & {
  mode: 'link' | 'template'
  templateOptions: ComboboxOption[]
  loadTemplateSuggestions: (query?: string) => Promise<ComboboxOption[]>
  applyTemplate: (templateId: string | null) => Promise<void>
  isApplyingTemplate: boolean
}) {
  const t = useT()
  const fallbackSlug = slugify(
    readString(values.title).trim().length > 0
      ? readString(values.title)
      : readString(values.name),
  ) || 'pay-link'
  const currentSlug = readString(values.slug)
  const resolvedSlug = currentSlug.trim() || fallbackSlug
  const currentTemplateId = readString(values.templateId).trim()
  const nameError = readError(errors, 'name')
  const titleError = readError(errors, 'title')
  const subtitleError = readError(errors, 'subtitle')
  const descriptionError = readError(errors, 'description')
  const slugError = readError(errors, 'slug')
  const templateError = readError(errors, 'templateId')

  return (
    <div className="space-y-4">
      {mode === 'link' ? (
        <SectionLabel
          label={t('checkout.linkTemplateForm.general.fields.template')}
          hint={t('checkout.linkTemplateForm.general.hints.template')}
          error={templateError}
        >
          <div className="space-y-3">
            <ComboboxInput
              value={currentTemplateId}
              suggestions={templateOptions}
              loadSuggestions={loadTemplateSuggestions}
              resolveLabel={(value) => templateOptions.find((option) => option.value === value)?.label ?? value}
              resolveDescription={(value) => templateOptions.find((option) => option.value === value)?.description}
              onChange={(nextValue) => {
                const normalized = nextValue.trim()
                setValue('templateId', normalized || null)
                void applyTemplate(normalized || null)
              }}
              placeholder={t('checkout.linkTemplateForm.general.placeholders.template')}
              disabled={isApplyingTemplate}
              allowCustomValues={false}
            />
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                disabled={isApplyingTemplate || currentTemplateId.length === 0}
                onClick={() => {
                  setValue('templateId', null)
                  void applyTemplate(null)
                }}
              >
                {t('checkout.linkTemplateForm.general.actions.clearTemplate')}
              </Button>
              {isApplyingTemplate ? (
                <p className="text-xs text-muted-foreground">
                  {t('checkout.linkTemplateForm.general.status.applyingTemplate')}
                </p>
              ) : (
                <p className="text-xs text-muted-foreground">
                  {t('checkout.linkTemplateForm.general.notices.templateReplacement')}
                </p>
              )}
            </div>
          </div>
        </SectionLabel>
      ) : null}

      <SectionLabel label={t('checkout.linkTemplateForm.general.fields.name')} error={nameError} required>
        <Input
          value={readString(values.name)}
          onChange={(event) => setValue('name', event.target.value)}
          placeholder={t('checkout.linkTemplateForm.general.placeholders.name')}
          className={errorInputClassName(nameError)}
          aria-invalid={Boolean(nameError)}
        />
      </SectionLabel>

      <SectionLabel label={t('checkout.linkTemplateForm.general.fields.title')} error={titleError}>
        <Input
          value={readString(values.title)}
          onChange={(event) => setValue('title', event.target.value)}
          placeholder={t('checkout.linkTemplateForm.general.placeholders.title')}
          className={errorInputClassName(titleError)}
          aria-invalid={Boolean(titleError)}
        />
      </SectionLabel>

      <SectionLabel label={t('checkout.linkTemplateForm.general.fields.subtitle')} error={subtitleError}>
        <Input
          value={readString(values.subtitle)}
          onChange={(event) => setValue('subtitle', event.target.value)}
          placeholder={t('checkout.linkTemplateForm.general.placeholders.subtitle')}
          className={errorInputClassName(subtitleError)}
          aria-invalid={Boolean(subtitleError)}
        />
      </SectionLabel>

      <SectionLabel label={t('checkout.linkTemplateForm.general.fields.description')} hint={t('checkout.linkTemplateForm.general.hints.description')} error={descriptionError}>
        <SwitchableMarkdownInput
          value={readString(values.description)}
          onChange={(next) => setValue('description', next)}
          isMarkdownEnabled
          height={220}
          placeholder={t('checkout.linkTemplateForm.general.placeholders.description')}
        />
      </SectionLabel>

      {mode === 'link' ? (
        <SectionLabel label={t('checkout.linkTemplateForm.general.fields.slug')} hint={t('checkout.linkTemplateForm.general.hints.slug')} error={slugError}>
          <div className="space-y-2">
            <div className="flex gap-2">
              <Input
                value={currentSlug}
                onChange={(event) => setValue('slug', event.target.value)}
                placeholder={t('checkout.linkTemplateForm.general.placeholders.slug')}
                className={errorInputClassName(slugError)}
                aria-invalid={Boolean(slugError)}
              />
              <Button
                type="button"
                variant="outline"
                onClick={() => setValue('slug', fallbackSlug)}
              >
                <Sparkles className="mr-2 h-4 w-4" />
                {t('checkout.linkTemplateForm.general.actions.generateSlug')}
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">{t('checkout.linkTemplateForm.general.slugPreview', { slug: resolvedSlug })}</p>
          </div>
        </SectionLabel>
      ) : null}
    </div>
  )
}

function AppearanceSection({
  values,
  setValue,
  errors,
  entityId,
  attachmentRecordId,
}: CrudFormGroupComponentProps & { entityId: string; attachmentRecordId: string }) {
  const t = useT()
  const logoError = readAnyError(errors, 'logoAttachmentId', 'logoUrl')
  const primaryColorError = readError(errors, 'primaryColor')
  const secondaryColorError = readError(errors, 'secondaryColor')
  const backgroundColorError = readError(errors, 'backgroundColor')
  const themeModeError = readError(errors, 'themeMode')
  const displayCustomFieldsError = readError(errors, 'displayCustomFieldsOnPage')

  return (
    <div className="space-y-4">
      <LogoUploadField
        entityId={entityId}
        recordId={attachmentRecordId}
        attachmentId={readString(values.logoAttachmentId) || null}
        logoUrl={readString(values.logoUrl) || null}
        error={logoError}
        onChange={(next) => {
          setValue('logoAttachmentId', next.logoAttachmentId)
          setValue('logoUrl', next.logoUrl)
        }}
      />

      <div className="space-y-4">
        <ColorField
          label={t('checkout.linkTemplateForm.appearance.fields.primaryColor')}
          value={readString(values.primaryColor) || DEFAULT_COLORS.primaryColor}
          onChange={(next) => setValue('primaryColor', next)}
          error={primaryColorError}
        />
        <ColorField
          label={t('checkout.linkTemplateForm.appearance.fields.secondaryColor')}
          value={readString(values.secondaryColor) || DEFAULT_COLORS.secondaryColor}
          onChange={(next) => setValue('secondaryColor', next)}
          error={secondaryColorError}
        />
        <ColorField
          label={t('checkout.linkTemplateForm.appearance.fields.backgroundColor')}
          value={readString(values.backgroundColor) || DEFAULT_COLORS.backgroundColor}
          onChange={(next) => setValue('backgroundColor', next)}
          error={backgroundColorError}
        />
      </div>

      <SectionLabel label={t('checkout.linkTemplateForm.appearance.fields.themeMode')} error={themeModeError}>
        <select
          className={themeModeError
            ? `w-full rounded-md border bg-background px-3 py-2 text-sm ${errorInputClassName(themeModeError)}`
            : 'w-full rounded-md border bg-background px-3 py-2 text-sm'}
          value={readString(values.themeMode) || 'auto'}
          onChange={(event) => setValue('themeMode', event.target.value)}
          aria-invalid={Boolean(themeModeError)}
        >
          <option value="auto">{t('checkout.linkTemplateForm.appearance.themeModes.auto')}</option>
          <option value="light">{t('checkout.linkTemplateForm.appearance.themeModes.light')}</option>
          <option value="dark">{t('checkout.linkTemplateForm.appearance.themeModes.dark')}</option>
        </select>
      </SectionLabel>

      <label className="flex items-center gap-2 rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-sm">
        <input
          type="checkbox"
          checked={readBoolean(values.displayCustomFieldsOnPage)}
          onChange={(event) => setValue('displayCustomFieldsOnPage', event.target.checked)}
        />
        {t('checkout.linkTemplateForm.appearance.fields.displayCustomFields')}
      </label>
      {displayCustomFieldsError ? <p className="text-xs text-destructive">{displayCustomFieldsError}</p> : null}
    </div>
  )
}

function PaymentSection({ values, setValue, errors, providers }: CrudFormGroupComponentProps & { providers: ProviderDescriptor[] }) {
  const t = useT()
  const selectedProviderKey = readString(values.gatewayProviderKey)
  const selectedProvider = providers.find((provider) => provider.providerKey === selectedProviderKey)
  const gatewayProviderError = readError(errors, 'gatewayProviderKey')
    ?? (() => {
      const messageKey = getGatewayProviderConfigurationMessageKey(selectedProvider)
      return messageKey ? t(messageKey) : undefined
    })()
  const gatewaySettingsError = readError(errors, 'gatewaySettings')
  const customerFields = readCustomerFields(values.customerFieldsSchema, t)
  const uncollectedPayerFields = findUncollectedPayerFields({
    requiredPayerFields: selectedProvider?.requiresPayerFields,
    collectCustomerDetails: readBoolean(values.collectCustomerDetails, true),
    customerFieldsSchema: customerFields,
  })
  const customerFieldLabels = new Map(
    [...getLocalizedDefaultCheckoutCustomerFields(t), ...customerFields].map((field) => [field.key, field.label]),
  )
  const payerFieldWarning = selectedProvider && uncollectedPayerFields.length > 0
    ? t('checkout.linkTemplateForm.payment.payerFields.description', {
      provider: selectedProvider.label,
      fields: uncollectedPayerFields
        .flatMap((payerField) => PAYER_FIELD_CUSTOMER_FIELD_KEYS[payerField])
        .map((key) => customerFieldLabels.get(key) ?? key)
        .join(', '),
    })
    : null

  return (
    <div className="space-y-4">
      <SectionLabel label={t('checkout.linkTemplateForm.payment.fields.gatewayProvider')} error={gatewayProviderError} required>
        <select
          className={gatewayProviderError
            ? `w-full rounded-md border bg-background px-3 py-2 text-sm ${errorInputClassName(gatewayProviderError)}`
            : 'w-full rounded-md border bg-background px-3 py-2 text-sm'}
          value={readString(values.gatewayProviderKey)}
          onChange={(event) => setValue('gatewayProviderKey', event.target.value)}
          aria-invalid={Boolean(gatewayProviderError)}
        >
          <option value="">{t('checkout.linkTemplateForm.payment.placeholders.provider')}</option>
          {providers.map((provider) => (
            <option
              key={provider.providerKey}
              value={provider.providerKey}
              disabled={provider.isConfigured === false}
            >
              {provider.isConfigured === false
                ? `${provider.label} ${t('checkout.linkTemplateForm.payment.providerUnavailableSuffix')}`
                : provider.label}
            </option>
          ))}
        </select>
      </SectionLabel>

      {payerFieldWarning ? (
        <Alert status="warning">
          <AlertTitle>{t('checkout.linkTemplateForm.payment.payerFields.title')}</AlertTitle>
          <AlertDescription>{payerFieldWarning}</AlertDescription>
        </Alert>
      ) : null}

      <GatewaySettingsFields
        providerKey={readString(values.gatewayProviderKey) || null}
        value={isRecord(values.gatewaySettings) ? values.gatewaySettings : {}}
        onChange={(next) => setValue('gatewaySettings', next)}
      />
      {gatewaySettingsError ? <p className="text-xs text-destructive">{gatewaySettingsError}</p> : null}
    </div>
  )
}

function CustomerDetailsSection({ values, setValue, errors }: CrudFormGroupComponentProps) {
  const t = useT()
  const collectCustomerDetails = readBoolean(values.collectCustomerDetails, true)
  const collectCustomerDetailsError = readError(errors, 'collectCustomerDetails')
  const customerFieldsError = readCustomerFieldsSectionError(errors)

  return (
    <div className="space-y-4">
      <label className="flex items-start gap-3 rounded-xl border border-border/70 bg-muted/30 px-4 py-3 text-sm">
        <input
          type="checkbox"
          checked={collectCustomerDetails}
          onChange={(event) => setValue('collectCustomerDetails', event.target.checked)}
        />
        <span className="space-y-1">
          <span className="flex items-center gap-2 font-medium">
            <IdCard className="h-4 w-4" />
            {t('checkout.linkTemplateForm.customerDetails.title')}
          </span>
          <span className="block text-muted-foreground">
            {t('checkout.linkTemplateForm.customerDetails.description')}
          </span>
        </span>
      </label>
      {collectCustomerDetailsError ? <p className="text-xs text-destructive">{collectCustomerDetailsError}</p> : null}

      {collectCustomerDetails ? (
        <>
          <Alert status="information">
            <AlertDescription>
              {t('checkout.linkTemplateForm.customerDetails.notices.simpleLink')}
            </AlertDescription>
          </Alert>
          {customerFieldsError ? <p className="text-xs text-destructive">{customerFieldsError}</p> : null}
          <CustomerFieldsEditor
            value={readCustomerFields(values.customerFieldsSchema, t)}
            onChange={(next) => setValue('customerFieldsSchema', next)}
            errors={errors}
          />
        </>
      ) : (
        <Alert status="information">
          <AlertDescription>
            {t('checkout.linkTemplateForm.customerDetails.notices.disabled')}
          </AlertDescription>
        </Alert>
      )}
    </div>
  )
}

function LegalSection({ values, setValue, errors }: CrudFormGroupComponentProps) {
  const t = useT()
  const [tab, setTab] = React.useState<'terms' | 'privacyPolicy'>('terms')
  const legalDocuments = normalizeLegalDocuments(values.legalDocuments)
  const termsTitleError = readAnyError(errors, 'legalDocuments.terms.title', 'legalDocuments.terms')
  const termsMarkdownError = readAnyError(errors, 'legalDocuments.terms.markdown', 'legalDocuments.terms')
  const privacyTitleError = readAnyError(errors, 'legalDocuments.privacyPolicy.title', 'legalDocuments.privacyPolicy')
  const privacyMarkdownError = readAnyError(errors, 'legalDocuments.privacyPolicy.markdown', 'legalDocuments.privacyPolicy')

  const patchDocument = React.useCallback(
    (key: 'terms' | 'privacyPolicy', patch: Partial<LegalDocumentValue>) => {
      setValue('legalDocuments', {
        ...legalDocuments,
        [key]: {
          ...legalDocuments[key],
          ...patch,
        },
      })
    },
    [legalDocuments, setValue],
  )

  return (
    <div className="space-y-4">
      <Alert status="information">
        <AlertDescription>
          {t('checkout.linkTemplateForm.legal.notice')}
        </AlertDescription>
      </Alert>

      <Tabs value={tab} onValueChange={(next) => setTab(next as 'terms' | 'privacyPolicy')}>
        <TabsList className={SETTINGS_TABS_LIST_CLASS}>
          <TabsTrigger value="terms" className={SETTINGS_TABS_TRIGGER_CLASS}>
            <Shield className="mr-2 h-4 w-4" />
            {t('checkout.linkTemplateForm.legal.tabs.terms')}
          </TabsTrigger>
          <TabsTrigger value="privacyPolicy" className={SETTINGS_TABS_TRIGGER_CLASS}>
            <FileCheck2 className="mr-2 h-4 w-4" />
            {t('checkout.linkTemplateForm.legal.tabs.privacy')}
          </TabsTrigger>
        </TabsList>

        <TabsContent value="terms" className="space-y-4">
          <SectionLabel label={t('checkout.linkTemplateForm.legal.fields.termsTitle')} error={termsTitleError}>
            <Input
              value={legalDocuments.terms.title}
              onChange={(event) => patchDocument('terms', { title: event.target.value })}
              placeholder={t('checkout.linkTemplateForm.legal.placeholders.termsTitle')}
              className={errorInputClassName(termsTitleError)}
              aria-invalid={Boolean(termsTitleError)}
            />
          </SectionLabel>
          <SectionLabel label={t('checkout.linkTemplateForm.legal.fields.termsBody')} error={termsMarkdownError}>
            <SwitchableMarkdownInput
              value={legalDocuments.terms.markdown}
              onChange={(next) => patchDocument('terms', { markdown: next })}
              isMarkdownEnabled
              height={220}
              placeholder={t('checkout.linkTemplateForm.legal.placeholders.termsBody')}
            />
          </SectionLabel>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={legalDocuments.terms.required}
              onChange={(event) => patchDocument('terms', { required: event.target.checked })}
            />
            {t('checkout.linkTemplateForm.legal.fields.acceptanceRequired')}
          </label>
        </TabsContent>

        <TabsContent value="privacyPolicy" className="space-y-4">
          <SectionLabel label={t('checkout.linkTemplateForm.legal.fields.privacyTitle')} error={privacyTitleError}>
            <Input
              value={legalDocuments.privacyPolicy.title}
              onChange={(event) => patchDocument('privacyPolicy', { title: event.target.value })}
              placeholder={t('checkout.linkTemplateForm.legal.placeholders.privacyTitle')}
              className={errorInputClassName(privacyTitleError)}
              aria-invalid={Boolean(privacyTitleError)}
            />
          </SectionLabel>
          <SectionLabel label={t('checkout.linkTemplateForm.legal.fields.privacyBody')} error={privacyMarkdownError}>
            <SwitchableMarkdownInput
              value={legalDocuments.privacyPolicy.markdown}
              onChange={(next) => patchDocument('privacyPolicy', { markdown: next })}
              isMarkdownEnabled
              height={220}
              placeholder={t('checkout.linkTemplateForm.legal.placeholders.privacyBody')}
            />
          </SectionLabel>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={legalDocuments.privacyPolicy.required}
              onChange={(event) => patchDocument('privacyPolicy', { required: event.target.checked })}
            />
            {t('checkout.linkTemplateForm.legal.fields.acceptanceRequired')}
          </label>
        </TabsContent>
      </Tabs>
    </div>
  )
}

function MessagesSection({ values, setValue, errors }: CrudFormGroupComponentProps) {
  const t = useT()
  const [tab, setTab] = React.useState<'success' | 'cancel' | 'error'>('success')

  const config = {
    success: {
      titleKey: 'successTitle',
      bodyKey: 'successMessage',
      titlePlaceholder: t('checkout.linkTemplateForm.messages.placeholders.successTitle'),
      bodyPlaceholder: t('checkout.linkTemplateForm.messages.placeholders.successBody'),
      label: t('checkout.linkTemplateForm.messages.tabs.success'),
    },
    cancel: {
      titleKey: 'cancelTitle',
      bodyKey: 'cancelMessage',
      titlePlaceholder: t('checkout.linkTemplateForm.messages.placeholders.cancelTitle'),
      bodyPlaceholder: t('checkout.linkTemplateForm.messages.placeholders.cancelBody'),
      label: t('checkout.linkTemplateForm.messages.tabs.cancel'),
    },
    error: {
      titleKey: 'errorTitle',
      bodyKey: 'errorMessage',
      titlePlaceholder: t('checkout.linkTemplateForm.messages.placeholders.errorTitle'),
      bodyPlaceholder: t('checkout.linkTemplateForm.messages.placeholders.errorBody'),
      label: t('checkout.linkTemplateForm.messages.tabs.error'),
    },
  } as const

  return (
    <div className="space-y-4">
      <Alert status="information">
        <AlertDescription>
          {t('checkout.linkTemplateForm.messages.notice')}
        </AlertDescription>
      </Alert>

      <Tabs value={tab} onValueChange={(next) => setTab(next as 'success' | 'cancel' | 'error')}>
        <TabsList className={SETTINGS_TABS_LIST_CLASS}>
          {(['success', 'cancel', 'error'] as const).map((item) => (
            <TabsTrigger key={item} value={item} className={SETTINGS_TABS_TRIGGER_CLASS}>
              <MessageSquare className="mr-2 h-4 w-4" />
              {config[item].label}
            </TabsTrigger>
          ))}
        </TabsList>

        {(['success', 'cancel', 'error'] as const).map((item) => (
          <TabsContent key={item} value={item} className="space-y-4">
            <SectionLabel label={t('checkout.linkTemplateForm.messages.labels.title', { state: config[item].label })} error={readError(errors, config[item].titleKey)}>
              <Input
                value={readString(values[config[item].titleKey])}
                onChange={(event) => setValue(config[item].titleKey, event.target.value)}
                placeholder={config[item].titlePlaceholder}
                className={errorInputClassName(readError(errors, config[item].titleKey))}
                aria-invalid={Boolean(readError(errors, config[item].titleKey))}
              />
            </SectionLabel>
            <SectionLabel label={t('checkout.linkTemplateForm.messages.labels.body', { state: config[item].label })} error={readError(errors, config[item].bodyKey)}>
              <SwitchableMarkdownInput
                value={readString(values[config[item].bodyKey])}
                onChange={(next) => setValue(config[item].bodyKey, next)}
                isMarkdownEnabled
                height={220}
                placeholder={config[item].bodyPlaceholder}
              />
            </SectionLabel>
          </TabsContent>
        ))}
      </Tabs>
    </div>
  )
}

function VariableHint() {
  const t = useT()
  const variables = ['{{firstName}}', '{{amount}}', '{{currencyCode}}', '{{linkTitle}}', '{{transactionId}}', '{{errorMessage}}']
  return (
    <div className="space-y-2">
      <p className="text-xs text-muted-foreground">{t('checkout.linkTemplateForm.emails.variableHint')}</p>
      <div className="flex flex-wrap gap-2">
      {variables.map((variable) => (
        <span
          key={variable}
          className="rounded-full border border-border/70 bg-background px-2 py-1 text-xs text-muted-foreground"
        >
          {variable}
        </span>
      ))}
      </div>
    </div>
  )
}

function EmailsSection({ values, setValue, errors }: CrudFormGroupComponentProps) {
  const t = useT()
  const [tab, setTab] = React.useState<'start' | 'success' | 'error'>('start')

  const config = {
    start: {
      enabledKey: 'sendStartEmail',
      subjectKey: 'startEmailSubject',
      bodyKey: 'startEmailBody',
      title: t('checkout.linkTemplateForm.emails.tabs.start'),
      Icon: Send,
      subjectPlaceholder: t('checkout.linkTemplateForm.emails.placeholders.startSubject'),
      bodyPlaceholder: t('checkout.linkTemplateForm.emails.placeholders.startBody'),
    },
    success: {
      enabledKey: 'sendSuccessEmail',
      subjectKey: 'successEmailSubject',
      bodyKey: 'successEmailBody',
      title: t('checkout.linkTemplateForm.emails.tabs.success'),
      Icon: BadgeCheck,
      subjectPlaceholder: t('checkout.linkTemplateForm.emails.placeholders.successSubject'),
      bodyPlaceholder: t('checkout.linkTemplateForm.emails.placeholders.successBody'),
    },
    error: {
      enabledKey: 'sendErrorEmail',
      subjectKey: 'errorEmailSubject',
      bodyKey: 'errorEmailBody',
      title: t('checkout.linkTemplateForm.emails.tabs.error'),
      Icon: AlertTriangle,
      subjectPlaceholder: t('checkout.linkTemplateForm.emails.placeholders.errorSubject'),
      bodyPlaceholder: t('checkout.linkTemplateForm.emails.placeholders.errorBody'),
    },
  } as const

  return (
    <div className="space-y-4">
      <Alert status="information">
        <AlertDescription>
          {t('checkout.linkTemplateForm.emails.notice')}
        </AlertDescription>
      </Alert>
      <VariableHint />

      <Tabs value={tab} onValueChange={(next) => setTab(next as 'start' | 'success' | 'error')}>
        <TabsList className={SETTINGS_TABS_LIST_CLASS}>
          {(['start', 'success', 'error'] as const).map((item) => {
            const Icon = config[item].Icon
            return (
              <TabsTrigger key={item} value={item} className={SETTINGS_TABS_TRIGGER_CLASS}>
                <Icon className="mr-2 h-4 w-4" />
                {config[item].title}
              </TabsTrigger>
            )
          })}
        </TabsList>

        {(['start', 'success', 'error'] as const).map((item) => (
          <TabsContent key={item} value={item} className="space-y-4">
            <label className="flex items-center gap-2 rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-sm">
              <input
                type="checkbox"
                checked={readBoolean(values[config[item].enabledKey], true)}
                onChange={(event) => setValue(config[item].enabledKey, event.target.checked)}
              />
              {t('checkout.linkTemplateForm.emails.sendToCustomer')}
            </label>

            <SectionLabel label={t('checkout.linkTemplateForm.emails.labels.subject', { state: config[item].title })} error={readError(errors, config[item].subjectKey)}>
              <Input
                value={readString(values[config[item].subjectKey])}
                onChange={(event) => setValue(config[item].subjectKey, event.target.value)}
                placeholder={config[item].subjectPlaceholder}
                className={errorInputClassName(readError(errors, config[item].subjectKey))}
                aria-invalid={Boolean(readError(errors, config[item].subjectKey))}
              />
            </SectionLabel>

            <SectionLabel label={t('checkout.linkTemplateForm.emails.labels.body', { state: config[item].title })} error={readError(errors, config[item].bodyKey)}>
              <SwitchableMarkdownInput
                value={readString(values[config[item].bodyKey])}
                onChange={(next) => setValue(config[item].bodyKey, next)}
                isMarkdownEnabled
                height={220}
                placeholder={config[item].bodyPlaceholder}
              />
            </SectionLabel>
          </TabsContent>
        ))}
      </Tabs>
    </div>
  )
}

function SettingsSection({ values, setValue, errors }: CrudFormGroupComponentProps) {
  const t = useT()
  const status = readString(values.status) || 'draft'
  const statusError = readError(errors, 'status')
  const maxCompletionsError = readError(errors, 'maxCompletions')
  const passwordError = readError(errors, 'password')

  return (
    <div className="space-y-4">
      <SectionLabel label={t('checkout.linkTemplateForm.settings.fields.status')} error={statusError}>
        <div className="flex flex-wrap gap-2">
          {[
            { id: 'draft', label: t('checkout.common.status.draft') },
            { id: 'active', label: t('checkout.common.status.active') },
            { id: 'inactive', label: t('checkout.common.status.inactive') },
          ].map((option) => (
            <Button
              key={option.id}
              type="button"
              variant={status === option.id ? 'default' : 'outline'}
              size="sm"
              onClick={() => setValue('status', option.id)}
            >
              {option.label}
            </Button>
          ))}
        </div>
      </SectionLabel>

      <SectionLabel label={t('checkout.linkTemplateForm.settings.fields.maxCompletions')} hint={t('checkout.linkTemplateForm.settings.hints.maxCompletions')} error={maxCompletionsError}>
        <Input
          type="number"
          min="1"
          step="1"
          value={readNumberInputValue(values.maxCompletions)}
          onChange={(event) => setValue('maxCompletions', event.target.value ? Number(event.target.value) : null)}
          placeholder={t('checkout.linkTemplateForm.settings.placeholders.unlimited')}
          className={errorInputClassName(maxCompletionsError)}
          aria-invalid={Boolean(maxCompletionsError)}
        />
      </SectionLabel>

      <SectionLabel label={t('checkout.linkTemplateForm.settings.fields.password')} hint={t('checkout.linkTemplateForm.settings.hints.password')} error={passwordError}>
        <PasswordInput
          value={readString(values.password)}
          onChange={(event) => setValue('password', event.target.value)}
          placeholder={t('checkout.linkTemplateForm.settings.placeholders.password')}
          className={errorInputClassName(passwordError)}
          aria-invalid={Boolean(passwordError)}
        />
      </SectionLabel>
    </div>
  )
}

export type RoundedAmountNotice = {
  from: string
  to: string
  currencyCode: string | null
}

/** Formats rounded configured amounts with the active locale decimal separator. */
export function formatRoundedAmountsNotice(
  roundedAmounts: readonly RoundedAmountNotice[] | null | undefined,
  locale: string,
): string | null {
  if (!Array.isArray(roundedAmounts) || roundedAmounts.length === 0) return null
  return roundedAmounts
    .map((entry) => {
      const fromText = formatLocaleDecimalInput(entry.from, locale)
      const toText = formatLocaleDecimalInput(entry.to, locale)
      const suffix = entry.currencyCode ? ` ${entry.currencyCode}` : ''
      return `${fromText} → ${toText}${suffix}`
    })
    .join(', ')
}

export function LinkTemplateForm({ mode, recordId }: Props) {
  const t = useT()
  const locale = useLocale()
  const searchParams = useSearchParams()
  const entityId = mode === 'link' ? CHECKOUT_ENTITY_IDS.link : CHECKOUT_ENTITY_IDS.template
  const resolveCustomFieldText = React.useMemo(() => createCheckoutCustomFieldTextResolver(t), [t])
  const templateId = React.useMemo(() => {
    const raw = searchParams.get('templateId')
    return raw && raw.trim().length > 0 ? raw : null
  }, [searchParams])
  const attachmentDraftRecordId = React.useMemo(
    () => recordId ?? (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `draft-${Date.now()}`),
    [recordId],
  )
  const initialLogoAttachmentIdRef = React.useRef<string | null>(null)
  const [providers, setProviders] = React.useState<ProviderDescriptor[]>([])
  const [templateOptions, setTemplateOptions] = React.useState<ComboboxOption[]>([])
  const [isApplyingTemplate, setIsApplyingTemplate] = React.useState(false)
  const [formInstanceKey, setFormInstanceKey] = React.useState(0)
  const [initialValues, setInitialValues] = React.useState<FormValues | null>(
    recordId ? null : normalizeFormValues(createDefaultValues(t), t, locale),
  )
  const [notFound, setNotFound] = React.useState(false)
  const [checkoutType, setCheckoutType] = React.useState('pay_link')
  const isSimpleCheckout = checkoutType === 'simple_checkout'

  const replaceInitialValues = React.useCallback((nextValues: FormValues) => {
    setInitialValues(nextValues)
    setCheckoutType(readString(nextValues.checkoutType) || 'pay_link')
    setFormInstanceKey((current) => current + 1)
  }, [])

  React.useEffect(() => {
    initialLogoAttachmentIdRef.current = initialValues && typeof initialValues.logoAttachmentId === 'string'
      ? initialValues.logoAttachmentId
      : null
  }, [initialValues])

  React.useEffect(() => {
    let active = true
    void readApiResultOrThrow<{ items: ProviderDescriptor[] }>('/api/payment_gateways/providers')
      .then((result) => {
        if (!active) return
        setProviders(Array.isArray(result.items) ? result.items : [])
      })
      .catch(() => {
        if (active) setProviders([])
      })
    return () => {
      active = false
    }
  }, [])

  const rememberTemplateOptions = React.useCallback((items: TemplateSummary[] | ComboboxOption[]) => {
    setTemplateOptions((current) => {
      const next = new Map(current.map((option) => [option.value, option]))
      items.forEach((item) => {
        if ('value' in item) {
          next.set(item.value, item)
          return
        }
        const option = toTemplateOption(item)
        next.set(option.value, option)
      })
      return Array.from(next.values())
    })
  }, [])

  const loadTemplateSuggestions = React.useCallback(async (query?: string): Promise<ComboboxOption[]> => {
    const params = new URLSearchParams({
      page: '1',
      pageSize: '25',
    })
    if (query && query.trim().length > 0) {
      params.set('search', query.trim())
    }
    const result = await readApiResultOrThrow<{ items: TemplateSummary[] }>(`/api/checkout/templates?${params.toString()}`)
    const options = Array.isArray(result.items) ? result.items.map(toTemplateOption) : []
    rememberTemplateOptions(options)
    return options
  }, [rememberTemplateOptions])

  const applyTemplate = React.useCallback(async (nextTemplateId: string | null) => {
    if (recordId || mode !== 'link') return
    if (!nextTemplateId) {
      replaceInitialValues(normalizeFormValues(createDefaultValues(t), t, locale))
      return
    }
    setIsApplyingTemplate(true)
    try {
      const result = await readApiResultOrThrow<FormValues>(`/api/checkout/templates/${encodeURIComponent(nextTemplateId)}`)
      rememberTemplateOptions([{
        id: nextTemplateId,
        name: readString(result.name),
        title: readString(result.title) || null,
        gatewayProviderKey: readString(result.gatewayProviderKey) || null,
        pricingMode: readString(result.pricingMode) || null,
      }])
      replaceInitialValues(
        normalizeFormValues({
          ...result,
          slug: '',
          templateId: nextTemplateId,
        }, t, locale),
      )
    } finally {
      setIsApplyingTemplate(false)
    }
  }, [locale, mode, recordId, rememberTemplateOptions, replaceInitialValues, t])

  React.useEffect(() => {
    if (mode !== 'link' || recordId) return
    void loadTemplateSuggestions()
      .catch(() => null)
  }, [loadTemplateSuggestions, mode, recordId])

  React.useEffect(() => {
    if (!recordId) return
    let active = true
    setNotFound(false)
    void readApiResultOrThrow<FormValues>(`/api/checkout/${mode === 'link' ? 'links' : 'templates'}/${encodeURIComponent(recordId)}`)
      .then((result) => {
        if (!active) return
        replaceInitialValues(normalizeFormValues(result, t, locale))
      })
      .catch((error) => {
        if (!active) return
        if (isRecordNotFoundError(error)) {
          setNotFound(true)
          return
        }
        replaceInitialValues(normalizeFormValues({}, t, locale))
      })
    return () => {
      active = false
    }
  }, [locale, mode, recordId, replaceInitialValues, t])

  React.useEffect(() => {
    if (recordId || mode !== 'link' || !templateId) return
    void applyTemplate(templateId).catch(() => null)
  }, [applyTemplate, mode, recordId, templateId])

  React.useEffect(() => {
    if (recordId || templateId) return
    const controller = new AbortController()
    let active = true
    void apiCall<{ items?: CheckoutLegalDocumentDefaultItem[] }>(
      `/api/checkout/legal-document-defaults?kinds=terms,privacy&locale=${encodeURIComponent(locale)}`,
      { signal: controller.signal },
    )
      .then((res) => {
        if (!active || !res.ok || !Array.isArray(res.result?.items) || res.result.items.length === 0) return
        setInitialValues((current) => {
          if (!current || current.templateId) return current
          const merged = mergeCheckoutLegalDocumentDefaults(
            normalizeLegalDocuments(current.legalDocuments),
            res.result!.items!,
          )
          if (!merged.changed) return current
          setFormInstanceKey((key) => key + 1)
          return { ...current, legalDocuments: merged.next }
        })
      })
      .catch(() => null)
    return () => {
      active = false
      controller.abort()
    }
  }, [locale, recordId, templateId])

  React.useEffect(() => {
    const currentTemplateId = readString(initialValues?.templateId).trim()
    if (mode !== 'link' || !currentTemplateId) return
    if (templateOptions.some((option) => option.value === currentTemplateId)) return

    let active = true
    void readApiResultOrThrow<FormValues>(`/api/checkout/templates/${encodeURIComponent(currentTemplateId)}`)
      .then((result) => {
        if (!active) return
        rememberTemplateOptions([{
          id: currentTemplateId,
          name: readString(result.name),
          title: readString(result.title) || null,
          gatewayProviderKey: readString(result.gatewayProviderKey) || null,
          pricingMode: readString(result.pricingMode) || null,
        }])
      })
      .catch(() => null)

    return () => {
      active = false
    }
  }, [initialValues?.templateId, mode, rememberTemplateOptions, templateOptions])

  const fields = React.useMemo<CrudField[]>(() => [], [])

  const groups = React.useMemo<CrudFormGroup[]>(() => [
    {
      id: 'general',
      title: t('checkout.linkTemplateForm.groups.general'),
      column: 1,
      component: (ctx) => (
        <GeneralSection
          {...ctx}
          mode={mode}
          templateOptions={templateOptions}
          loadTemplateSuggestions={loadTemplateSuggestions}
          applyTemplate={applyTemplate}
          isApplyingTemplate={isApplyingTemplate}
        />
      ),
    },
    {
      id: 'checkoutType',
      title: t('checkout.linkTemplateForm.groups.checkoutType'),
      column: 1,
      component: (ctx) => <CheckoutTypeSection {...ctx} onCheckoutTypeChange={setCheckoutType} />,
    },
    ...(mode === 'link' ? [{
      id: 'cartLines',
      title: t('checkout.linkTemplateForm.groups.cartLines'),
      column: 1 as const,
      component: (ctx: CrudFormGroupComponentProps) => (
        <CartTemplateLinesField
          value={readCartTemplateLineDrafts(ctx.values.cartTemplateLines)}
          onChange={(next) => ctx.setValue('cartTemplateLines', next)}
          errors={ctx.errors}
          fallbackCurrencyCode={readString(ctx.values.flatRateShippingCurrencyCode) || readString(ctx.values.fixedPriceCurrencyCode) || 'USD'}
        />
      ),
    }] : []),
    {
      id: 'payment',
      title: t('checkout.linkTemplateForm.groups.payment'),
      column: 2,
      component: (ctx) => <PaymentSection {...ctx} providers={providers} />,
    },
    {
      id: 'pricing',
      title: t('checkout.linkTemplateForm.groups.pricing'),
      column: 1,
      component: (ctx) => <PricingSection {...ctx} />,
    },
    {
      id: 'appearance',
      title: t('checkout.linkTemplateForm.groups.appearance'),
      column: 2,
      component: (ctx) => (
        <AppearanceSection
          {...ctx}
          entityId={entityId}
          attachmentRecordId={attachmentDraftRecordId}
        />
      ),
    },
    {
      id: 'customerFields',
      title: t('checkout.linkTemplateForm.groups.customerFields'),
      column: 1,
      component: (ctx) => <CustomerDetailsSection {...ctx} />,
    },
    {
      id: 'settings',
      title: t('checkout.linkTemplateForm.groups.settings'),
      column: 2,
      component: (ctx) => <SettingsSection {...ctx} />,
    },
    {
      id: 'legal',
      title: t('checkout.linkTemplateForm.groups.legal'),
      column: 1,
      component: (ctx) => <LegalSection {...ctx} />,
    },
    {
      id: 'messages',
      title: t('checkout.linkTemplateForm.groups.messages'),
      column: 1,
      component: (ctx) => <MessagesSection {...ctx} />,
    },
    {
      id: 'emails',
      title: t('checkout.linkTemplateForm.groups.emails'),
      column: 1,
      component: (ctx) => <EmailsSection {...ctx} />,
    },
    { id: 'customFields', title: t('checkout.linkTemplateForm.groups.customFields'), column: 2, kind: 'customFields' },
  ], [applyTemplate, attachmentDraftRecordId, entityId, isApplyingTemplate, loadTemplateSuggestions, mode, providers, t, templateOptions])

  const isLocked = mode === 'link' && Boolean(recordId) && readBoolean(initialValues?.isLocked)
  const hiddenGroupIds = React.useMemo(
    () => (isSimpleCheckout ? ['pricing'] : mode === 'link' ? ['cartLines'] : []),
    [isSimpleCheckout, mode],
  )
  const canPreview = mode === 'template' || !isSimpleCheckout
  const formId = React.useMemo(
    () => `checkout-${mode}-editor-${recordId ?? 'new'}`,
    [mode, recordId],
  )
  const lockedNotice = isLocked ? (
    <Alert status="warning">
      <AlertTitle>{t('checkout.linkTemplateForm.locked.title')}</AlertTitle>
      <AlertDescription>{t('checkout.linkTemplateForm.locked.description')}</AlertDescription>
    </Alert>
  ) : undefined
  const lockedOverlay = isLocked ? (
    <div className="mx-auto mt-6 max-w-md rounded-xl border border-status-warning-border bg-background/95 px-5 py-4 text-center shadow-sm">
      <div className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-full bg-status-warning-bg text-status-warning-icon">
        <Shield className="h-5 w-5" />
      </div>
      <p className="text-sm font-semibold text-foreground">
        {t('checkout.linkTemplateForm.locked.overlayTitle')}
      </p>
      <p className="mt-1 text-sm text-muted-foreground">
        {t('checkout.linkTemplateForm.locked.overlayDescription')}
      </p>
    </div>
  ) : undefined

  const listHref = mode === 'link' ? '/backend/checkout/pay-links' : '/backend/checkout/templates'

  if (notFound) {
    return (
      <Page>
        <PageBody>
          <RecordNotFoundState
            label={t(mode === 'link'
              ? 'checkout.linkTemplateForm.notFound.link.title'
              : 'checkout.linkTemplateForm.notFound.template.title')}
            description={t(mode === 'link'
              ? 'checkout.linkTemplateForm.notFound.link.description'
              : 'checkout.linkTemplateForm.notFound.template.description')}
            backHref={listHref}
          />
        </PageBody>
      </Page>
    )
  }

  return (
    <Page>
      <PageBody>
        {initialValues ? (
          <CrudForm<FormValues>
            key={formInstanceKey}
            formId={formId}
            title={recordId
              ? t(mode === 'link' ? 'checkout.linkTemplateForm.titles.editLink' : 'checkout.linkTemplateForm.titles.editTemplate')
              : t(mode === 'link' ? 'checkout.linkTemplateForm.titles.createLink' : 'checkout.linkTemplateForm.titles.createTemplate')}
            titleHeadingLevel={1}
            backHref={mode === 'link' ? '/backend/checkout/pay-links' : '/backend/checkout/templates'}
            cancelHref={mode === 'link' ? '/backend/checkout/pay-links' : '/backend/checkout/templates'}
            fields={fields}
            groups={groups}
            hiddenGroupIds={hiddenGroupIds}
            extraActions={recordId ? (
              <>
                {!canPreview ? null : isLocked ? (
                  <Button asChild type="button" variant="outline">
                    <a
                      href={mode === 'link'
                        ? `/pay/${encodeURIComponent(readString(initialValues.slug))}?preview=true`
                        : `/backend/checkout/templates/${encodeURIComponent(recordId)}/preview`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <Eye className="mr-2 h-4 w-4" />
                      {t('checkout.common.actions.preview')}
                    </a>
                  </Button>
                ) : (
                  <Button
                    type="submit"
                    form={formId}
                    variant="outline"
                    name="submitIntent"
                    value="preview"
                  >
                    <Eye className="mr-2 h-4 w-4" />
                    {t('checkout.common.actions.preview')}
                  </Button>
                )}
                {mode === 'link' && recordId && !isLocked ? (
                  <Button
                    type="submit"
                    form={formId}
                    name="submitIntent"
                    value="publish"
                  >
                    <BadgeCheck className="mr-2 h-4 w-4" />
                    {t('checkout.common.actions.saveAndPublish')}
                  </Button>
                ) : null}
              </>
            ) : null}
            entityId={entityId}
            resolveCustomFieldText={resolveCustomFieldText}
            customFieldsetBindings={{ [entityId]: { valueKey: 'customFieldsetCode' } }}
            initialValues={initialValues}
            contentHeader={lockedNotice}
            readOnly={isLocked}
            readOnlyOverlay={lockedOverlay}
            deleteVisible={Boolean(recordId)}
            onSubmit={async (values, context) => {
              const submitIntent = context?.submitter?.value === 'preview'
                ? 'preview'
                : context?.submitter?.value === 'publish'
                  ? 'publish'
                  : 'save'
              const shouldOpenPreview = submitIntent === 'preview'
              const unparseableAmountPaths = collectUnparseableAmountPaths(values, locale)
              if (unparseableAmountPaths.length > 0) {
                const invalidNumberMessage = t('checkout.validation.common.invalidNumber')
                throw createCrudFormError(
                  invalidNumberMessage,
                  Object.fromEntries(unparseableAmountPaths.map((path) => [path, invalidNumberMessage])),
                )
              }
              const submitted = buildSettingsPayload(values, mode, locale, submitIntent === 'publish')
              const previous = buildSettingsPayload(initialValues, mode, locale, false)
              const preserveUnchangedSettings = Boolean(recordId)
                && mode === 'link'
                && values.checkoutType === 'simple_checkout'
                && initialValues.checkoutType === 'simple_checkout'
                && values.pricingMode === initialValues.pricingMode
              const payload = preserveUnchangedSettings
                ? Object.fromEntries(Object.entries(submitted).filter(([key, value]) =>
                    comparableSubmittedValue(value) !== comparableSubmittedValue(previous[key])))
                : submitted
              const endpoint = `/api/checkout/${mode === 'link' ? 'links' : 'templates'}${recordId ? `/${encodeURIComponent(recordId)}` : ''}`
              let response: { id?: string; slug?: string; ok?: boolean; roundedAmounts?: RoundedAmountNotice[] }
              try {
                response = await withScopedApiRequestHeaders(
                  recordId ? buildOptimisticLockHeader(readString(initialValues?.updatedAt) || null) : {},
                  () => readApiResultOrThrow<{ id?: string; slug?: string; ok?: boolean; roundedAmounts?: RoundedAmountNotice[] }>(endpoint, {
                    method: recordId ? 'PUT' : 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload),
                  }),
                )
              } catch (error) {
                if (surfaceRecordConflict(error, t)) return
                if (recordId && isRecordNotFoundError(error)) {
                  setNotFound(true)
                  return
                }
                throw error
              }
              const roundedChanges = formatRoundedAmountsNotice(response?.roundedAmounts, locale)
              const savedFlash = roundedChanges
                ? t('checkout.common.flash.savedWithRounding', { changes: roundedChanges })
                : null
              const targetId = recordId ?? (typeof response?.id === 'string' ? response.id : null)
              const logoAttachmentId = readString(values.logoAttachmentId)
              if (
                !recordId &&
                targetId &&
                logoAttachmentId &&
                logoAttachmentId !== initialLogoAttachmentIdRef.current
              ) {
                await apiCall('/api/attachments/transfer', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({
                    entityId,
                    attachmentIds: [logoAttachmentId],
                    fromRecordId: attachmentDraftRecordId,
                    toRecordId: targetId,
                  }),
                })
              }
              if (shouldOpenPreview) {
                if (savedFlash) {
                  flash(savedFlash, 'warning')
                }
                if (mode === 'link') {
                  const savedSlug = typeof response?.slug === 'string' && response.slug.trim().length > 0
                    ? response.slug.trim()
                    : readString(values.slug).trim() || readString(initialValues.slug).trim()
                  if (savedSlug) {
                    window.open(`/pay/${encodeURIComponent(savedSlug)}?preview=true`, '_blank', 'noopener,noreferrer')
                    return
                  }
                } else if (targetId) {
                  window.open(
                    `/backend/checkout/templates/${encodeURIComponent(targetId)}/preview`,
                    '_blank',
                    'noopener,noreferrer',
                  )
                  return
                }
              }
              if (savedFlash) {
                window.location.href = mode === 'link'
                  ? `/backend/checkout/pay-links?flash=${encodeURIComponent(savedFlash)}&type=warning`
                  : `/backend/checkout/templates?flash=${encodeURIComponent(savedFlash)}&type=warning`
                return
              }
              window.location.href = mode === 'link'
                ? `/backend/checkout/pay-links?flash=${encodeURIComponent(
                  t(submitIntent === 'publish' ? 'checkout.admin.payLinks.flash.published' : 'checkout.common.flash.saved'),
                )}&type=success`
                : `/backend/checkout/templates?flash=${encodeURIComponent(t('checkout.common.flash.saved'))}&type=success`
            }}
            onDelete={recordId ? async () => {
              try {
                await withScopedApiRequestHeaders(
                  buildOptimisticLockHeader(readString(initialValues?.updatedAt) || null),
                  () => apiCallOrThrow(`/api/checkout/${mode === 'link' ? 'links' : 'templates'}/${encodeURIComponent(recordId)}`, { method: 'DELETE' }),
                )
              } catch (error) {
                if (surfaceRecordConflict(error, t)) return
                if (isRecordNotFoundError(error)) {
                  setNotFound(true)
                  return
                }
                throw error
              }
              window.location.href = mode === 'link'
                ? `/backend/checkout/pay-links?flash=${encodeURIComponent(t('checkout.common.flash.deleted'))}&type=success`
                : `/backend/checkout/templates?flash=${encodeURIComponent(t('checkout.common.flash.deleted'))}&type=success`
            } : undefined}
          />
        ) : null}
      </PageBody>
    </Page>
  )
}

export default LinkTemplateForm
