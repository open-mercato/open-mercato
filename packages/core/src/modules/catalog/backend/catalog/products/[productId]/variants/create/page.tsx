"use client"

import { useCatalogCommercialLookups } from '@open-mercato/core/modules/catalog/components/useCatalogCommercialLookups'
import * as React from 'react'
import { useRouter } from 'next/navigation'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { CrudForm, type CrudFormGroup } from '@open-mercato/ui/backend/CrudForm'
import { createCrud } from '@open-mercato/ui/backend/utils/crud'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { collectCustomFieldValues } from '@open-mercato/ui/backend/utils/customFieldValues'
import { apiCall, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { ErrorMessage, RecordNotFoundState } from '@open-mercato/ui/backend/detail'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { E } from '#generated/entities.ids.generated'
import {
  type VariantFormValues,
  type VariantPriceDraft,
  type OptionDefinition,
  createVariantInitialValues,
  normalizeOptionSchema,
  findInvalidVariantPriceKinds,
  resolveVariantPriceAmount,
  resolveVariantSkuErrorMessage,
  validateVariantSkuInput,
} from '@open-mercato/core/modules/catalog/components/products/variantForm'
import {
  type PriceKindSummary,
  type PriceKindApiPayload,
  type TaxRateSummary,
  normalizePriceKindSummary,
} from '@open-mercato/core/modules/catalog/components/products/productForm'
import {
  VariantBasicsSection,
  VariantOptionValuesSection,
  VariantDimensionsSection,
  VariantMetadataSection,
  VariantPricesSection,
  VariantMediaSection,
} from '@open-mercato/core/modules/catalog/components/products/VariantBuilder'
import { buildAttachmentImageUrl, slugifyAttachmentFileName } from '@open-mercato/core/modules/attachments/lib/imageUrls'
import { fetchOptionSchemaTemplate } from '../../../optionSchemaClient'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { transferDraftMedia } from '@open-mercato/core/modules/catalog/components/products/mediaTransfer'

const logger = createLogger('catalog')

type ProductResponse = {
  items?: Array<{
    id?: string
    title?: string | null
    metadata?: Record<string, unknown> | null
    custom_fieldset_code?: string | null
    customFieldsetCode?: string | null
    tax_rate_id?: string | null
    taxRateId?: string | null
    tax_rate?: number | string | null
  }>
}

type VariantCreateResult = {
  id?: string
  variantId?: string
}

export default function CreateVariantPage({ params }: { params?: { productId?: string } }) {
  const productId = params?.productId ? String(params.productId) : null
  const t = useT()
  const { taxRatesPath, loading: lookupLoading, error: lookupError } = useCatalogCommercialLookups()
  const router = useRouter()
  const scopeVersion = useOrganizationScopeVersion()
  const [pricingPermissionsLoaded, setPricingPermissionsLoaded] = React.useState(false)
  const [canManagePrices, setCanManagePrices] = React.useState(false)
  const [optionDefinitions, setOptionDefinitions] = React.useState<OptionDefinition[]>([])
  const [priceKinds, setPriceKinds] = React.useState<PriceKindSummary[]>([])
  const [taxRates, setTaxRates] = React.useState<TaxRateSummary[]>([])
  const [initialValues, setInitialValues] = React.useState<VariantFormValues | null>(null)
  const [productTitle, setProductTitle] = React.useState<string>('')
  const [productTaxRateId, setProductTaxRateId] = React.useState<string | null>(null)
  const [productTaxRate, setProductTaxRate] = React.useState<number | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [isNotFound, setIsNotFound] = React.useState(false)

  React.useEffect(() => {
    let cancelled = false
    setPricingPermissionsLoaded(false)
    setCanManagePrices(false)
    async function checkPricingPermissions() {
      try {
        const payload = await readApiResultOrThrow<{ ok?: boolean; granted?: unknown }>(
          '/api/auth/feature-check',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              features: ['catalog.pricing.manage'],
            }),
          },
          { allowNullResult: true },
        )
        if (cancelled) return
        const sourceGranted = Array.isArray(payload?.granted) ? payload.granted : []
        const granted = sourceGranted.filter(
          (entry): entry is string => typeof entry === 'string' && entry.length > 0,
        )
        setCanManagePrices(granted.includes('catalog.pricing.manage'))
      } catch (err) {
        logger.error('catalog.variants.create_pricing_feature_check_failed', { err })
        reportTelemetryError(err, { module: 'catalog', code: 'catalog.variants_create_pricing_feature_check_failed' })
        if (!cancelled) setCanManagePrices(false)
      } finally {
        if (!cancelled) setPricingPermissionsLoaded(true)
      }
    }
    void checkPricingPermissions()
    return () => {
      cancelled = true
    }
  }, [scopeVersion])

  React.useEffect(() => {
    if (!pricingPermissionsLoaded) return
    if (!canManagePrices) {
      setPriceKinds([])
      return
    }
    let cancelled = false
    const loadPriceKinds = async () => {
      try {
        const payload = await readApiResultOrThrow<{ items?: PriceKindApiPayload[] }>(
          '/api/catalog/price-kinds?pageSize=100',
          undefined,
          { errorMessage: t('catalog.priceKinds.errors.load', 'Failed to load price kinds.') },
        )
        const items = Array.isArray(payload.items) ? payload.items : []
        if (!cancelled) {
          setPriceKinds(items.map((item) => normalizePriceKindSummary(item)).filter((item): item is PriceKindSummary => !!item))
        }
      } catch (err) {
        logger.error('catalog.price-kinds.fetch failed', { err })
        reportTelemetryError(err, { module: 'catalog', code: 'catalog.price_kinds_fetch_failed' })
        if (!cancelled) setPriceKinds([])
      }
    }
    loadPriceKinds().catch(() => {})
    return () => {
      cancelled = true
    }
  }, [canManagePrices, pricingPermissionsLoaded, scopeVersion, t])

  React.useEffect(() => {
    if (!taxRatesPath) return
    const loadTaxRates = async () => {
      try {
        const payload = await readApiResultOrThrow<{ items?: Array<Record<string, unknown>> }>(
          `${taxRatesPath}?pageSize=100`,
          undefined,
          { errorMessage: t('catalog.products.create.taxRates.error', 'Failed to load tax rates.'), fallback: { items: [] } },
        )
        const items = Array.isArray(payload.items) ? payload.items : []
        setTaxRates(
          items.map((item) => {
            const rawRate = typeof item.rate === 'number' ? item.rate : Number(item.rate ?? Number.NaN)
            return {
              id: String(item.id),
              name:
                typeof item.name === 'string' && item.name.trim().length
                  ? item.name
                  : t('catalog.products.create.taxRates.unnamed', 'Untitled tax rate'),
              code: typeof item.code === 'string' && item.code.trim().length ? item.code : null,
              rate: Number.isFinite(rawRate) ? rawRate : null,
              isDefault: Boolean(
                typeof item.isDefault === 'boolean'
                  ? item.isDefault
                  : typeof item.is_default === 'boolean'
                    ? item.is_default
                    : false,
              ),
            }
          }),
        )
      } catch (err) {
        logger.error('catalog.tax-rates.fetch failed', { err })
        reportTelemetryError(err, { module: 'catalog', code: 'catalog.tax_rates_fetch_failed' })
        setTaxRates([])
      }
    }
    loadTaxRates().catch(() => {})
  }, [t, taxRatesPath])

  React.useEffect(() => {
    if (!productId) return
    let cancelled = false
    async function load() {
      setLoading(true)
      setError(null)
      setIsNotFound(false)
      try {
        const res = await apiCall<ProductResponse>(
          `/api/catalog/products?id=${encodeURIComponent(productId!)}&page=1&pageSize=1`,
        )
        if (!res.ok) throw new Error(t('catalog.variants.form.errors.load', 'Failed to load product context.'))
        const record = Array.isArray(res.result?.items) ? res.result?.items?.[0] : undefined
        if (!record) {
          if (!cancelled) setIsNotFound(true)
          return
        }
        const metadata = (record.metadata ?? {}) as Record<string, unknown>
        const taxRateId =
          typeof (record as any).tax_rate_id === 'string'
            ? (record as any).tax_rate_id
            : typeof (record as any).taxRateId === 'string'
              ? (record as any).taxRateId
              : null
        const taxRateValueRaw =
          typeof (record as any).tax_rate === 'number'
            ? (record as any).tax_rate
            : typeof (record as any).tax_rate === 'string'
              ? Number((record as any).tax_rate)
              : typeof (record as any).taxRate === 'number'
                ? (record as any).taxRate
                : typeof (record as any).taxRate === 'string'
                  ? Number((record as any).taxRate)
                  : null
        const taxRateValue = Number.isFinite(taxRateValueRaw) ? Number(taxRateValueRaw) : null
        const optionSchemaId =
          typeof (record as any).option_schema_id === 'string'
            ? (record as any).option_schema_id
            : typeof (record as any).optionSchemaId === 'string'
              ? (record as any).optionSchemaId
              : null
        let schemaSource: unknown = metadata.optionSchema ?? (metadata.option_schema as unknown)
        if (optionSchemaId) {
          const template = await fetchOptionSchemaTemplate(optionSchemaId)
          if (template?.schema?.options) {
            schemaSource = template.schema.options.map((option) => ({
              code: option.code,
              label: option.label,
              values: Array.isArray(option.choices)
                ? option.choices.map((choice) => ({ id: choice.code ?? undefined, label: choice.label ?? choice.code ?? '' }))
                : [],
            }))
          }
        }
        if (!cancelled) {
          setOptionDefinitions(normalizeOptionSchema(schemaSource))
          setProductTitle(typeof record.title === 'string' ? record.title : '')
          setProductTaxRateId(taxRateId)
          setProductTaxRate(taxRateValue)
          const base = createVariantInitialValues()
          setInitialValues(base)
        }
      } catch (err) {
        logger.error('catalog.variants.loadProduct failed', { err })
        if (!cancelled) {
          const message = err instanceof Error && err.message ? err.message : t('catalog.variants.form.errors.load', 'Failed to load product context.')
          setError(message)
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    load()
    return () => { cancelled = true }
  }, [productId, t])

  const groups = React.useMemo<CrudFormGroup[]>(() => {
    const list: CrudFormGroup[] = [
      {
        id: 'general',
        column: 1,
        title: t('catalog.variants.form.general', 'General'),
        component: ({ values, setValue, errors }) => (
          <VariantBasicsSection values={values as VariantFormValues} setValue={setValue} errors={errors} />
        ),
      },
      {
        id: 'metadata',
        column: 1,
        title: t('catalog.products.edit.metadata.title', 'Metadata'),
        description: t('catalog.products.edit.metadata.hint', 'Attach structured key/value pairs for integrations.'),
        component: ({ values, setValue }) => (
          <VariantMetadataSection values={values as VariantFormValues} setValue={setValue} showIntro={false} embedded />
        ),
      },
    ]

    if (canManagePrices) {
      list.push({
        id: 'prices',
        column: 1,
        title: t('catalog.variants.form.pricesLabel', 'Prices'),
        description: t('catalog.variants.form.pricesHint', 'Populate list prices per price kind.'),
        component: ({ values, setValue, errors }) => (
          <VariantPricesSection
            values={values as VariantFormValues}
            setValue={setValue}
            priceKinds={priceKinds}
            taxRates={taxRates}
            errors={errors}
            showHeader={false}
            embedded
          />
        ),
      })
    }

    list.push({
      id: 'media',
      column: 1,
      title: t('catalog.variants.form.media', 'Media'),
      component: ({ values, setValue }) => (
        <VariantMediaSection values={values as VariantFormValues} setValue={setValue} showLabel={false} />
      ),
    })

    if (optionDefinitions.length) {
      list.push({
        id: 'options',
        column: 2,
        title: t('catalog.variants.form.options', 'Option values'),
        component: ({ values, setValue }) => (
          <VariantOptionValuesSection
            values={values as VariantFormValues}
            setValue={setValue}
            optionDefinitions={optionDefinitions}
            showHeading={false}
          />
        ),
      })
    }

    list.push({
      id: 'dimensions',
      column: 2,
      title: t('catalog.variants.form.dimensions', 'Dimensions & weight'),
      component: ({ values, setValue }) => (
        <VariantDimensionsSection values={values as VariantFormValues} setValue={setValue} showHeading={false} />
      ),
    })

    list.push({
      id: 'custom',
      column: 2,
      title: t('catalog.variants.form.customFields', 'Custom attributes'),
      kind: 'customFields',
    })

    return list
  }, [canManagePrices, optionDefinitions, priceKinds, t, taxRates])

  if (!productId) {
    return (
      <Page>
        <PageBody>
          <ErrorMessage label={t('catalog.variants.form.errors.productMissing', 'Product identifier is missing.')} />
        </PageBody>
      </Page>
    )
  }

  if (isNotFound) {
    return (
      <Page>
        <PageBody>
          <RecordNotFoundState
            label={t('catalog.products.edit.errors.notFound', 'Product not found.')}
            backHref="/backend/catalog/products"
            backLabel={t('catalog.products.edit.actions.backToList', 'Back to products')}
          />
        </PageBody>
      </Page>
    )
  }

  const formTitle = productTitle
    ? t('catalog.variants.form.createTitleFor', 'Create variant for {{title}}').replace('{{title}}', productTitle)
    : t('catalog.variants.form.createTitle', 'Create variant')

  return (
    <Page>
      <PageBody>
        {error ? (
          <ErrorMessage label={error} className="mb-4" />
        ) : null}
        <CrudForm<VariantFormValues>
          readOnly={Boolean(lookupLoading || lookupError)}
          contentHeader={lookupError ? <ErrorMessage label={t('catalog.commercialLookups.error')} /> : undefined}
          title={formTitle}
          titleHeadingLevel={1}
          backHref={`/backend/catalog/products/${productId}`}
          fields={[]}
          groups={groups}
          entityId={E.catalog.catalog_product_variant}
          customFieldsetBindings={{ [E.catalog.catalog_product_variant]: { valueKey: 'customFieldsetCode' } }}
          initialValues={initialValues ?? undefined}
          isLoading={loading || lookupLoading || !pricingPermissionsLoaded}
          loadingMessage={lookupLoading ? t('catalog.commercialLookups.loading') : t('catalog.variants.form.loading', 'Loading form...')}
          submitLabel={t('catalog.variants.form.createAction', 'Create variant')}
          cancelHref={`/backend/catalog/products/${productId}`}
          onSubmit={async (values) => {
            const name = values.name?.trim()
            if (!name) {
              const message = t('catalog.variants.form.errors.nameRequired', 'Provide the variant name.')
              throw createCrudFormError(message, { name: message })
            }
            const skuError = validateVariantSkuInput(values.sku)
            if (skuError) {
              const message = resolveVariantSkuErrorMessage(skuError, t)
              throw createCrudFormError(message, { sku: message })
            }
            if (canManagePrices) {
              const invalidPriceKinds = findInvalidVariantPriceKinds(priceKinds, values.prices)
              if (invalidPriceKinds.length) {
                const message = t('catalog.variants.form.errors.invalidPrice', 'Provide a valid non-negative price.')
                throw createCrudFormError(message, { prices: message })
              }
            }
            const resolveTaxRateValue = (taxRateId?: string | null) => {
              if (!taxRateId) return null
              const match = taxRates.find((rate) => rate.id === taxRateId)
              return typeof match?.rate === 'number' && Number.isFinite(match.rate) ? match.rate : null
            }
            const resolvedTaxRateId = values.taxRateId ?? productTaxRateId ?? null
            const resolvedTaxRateValue =
              values.taxRateId && resolvedTaxRateId
                ? resolveTaxRateValue(resolvedTaxRateId)
                : productTaxRateId
                  ? resolveTaxRateValue(productTaxRateId) ?? productTaxRate
                  : productTaxRate ?? null
            const metadata = typeof values.metadata === 'object' && values.metadata ? { ...values.metadata } : {}
            const defaultMediaEntry = values.defaultMediaId
              ? (Array.isArray(values.mediaItems) ? values.mediaItems : []).find((item) => item.id === values.defaultMediaId)
              : null
            const defaultMediaUrl = defaultMediaEntry
              ? buildAttachmentImageUrl(defaultMediaEntry.id, {
                  slug: slugifyAttachmentFileName(defaultMediaEntry.fileName),
                })
              : null
            const payload: Record<string, unknown> = {
              productId,
              name,
              sku: values.sku?.trim() || undefined,
              barcode: values.barcode?.trim() || undefined,
              gtinType: values.gtinType ?? null,
              omnibusExempt: values.omnibusExempt ?? null,
              hsCode: values.hsCode?.trim() || null,
              isDefault: Boolean(values.isDefault),
              isActive: values.isActive !== false,
              optionValues: Object.keys(values.optionValues ?? {}).length ? values.optionValues : undefined,
              metadata,
              defaultMediaId: values.defaultMediaId ?? undefined,
              defaultMediaUrl: defaultMediaUrl ?? undefined,
              customFieldsetCode: values.customFieldsetCode?.trim().length ? values.customFieldsetCode : undefined,
              taxRateId: resolvedTaxRateId,
              taxRate: resolvedTaxRateValue,
            }
            // CrudForm injects a sentinel `id` ("create") while the record is new; never send it to the API.
            Reflect.deleteProperty(payload, 'id')
            const customFields = collectCustomFieldValues(values)
            if (Object.keys(customFields).length) payload.customFields = customFields

            const { result } = await createCrud<VariantCreateResult>('catalog/variants', payload)
            const variantId = result?.variantId ?? result?.id
            if (!variantId) {
              throw createCrudFormError(t('catalog.variants.form.errors.idMissing', 'Variant id missing after create.'))
            }
            const mediaTransfer = await transferDraftMedia({
              entityId: E.catalog.catalog_product_variant,
              draftId: values.mediaDraftId,
              recordId: variantId,
              mediaItems: Array.isArray(values.mediaItems) ? values.mediaItems : [],
            })
            if (mediaTransfer.failedCount > 0) {
              logger.error('attachments.transfer.failed', {
                failed: mediaTransfer.failedCount,
                requested: mediaTransfer.requestedCount,
                errors: mediaTransfer.errors,
              })
            }
            if (canManagePrices) {
              await syncVariantPrices({
                priceKinds,
                priceDrafts: values.prices ?? {},
                productId,
                variantId,
                taxRates,
                taxRateId: values.taxRateId,
                productTaxRateId,
                productTaxRate,
              })
            }
            if (mediaTransfer.failedCount > 0) {
              flash(
                t(
                  'catalog.variants.form.mediaTransferIncomplete',
                  'Variant created, but {failed} of {total} media files could not be attached.',
                  { failed: mediaTransfer.failedCount, total: mediaTransfer.requestedCount },
                ),
                'warning',
              )
            } else {
              flash(t('catalog.variants.form.createSuccess', 'Variant created.'), 'success')
            }
            router.push(`/backend/catalog/products/${productId}#variants`)
          }}
        />
      </PageBody>
    </Page>
  )
}

async function syncVariantPrices({
  priceKinds,
  priceDrafts,
  productId,
  variantId,
  taxRates,
  taxRateId,
  productTaxRateId,
  productTaxRate,
}: {
  priceKinds: PriceKindSummary[]
  priceDrafts: Record<string, VariantPriceDraft>
  productId: string
  variantId: string
  taxRates: TaxRateSummary[]
  taxRateId: string | null
  productTaxRateId?: string | null
  productTaxRate?: number | null
}): Promise<void> {
  const selectedTaxRate = taxRates.find((rate) => rate.id === taxRateId) ?? null
  const fallbackProductTaxRate =
    !selectedTaxRate && productTaxRateId
      ? taxRates.find((rate) => rate.id === productTaxRateId) ?? null
      : null
  const resolvedTaxRateValue =
    selectedTaxRate?.rate ??
    fallbackProductTaxRate?.rate ??
    (Number.isFinite(productTaxRate ?? null) ? productTaxRate ?? null : null)
  const resolvedTaxRateId = (selectedTaxRate ?? fallbackProductTaxRate)?.id ?? null
  for (const kind of priceKinds) {
    const draft = priceDrafts?.[kind.id]
    const amount = resolveVariantPriceAmount(draft)
    if (amount === null) continue
    const payload: Record<string, unknown> = {
      productId,
      variantId,
      priceKindId: kind.id,
      currencyCode: kind.currencyCode ?? undefined,
    }
    if (resolvedTaxRateId) {
      payload.taxRateId = resolvedTaxRateId
    } else if (typeof resolvedTaxRateValue === 'number' && Number.isFinite(resolvedTaxRateValue)) {
      payload.taxRate = resolvedTaxRateValue
    }
    if (kind.displayMode === 'including-tax') payload.unitPriceGross = amount
    else payload.unitPriceNet = amount
    await createCrud('catalog/prices', payload)
  }
}
