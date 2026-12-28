"use client"

import * as React from 'react'
import { CrudForm, type CrudField, type CrudFormGroup } from '@open-mercato/ui/backend/CrudForm'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { collectCustomFieldValues } from '@open-mercato/ui/backend/utils/customFieldValues'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { AMOUNT_CURRENCIES } from '@open-mercato/ui/primitives/amount-input'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { parseLocaleDecimal, parseLocaleNumber, resolveLocaleNumberSeparators } from '@open-mercato/shared/lib/number'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { hasFeature } from '@open-mercato/shared/security/features'
import { E } from '#generated/entities.ids.generated'
import {
  CatalogMediaManager,
  type CatalogMediaItem,
} from '@open-mercato/core/modules/catalog/components/products/ProductMediaManager'
import { buildAttachmentImageUrl, slugifyAttachmentFileName } from '@open-mercato/core/modules/attachments/lib/imageUrls'
import { DictionaryEntrySelect, type DictionaryOption } from '@open-mercato/core/modules/dictionaries/components/DictionaryEntrySelect'
import type { CategoryTreeNode } from '../../lib/categoryTree'
import { loadCurrencyOptions } from '../../lib/currencyOptions'
import { validateCatalogPriceAmountInput } from '../../lib/priceValidation'
import { CategorySelect } from '../categories/CategorySelect'
import { ServiceWorkRequirements, type ServiceWorkRequirementDraft } from './ServiceWorkRequirements'

const CATEGORIES_VIEW_FEATURE = 'catalog.categories.view'

export type ServiceFormValues = {
  id?: string
  title: string
  description?: string | null
  scope?: string | null
  categoryId?: string | null
  categoryName?: string | null
  defaultPriceAmount?: string | number | null
  defaultPriceCurrencyCode?: string | null
  defaultMediaId?: string | null
  defaultMediaUrl?: string | null
  mediaDraftId: string
  mediaItems: CatalogMediaItem[]
  workRequirements: ServiceWorkRequirementDraft[]
  isActive?: boolean
  updatedAt?: string | null
} & Record<string, unknown>

type Props = {
  title: string
  submitLabel: string
  initialValues: ServiceFormValues
  onSubmit: (values: ServiceFormValues) => Promise<void>
  onDelete?: () => Promise<void>
  isLoading?: boolean
  loadingMessage?: string
  optimisticLockUpdatedAt?: string | null
  successRedirect?: string
  deleteRedirect?: string
  readOnly?: boolean
  canViewCategories?: boolean | null
}

export function createServiceInitialValues(overrides: Partial<ServiceFormValues> = {}): ServiceFormValues {
  return {
    title: '',
    description: '',
    scope: '',
    categoryId: '',
    categoryName: '',
    defaultPriceAmount: '',
    defaultPriceCurrencyCode: '',
    defaultMediaId: null,
    defaultMediaUrl: '',
    mediaDraftId: typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `service-media-${Date.now()}`,
    mediaItems: [],
    workRequirements: [],
    isActive: true,
    ...overrides,
  }
}

function trimOptional(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length ? value.trim() : null
}

function parseUserDecimal(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string') return parseLocaleNumber(value)
  return null
}

function parseUserPrice(value: unknown): string | null {
  const typed = typeof value === 'string' ? parseLocaleDecimal(value) : value
  const validation = validateCatalogPriceAmountInput(typed)
  return validation.ok ? validation.exact : null
}

function hasUserInput(value: unknown): boolean {
  return typeof value === 'number' || (typeof value === 'string' && value.trim().length > 0)
}

export function normalizeServiceDefaultPriceAmount(value: unknown): string {
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : ''
  if (typeof value !== 'string') return ''
  const raw = value.trim()
  const match = /^(\d+)(?:\.(\d+))?$/.exec(raw)
  if (!match) return raw
  const [, integerPart, fractionPart = ''] = match
  if (!fractionPart) return integerPart
  if (fractionPart.length <= 2) return raw
  const visibleFraction = fractionPart.slice(0, 2).padEnd(2, '0')
  const storageFraction = fractionPart.slice(2)
  return /^0+$/.test(storageFraction) ? `${integerPart}.${visibleFraction}` : raw
}

function localizeServiceDefaultPriceAmount(value: unknown, locale: string): string {
  const amount = normalizeServiceDefaultPriceAmount(value)
  const match = /^(\d+)(?:\.(\d+))?$/.exec(amount)
  if (!match) return amount
  const [, integerPart, fractionPart = ''] = match
  const { decimal } = resolveLocaleNumberSeparators(locale)
  return `${integerPart}${decimal}${fractionPart.padEnd(2, '0')}`
}

function mediaUrl(item: CatalogMediaItem): string {
  return item.url || buildAttachmentImageUrl(item.id, { slug: slugifyAttachmentFileName(item.fileName) })
}

export function normalizeServiceMediaItem(input: Record<string, unknown>): CatalogMediaItem | null {
  const id = trimOptional(input.fileId) ?? trimOptional(input.id)
  if (!id) return null
  const label = trimOptional(input.alt) ?? trimOptional(input.fileName) ?? id
  const url = trimOptional(input.url) ?? buildAttachmentImageUrl(id, { slug: slugifyAttachmentFileName(label) })
  return {
    id,
    url,
    fileName: label,
    fileSize: typeof input.fileSize === 'number' ? input.fileSize : undefined,
    thumbnailUrl: url,
  }
}

export type BuildServicePayloadOptions = {
  initialCategoryId?: string | null
}

export function buildServicePayload(
  values: ServiceFormValues,
  t: ReturnType<typeof useT>,
  options?: BuildServicePayloadOptions,
): Record<string, unknown> {
  const title = trimOptional(values.title)
  if (!title) {
    const message = t('catalog.services.form.errors.title', 'Provide the service title.')
    throw createCrudFormError(message, { title: message })
  }
  const currency = trimOptional(values.defaultPriceCurrencyCode)
  const price = parseUserPrice(values.defaultPriceAmount)
  if (hasUserInput(values.defaultPriceAmount) && price === null) {
    const message = t('catalog.services.form.errors.priceInvalid', 'Provide a valid, non-negative default price.')
    throw createCrudFormError(message, { defaultPriceAmount: message })
  }
  if ((price !== null) !== Boolean(currency)) {
    const message = t('catalog.services.form.errors.priceCurrency', 'Provide both default price and currency, or leave both empty.')
    throw createCrudFormError(message, { defaultPriceAmount: message, defaultPriceCurrencyCode: message })
  }

  const mediaItems = Array.isArray(values.mediaItems) ? values.mediaItems : []
  const defaultMediaId = trimOptional(values.defaultMediaId)
  const defaultMediaEntry = defaultMediaId ? mediaItems.find((item) => item.id === defaultMediaId) : null
  const customFields = collectCustomFieldValues(values)
  const workRequirements = Array.isArray(values.workRequirements) ? values.workRequirements.map((item, index) => {
    const labelSnapshot = trimOptional(item.labelSnapshot) ?? ''
    const allocationValue = parseUserDecimal(item.allocationValue) ?? Number.NaN
    if (!labelSnapshot) {
      const message = t('catalog.services.form.errors.workRequirementLabel', 'Provide a label for every work requirement.')
      throw createCrudFormError(message, { workRequirements: message })
    }
    if (!Number.isFinite(allocationValue) || allocationValue <= 0) {
      const message = t('catalog.services.form.errors.workRequirementValue', 'Provide a positive value for every work requirement.')
      throw createCrudFormError(message, { workRequirements: message })
    }
    return {
      targetType: item.targetType,
      targetId: trimOptional(item.targetId),
      labelSnapshot,
      allocationMode: item.allocationMode,
      allocationValue,
      sortOrder: index,
      metadata: item.metadata && typeof item.metadata === 'object' ? item.metadata : {},
    }
  }) : []

  const categoryId = trimOptional(values.categoryId)
  const shouldOmitCategoryId = options !== undefined
    && 'initialCategoryId' in options
    && categoryId === trimOptional(options.initialCategoryId)

  return {
    ...(trimOptional(values.id) ? { id: trimOptional(values.id) } : {}),
    title,
    description: trimOptional(values.description),
    scope: trimOptional(values.scope),
    ...(shouldOmitCategoryId ? {} : { categoryId }),
    defaultPriceAmount: price,
    defaultPriceCurrencyCode: price ? currency : null,
    defaultMediaId,
    defaultMediaUrl: defaultMediaEntry ? mediaUrl(defaultMediaEntry) : trimOptional(values.defaultMediaUrl),
    media: mediaItems.map((item, index) => ({
      fileId: item.id,
      url: mediaUrl(item),
      alt: item.fileName,
      sortOrder: index,
      isDefault: item.id === defaultMediaId,
      metadata: {},
    })),
    workRequirements,
    isActive: values.isActive !== false,
    ...(Object.keys(customFields).length ? { customFields } : {}),
  }
}

function ServiceMediaField({
  id,
  values,
  setValue,
  setFormValue,
}: {
  id: string
  values?: Record<string, unknown>
  setValue: (value: unknown) => void
  setFormValue?: (id: string, value: unknown) => void
}) {
  const mediaItems = Array.isArray(values?.mediaItems) ? values.mediaItems as CatalogMediaItem[] : []
  const defaultMediaId = trimOptional(values?.defaultMediaId)
  const draftRecordId = trimOptional(values?.mediaDraftId) ?? trimOptional(values?.id) ?? id

  const updateMediaItems = React.useCallback((nextItems: CatalogMediaItem[]) => {
    setValue(nextItems)
  }, [setValue])

  return (
    <CatalogMediaManager
      entityId={E.catalog.catalog_service}
      draftRecordId={draftRecordId}
      items={mediaItems}
      defaultMediaId={defaultMediaId}
      onItemsChange={updateMediaItems}
      onDefaultChange={(attachmentId) => {
        const target = mediaItems.find((item) => item.id === attachmentId)
        setFormValue?.('defaultMediaId', attachmentId)
        setFormValue?.('defaultMediaUrl', target ? mediaUrl(target) : '')
      }}
      translationPrefix="catalog.services.media"
      showLabel={false}
    />
  )
}

const FALLBACK_CURRENCY_OPTIONS: DictionaryOption[] = AMOUNT_CURRENCIES.map((currency) => ({
  value: currency.code,
  label: `${currency.code} — ${currency.label}`,
  color: null,
  icon: currency.flag ?? null,
}))

function DefaultServicePriceField({
  id,
  initialCurrencyCode,
  value,
  values,
  setValue,
  setFormValue,
}: {
  id: string
  initialCurrencyCode?: string | null
  value: unknown
  values?: Record<string, unknown>
  setValue: (value: unknown) => void
  setFormValue?: (id: string, value: unknown) => void
}) {
  const t = useT()
  const selectedCurrency = trimOptional(values?.defaultPriceCurrencyCode) ?? trimOptional(initialCurrencyCode) ?? ''

  const currencyOptionsLoader = React.useCallback(async (): Promise<DictionaryOption[]> => {
    const ensureSelectedOption = (options: DictionaryOption[]) => {
      if (!selectedCurrency || options.some((option) => option.value === selectedCurrency)) return options
      return [
        ...options,
        {
          value: selectedCurrency,
          label: selectedCurrency,
          color: null,
          icon: null,
        },
      ]
    }
    try {
      const options = await loadCurrencyOptions(t('catalog.services.form.field.currencyLoadError', 'Unable to load currencies.'))
      return ensureSelectedOption(options.length ? options : FALLBACK_CURRENCY_OPTIONS)
    } catch {
      return ensureSelectedOption(FALLBACK_CURRENCY_OPTIONS)
    }
  }, [selectedCurrency, t])

  const currencyLabels = React.useMemo(() => ({
    placeholder: t('catalog.services.form.field.currencyPlaceholder', 'Select currency…'),
    addLabel: t('catalog.services.form.field.currencyAdd', 'Add currency'),
    dialogTitle: t('catalog.services.form.field.currencyDialogTitle', 'Add currency'),
    valueLabel: t('catalog.services.form.field.currencyValueLabel', 'Currency code'),
    valuePlaceholder: t('catalog.services.form.field.currencyValuePlaceholder', 'e.g. USD'),
    labelLabel: t('catalog.services.form.field.currencyLabelLabel', 'Display label'),
    labelPlaceholder: t('catalog.services.form.field.currencyLabelPlaceholder', 'e.g. US Dollar'),
    emptyError: t('catalog.services.form.field.currencyEmptyError', 'Please provide a currency code.'),
    cancelLabel: t('ui.forms.actions.cancel', 'Cancel'),
    saveLabel: t('ui.forms.actions.save', 'Save'),
    errorLoad: t('catalog.services.form.field.currencyLoadError', 'Unable to load currencies.'),
    errorSave: t('catalog.services.form.field.currencySaveError', 'Unable to save currency.'),
    loadingLabel: t('catalog.services.form.field.currencyLoading', 'Loading currencies…'),
    manageTitle: t('catalog.services.form.field.currencyManage', 'Manage currencies'),
  }), [t])
  const amountValue = typeof value === 'string' ? value : normalizeServiceDefaultPriceAmount(value)

  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <Label className="min-w-0 flex-col items-stretch gap-field-label leading-5">
        <span>{t('catalog.services.form.field.defaultPriceAmount', 'Default price')}</span>
        <Input
          id={id}
          type="text"
          inputMode="decimal"
          className="h-9 tabular-nums"
          value={amountValue}
          onChange={(event) => setValue(event.target.value)}
          placeholder={t('catalog.services.form.field.defaultPricePlaceholder', '0.00')}
        />
      </Label>
      <Label className="min-w-0 flex-col items-stretch gap-field-label leading-5">
        <span>{t('catalog.services.form.field.defaultPriceCurrencyCode', 'Currency')}</span>
        <DictionaryEntrySelect
          id={`${id}-currency`}
          value={selectedCurrency}
          onChange={(next) => setFormValue?.('defaultPriceCurrencyCode', next ?? '')}
          fetchOptions={currencyOptionsLoader}
          labels={currencyLabels}
          allowInlineCreate={false}
          showManage={false}
          showActiveAppearance={false}
          selectClassName="h-9 w-full"
        />
      </Label>
    </div>
  )
}

export function ServiceForm({
  title,
  submitLabel,
  initialValues,
  onSubmit,
  onDelete,
  isLoading,
  loadingMessage,
  optimisticLockUpdatedAt,
  successRedirect,
  deleteRedirect,
  readOnly = false,
  canViewCategories,
}: Props) {
  const t = useT()
  const locale = useLocale()
  const [fetchedCanViewCategories, setFetchedCanViewCategories] = React.useState<boolean | null>(null)
  const scopeVersion = useOrganizationScopeVersion()

  React.useEffect(() => {
    if (canViewCategories !== undefined) return
    let cancelled = false
    setFetchedCanViewCategories(null)
    apiCall<{ granted?: string[] }>('/api/auth/feature-check', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ features: [CATEGORIES_VIEW_FEATURE] }),
    })
      .then((call) => {
        const granted = call.ok && Array.isArray(call.result?.granted) ? call.result.granted : []
        if (!cancelled) setFetchedCanViewCategories(hasFeature(granted, CATEGORIES_VIEW_FEATURE))
      })
      .catch(() => {
        if (!cancelled) setFetchedCanViewCategories(false)
      })
    return () => {
      cancelled = true
    }
  }, [canViewCategories, scopeVersion])

  const resolvedCanViewCategories = canViewCategories === undefined
    ? fetchedCanViewCategories
    : canViewCategories
  const initialCategoryId = trimOptional(initialValues.categoryId)
  const initialCategoryName = trimOptional(initialValues.categoryName)
  const fallbackCategoryNodes = React.useMemo<CategoryTreeNode[]>(() => {
    if (!initialCategoryId) return []
    return [{
      id: initialCategoryId,
      name: initialCategoryName ?? initialCategoryId,
      isActive: true,
    }]
  }, [initialCategoryId, initialCategoryName])

  const normalizedInitialValues = React.useMemo<ServiceFormValues>(() => ({
    ...initialValues,
    defaultPriceAmount: localizeServiceDefaultPriceAmount(initialValues.defaultPriceAmount, locale),
  }), [initialValues, locale])

  const fields = React.useMemo<CrudField[]>(() => [
    {
      id: 'title',
      label: t('catalog.services.form.field.title', 'Title'),
      type: 'text',
      required: true,
      placeholder: t('catalog.services.form.field.titlePlaceholder', 'e.g., Implementation workshop'),
    },
    {
      id: 'description',
      label: t('catalog.services.form.field.description', 'Description'),
      type: 'textarea',
      rows: 5,
    },
    {
      id: 'scope',
      label: t('catalog.services.form.field.scope', 'Scope'),
      type: 'textarea',
      rows: 4,
    },
    {
      id: 'categoryId',
      label: t('catalog.services.form.field.category', 'Category'),
      type: 'custom',
      component: ({ id, value, setValue, disabled }) => {
        const canFetchCategories = resolvedCanViewCategories === true
        const isCategoryRestricted = resolvedCanViewCategories === false
        const hasFallbackCategory = fallbackCategoryNodes.length > 0
        const disableSelect = Boolean(disabled)
          || readOnly
          || resolvedCanViewCategories === null
          || (isCategoryRestricted && !hasFallbackCategory)
        return (
          <div className="space-y-1">
            <CategorySelect
              id={id}
              value={typeof value === 'string' ? value : null}
              onChange={(next) => setValue(next ?? '')}
              nodes={canFetchCategories ? undefined : fallbackCategoryNodes}
              fetchOnMount={canFetchCategories}
              disabled={disableSelect}
              includeEmptyOption
              emptyOptionLabel={t('catalog.services.form.field.categoryEmpty', 'No category')}
              className="w-full h-9 rounded border px-2 text-sm"
            />
            {isCategoryRestricted && !readOnly ? (
              <p className="text-xs text-muted-foreground">
                {hasFallbackCategory
                  ? t(
                    'catalog.services.form.field.categoryPermissionEditHint',
                    'You can keep or clear the current category. Choosing a different category requires the catalog.categories.view permission.',
                  )
                  : t(
                    'catalog.services.form.field.categoryPermissionHint',
                    'Assigning a category requires the catalog.categories.view permission.',
                  )}
              </p>
            ) : null}
          </div>
        )
      },
    },
    {
      id: 'defaultPriceAmount',
      label: '',
      type: 'custom',
      component: ({ id, value, values, setValue, setFormValue }) => (
        <DefaultServicePriceField
          id={id}
          initialCurrencyCode={normalizedInitialValues.defaultPriceCurrencyCode}
          value={value}
          values={values}
          setValue={setValue}
          setFormValue={setFormValue}
        />
      ),
    },
    {
      id: 'defaultPriceCurrencyCode',
      label: '',
      type: 'custom',
      component: () => null,
    },
    {
      id: 'mediaItems',
      label: '',
      type: 'custom',
      component: ({ id, values, setValue, setFormValue }) => (
        <ServiceMediaField id={id} values={values} setValue={setValue} setFormValue={setFormValue} />
      ),
    },
    {
      id: 'workRequirements',
      label: '',
      type: 'custom',
      component: ({ value, setValue }) => (
        <ServiceWorkRequirements
          value={Array.isArray(value) ? value as ServiceWorkRequirementDraft[] : []}
          onChange={setValue}
          showHeader={false}
        />
      ),
    },
    {
      id: 'isActive',
      label: t('catalog.services.form.field.isActive', 'Active'),
      type: 'checkbox',
    },
  ], [fallbackCategoryNodes, normalizedInitialValues.defaultPriceCurrencyCode, readOnly, resolvedCanViewCategories, t])

  const groups = React.useMemo<CrudFormGroup[]>(() => [
    {
      id: 'details',
      title: t('catalog.services.form.group.details', 'Details'),
      column: 1,
      fields: ['title', 'description', 'scope', 'categoryId', 'isActive'],
    },
    {
      id: 'work',
      title: t('catalog.services.form.group.work', 'Work requirements'),
      column: 1,
      fields: ['workRequirements'],
    },
    {
      id: 'pricing',
      title: t('catalog.services.form.group.pricing', 'Default pricing'),
      column: 2,
      fields: ['defaultPriceAmount'],
    },
    {
      id: 'media',
      title: t('catalog.services.form.group.media', 'Media'),
      column: 2,
      fields: ['mediaItems'],
    },
    {
      id: 'custom',
      title: t('catalog.services.form.group.custom', 'Custom data'),
      column: 2,
      kind: 'customFields',
    },
  ], [t])

  return (
    <CrudForm<ServiceFormValues>
      title={title}
      backHref="/backend/catalog/services"
      fields={fields}
      groups={groups}
      entityId={E.catalog.catalog_service}
      initialValues={normalizedInitialValues}
      optimisticLockUpdatedAt={optimisticLockUpdatedAt ?? initialValues.updatedAt ?? null}
      isLoading={isLoading}
      loadingMessage={loadingMessage}
      submitLabel={submitLabel}
      cancelHref="/backend/catalog/services"
      successRedirect={successRedirect}
      onSubmit={onSubmit}
      onDelete={onDelete}
      deleteRedirect={deleteRedirect}
      versionHistory={normalizedInitialValues.id ? { resourceKind: 'catalog.service', resourceId: normalizedInitialValues.id } : undefined}
      injectionSpotId="crud-form:catalog.service"
      readOnly={readOnly}
      readOnlyOverlay={readOnly ? (
        <p className="rounded-xl border border-border/70 bg-background/95 px-4 py-3 text-sm text-muted-foreground shadow-sm">
          {t('catalog.services.form.readOnly', "You can view this service, but you don't have permission to change it.")}
        </p>
      ) : undefined}
    />
  )
}
