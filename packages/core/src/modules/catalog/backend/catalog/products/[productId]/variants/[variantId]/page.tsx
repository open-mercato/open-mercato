"use client"

import { useCatalogCommercialLookups } from '@open-mercato/core/modules/catalog/components/useCatalogCommercialLookups'
import * as React from 'react'
import { useRouter, usePathname } from 'next/navigation'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { CrudForm, type CrudFormGroup } from '@open-mercato/ui/backend/CrudForm'
import { updateCrud, deleteCrud } from '@open-mercato/ui/backend/utils/crud'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { collectCustomFieldValues } from '@open-mercato/ui/backend/utils/customFieldValues'
import { apiCall, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { OPTIMISTIC_LOCK_RESPONSE_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { createPriceBatchFormError, savePriceBatch } from '@open-mercato/core/modules/catalog/components/prices/savePriceBatch'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { buildRecordInjectionContext, useSetCurrentRecordInjectionContext } from '@open-mercato/ui/backend/injection/recordContext'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { ErrorMessage, RecordNotFoundState } from '@open-mercato/ui/backend/detail'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { extractCustomFieldEntries } from '@open-mercato/shared/lib/crud/custom-fields-client'
import { E } from '#generated/entities.ids.generated'
import { SendObjectMessageDialog } from '@open-mercato/ui/backend/messages'
import {
  type VariantFormValues,
  type VariantPriceDraft,
  type OptionDefinition,
  createVariantInitialValues,
  normalizeOptionSchema,
  selectPublicVariantPriceDrafts,
  findInvalidVariantPriceKinds,
  buildVariantPricePayloads,
  resolveVariantSkuErrorMessage,
  validateVariantSkuInput,
  buildVariantSkuUpdateField,
} from '@open-mercato/core/modules/catalog/components/products/variantForm'
import { isUnchangedCatalogSku } from '@open-mercato/core/modules/catalog/data/types'
import {
  type PriceKindSummary,
  type PriceKindApiPayload,
  type TaxRateSummary,
  normalizePriceKindSummary,
  normalizeTaxRateSummary,
  mergeTaxRateSummaries,
} from '@open-mercato/core/modules/catalog/components/products/productForm'
import { pickEnrichmentNamespaces } from '@open-mercato/core/modules/catalog/components/products/productFormUtils'
import {
  VariantBasicsSection,
  VariantOptionValuesSection,
  VariantDimensionsSection,
  VariantMetadataSection,
  VariantPricesSection,
  VariantMediaSection,
} from '@open-mercato/core/modules/catalog/components/products/VariantBuilder'
import type { ProductMediaItem } from '@open-mercato/core/modules/catalog/components/products/ProductMediaManager'
import { buildAttachmentImageUrl, slugifyAttachmentFileName } from '@open-mercato/core/modules/attachments/lib/imageUrls'
import { fetchOptionSchemaTemplate } from '../../../optionSchemaClient'
import CreateVariantPage from '../create/page'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('catalog')

type VariantResponse = {
  items?: Array<Record<string, unknown>>
}

type ProductResponse = {
  items?: Array<{
    id?: string
    title?: string | null
    metadata?: Record<string, unknown> | null
    tax_rate_id?: string | null
    taxRateId?: string | null
    tax_rate?: number | string | null
    taxRate?: number | string | null
  }>
}

type PriceListResponse = {
  items?: Array<Record<string, unknown>>
}

type AttachmentListResponse = {
  items?: ProductMediaItem[]
}

export function handleVariantDeleteError(
  err: unknown,
  t: (key: string, fallback?: string) => string,
): void {
  if (surfaceRecordConflict(err, t)) return
  const message = err instanceof Error && err.message
    ? err.message
    : t('catalog.variants.form.deleteError', 'Failed to delete variant.')
  flash(message, 'error')
}

function resolveVariantPriceLabel(prices: Record<string, VariantPriceDraft> | undefined): string | null {
  if (!prices || typeof prices !== 'object') return null
  const entries = Object.values(prices)
  for (const entry of entries) {
    const amount = typeof entry?.amount === 'string' ? entry.amount.trim() : ''
    if (!amount) continue
    const currencyCode =
      typeof entry.currencyCode === 'string' && entry.currencyCode.trim().length
        ? entry.currencyCode.trim().toUpperCase()
        : null
    return currencyCode ? `${currencyCode} ${amount}` : amount
  }
  return null
}

export default function EditVariantPage({ params }: { params?: { productId?: string; variantId?: string } }) {
  const router = useRouter()
  const t = useT()
  const { taxRatesPath, loading: lookupLoading, error: lookupError } = useCatalogCommercialLookups()
  const pathname = usePathname()
  const productId = params?.productId ? String(params.productId) : null
  const variantId = params?.variantId ? String(params.variantId) : null
  const isCreateSentinel = variantId === 'create'
  const [priceKinds, setPriceKinds] = React.useState<PriceKindSummary[]>([])
  const [priceKindsLoaded, setPriceKindsLoaded] = React.useState(false)
  const [taxRates, setTaxRates] = React.useState<TaxRateSummary[]>([])
  const [optionDefinitions, setOptionDefinitions] = React.useState<OptionDefinition[]>([])
  const [initialValues, setInitialValues] = React.useState<VariantFormValues | null>(null)
  const savedPrices = React.useRef(new Map<string, SavedVariantPrice>())
  const priceBatchNeedsReload = React.useRef(false)
  const [savedVariantVersion, setSavedVariantVersion] = React.useState<string | undefined>()
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [isNotFound, setIsNotFound] = React.useState(false)
  const [currentProductId, setCurrentProductId] = React.useState<string | null>(productId)
  const [productTitle, setProductTitle] = React.useState<string>('')
  const [productTaxRateId, setProductTaxRateId] = React.useState<string | null>(null)
  const [productTaxRate, setProductTaxRate] = React.useState<number | null>(null)

  const parseTaxRateSummary = React.useCallback(
    (item: Record<string, unknown>) =>
      normalizeTaxRateSummary(
        item,
        t('catalog.products.create.taxRates.unnamed', 'Untitled tax rate'),
      ),
    [t],
  )

  const fetchTaxRateById = React.useCallback(
    async (taxRateId: string): Promise<TaxRateSummary | null> => {
      if (!taxRatesPath) return null
      const payload = await readApiResultOrThrow<{ items?: Array<Record<string, unknown>> }>(
        `${taxRatesPath}?id=${encodeURIComponent(taxRateId)}&pageSize=1`,
        undefined,
        { errorMessage: t('catalog.products.create.taxRates.error', 'Failed to load tax rates.'), fallback: { items: [] } },
      )
      const items = Array.isArray(payload.items) ? payload.items : []
      return (
        items
          .map((item) => parseTaxRateSummary(item))
          .find((item): item is TaxRateSummary => item?.id === taxRateId) ?? null
      )
    },
    [parseTaxRateSummary, t, taxRatesPath],
  )

  React.useEffect(() => {
    let cancelled = false
    setPriceKindsLoaded(false)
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
        if (!cancelled) {
          setPriceKinds([])
        }
      } finally {
        if (!cancelled) {
          setPriceKindsLoaded(true)
        }
      }
    }
    loadPriceKinds().catch(() => {})
    return () => {
      cancelled = true
    }
  }, [t])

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
          items
            .map((item) => parseTaxRateSummary(item))
            .filter((item): item is TaxRateSummary => item !== null),
        )
      } catch (err) {
        logger.error('catalog.tax-rates.fetch failed', { err })
        reportTelemetryError(err, { module: 'catalog', code: 'catalog.tax_rates_fetch_failed' })
        setTaxRates([])
      }
    }
    loadTaxRates().catch(() => {})
  }, [parseTaxRateSummary, t, taxRatesPath])

  React.useEffect(() => {
    const ids = [initialValues?.taxRateId, productTaxRateId].filter(
      (value): value is string => typeof value === 'string' && value.length > 0,
    )
    const missingIds = ids.filter((id) => !taxRates.some((rate) => rate.id === id))
    if (!missingIds.length) return
    Promise.all(missingIds.map((id) => fetchTaxRateById(id).catch(() => null)))
      .then((selectedRates) => {
        setTaxRates((current) =>
          selectedRates.reduce(
            (next, selected) => mergeTaxRateSummaries(next, selected),
            current,
          ),
        )
      })
      .catch(() => {})
  }, [fetchTaxRateById, initialValues?.taxRateId, productTaxRateId, taxRates])

  React.useEffect(() => {
    if (!variantId || isCreateSentinel || !priceKindsLoaded) return
    let cancelled = false
    async function load() {
      setLoading(true)
      setError(null)
      setIsNotFound(false)
      try {
        const variantRes = await apiCall<VariantResponse>(
          `/api/catalog/variants?id=${encodeURIComponent(variantId!)}&page=1&pageSize=1`,
        )
        if (!variantRes.ok) {
          if (variantRes.status === 404) {
            if (!cancelled) setIsNotFound(true)
            return
          }
          throw new Error(t('catalog.variants.form.errors.load', 'Failed to load variant.'))
        }
        const record = Array.isArray(variantRes.result?.items) ? variantRes.result?.items?.[0] : undefined
        if (!record) {
          if (!cancelled) setIsNotFound(true)
          return
        }
        const resolvedProductId =
          typeof record.product_id === 'string'
            ? record.product_id
            : typeof record.productId === 'string'
              ? record.productId
              : currentProductId
        if (resolvedProductId) setCurrentProductId(resolvedProductId)
        const metadata = typeof record.metadata === 'object' && record.metadata ? { ...(record.metadata as Record<string, unknown>) } : {}
        const [attachments, priceDrafts, productRes] = await Promise.all([
          fetchVariantAttachments(variantId!),
          loadVariantPrices(variantId!, priceKinds),
          resolvedProductId
            ? apiCall<ProductResponse>(
                `/api/catalog/products?id=${encodeURIComponent(resolvedProductId)}&page=1&pageSize=1`,
              )
            : Promise.resolve(null),
        ])
        if (cancelled) return
        savedPrices.current.clear()
        priceBatchNeedsReload.current = false
        setSavedVariantVersion(undefined)
        const customDefaults = extractCustomFieldEntries(record)
        let loadedOptionDefinitions: OptionDefinition[] = []
        if (resolvedProductId) {
          if (productRes?.ok) {
            const product = Array.isArray(productRes.result?.items) ? productRes.result?.items?.[0] : undefined
            if (product) {
              setProductTitle(typeof product.title === 'string' ? product.title : '')
              const taxRateId =
                typeof (product as any).tax_rate_id === 'string'
                  ? (product as any).tax_rate_id
                  : typeof (product as any).taxRateId === 'string'
                    ? (product as any).taxRateId
                    : null
              const taxRateValueRaw =
                typeof (product as any).tax_rate === 'number'
                  ? (product as any).tax_rate
                  : typeof (product as any).tax_rate === 'string'
                    ? Number((product as any).tax_rate)
                    : typeof (product as any).taxRate === 'number'
                      ? (product as any).taxRate
                      : typeof (product as any).taxRate === 'string'
                        ? Number((product as any).taxRate)
                        : null
              const taxRateValue = Number.isFinite(taxRateValueRaw) ? Number(taxRateValueRaw) : null
              setProductTaxRateId(taxRateId)
              setProductTaxRate(taxRateValue)
              const productMetadata = (product.metadata ?? {}) as Record<string, unknown>
              const optionSchemaId =
                typeof (product as any).option_schema_id === 'string'
                  ? (product as any).option_schema_id
                  : typeof (product as any).optionSchemaId === 'string'
                    ? (product as any).optionSchemaId
                    : null
              let schemaSource: unknown =
                productMetadata.optionSchema ?? (productMetadata.option_schema as unknown)
              if (optionSchemaId) {
                const template = await fetchOptionSchemaTemplate(optionSchemaId)
                if (template?.schema?.options) {
                  schemaSource = template.schema.options.map((option) => ({
                    code: option.code,
                    label: option.label,
                    values: Array.isArray(option.choices)
                      ? option.choices.map((choice) => ({
                          id: choice.code ?? undefined,
                          label: choice.label ?? choice.code ?? '',
                        }))
                      : [],
                  }))
                }
              }
              loadedOptionDefinitions = normalizeOptionSchema(schemaSource)
              setOptionDefinitions(loadedOptionDefinitions)
            }
          }
        }
        const variantTaxRateId =
          typeof (record as any).tax_rate_id === 'string'
            ? (record as any).tax_rate_id
            : typeof (record as any).taxRateId === 'string'
              ? (record as any).taxRateId
              : null
        // The variant's own tax rate is hydrated into the select options by the
        // dedicated tax-rate effect (it watches initialValues.taxRateId), so it no
        // longer needs a serial fetch inside the primary loader.
        if (!cancelled) {
          const optionValues =
            typeof record.option_values === 'object' && record.option_values
              ? { ...(record.option_values as Record<string, string>) }
              : typeof record.optionValues === 'object' && record.optionValues
                ? { ...(record.optionValues as Record<string, string>) }
                : {}
          const normalizedOptionValues = reconcileOptionValues(optionValues, loadedOptionDefinitions)
          const defaultMediaId =
            typeof record.default_media_id === 'string'
              ? record.default_media_id
              : typeof record.defaultMediaId === 'string'
                ? record.defaultMediaId
                : attachments[0]?.id ?? null
          const defaultMediaUrl =
            typeof record.default_media_url === 'string'
              ? record.default_media_url
              : typeof record.defaultMediaUrl === 'string'
                ? record.defaultMediaUrl
                : ''
          const base = createVariantInitialValues()
          setInitialValues({
            ...base,
            id: variantId!,
            mediaDraftId: variantId!,
            name: typeof record.name === 'string' ? record.name : '',
            sku: typeof record.sku === 'string' ? record.sku : '',
            barcode: typeof record.barcode === 'string' ? record.barcode : '',
            gtinType:
              typeof record.gtin_type === 'string'
                ? record.gtin_type
                : typeof record.gtinType === 'string'
                  ? record.gtinType
                  : null,
            omnibusExempt:
              typeof record.omnibus_exempt === 'boolean'
                ? record.omnibus_exempt
                : typeof record.omnibusExempt === 'boolean'
                  ? record.omnibusExempt
                  : null,
            hsCode:
              typeof record.hs_code === 'string'
                ? record.hs_code
                : typeof record.hsCode === 'string'
                  ? record.hsCode
                  : '',
            isDefault: record.is_default === true || record.isDefault === true,
            isActive: record.is_active !== false && record.isActive !== false,
            optionValues: normalizedOptionValues,
            metadata,
            mediaItems: attachments,
            defaultMediaId,
            defaultMediaUrl,
            prices: priceDrafts,
            taxRateId: variantTaxRateId,
            customFieldsetCode:
              typeof record.custom_fieldset_code === 'string'
                ? record.custom_fieldset_code
                : typeof record.customFieldsetCode === 'string'
                  ? record.customFieldsetCode
                  : null,
            updatedAt:
              typeof record.updatedAt === 'string'
                ? record.updatedAt
                : typeof record.updated_at === 'string'
                  ? record.updated_at
                  : null,
            ...customDefaults,
            ...pickEnrichmentNamespaces(record),
          })
        }
      } catch (err) {
        logger.error('catalog.variants.load.failed', { err })
        if (!cancelled) {
          const message = err instanceof Error && err.message ? err.message : t('catalog.variants.form.errors.load', 'Failed to load variant.')
          setError(message)
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    load()
    return () => { cancelled = true }
  }, [variantId, isCreateSentinel, t, currentProductId, priceKinds, priceKindsLoaded])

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
      {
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
      },
      {
        id: 'media',
        column: 1,
        title: t('catalog.variants.form.media', 'Media'),
        component: ({ values, setValue }) => (
          <VariantMediaSection values={values as VariantFormValues} setValue={setValue} showLabel={false} />
        ),
      },
    ]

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
  }, [optionDefinitions, priceKinds, t, taxRates])

  // Publish page-load record context to the AppShell-owned `backend:record:current`
  // mount so the enterprise record_locks widget resolves `catalog.variant` + id
  // explicitly. Skipped on the create-delegation path (no record to lock).
  useSetCurrentRecordInjectionContext(
    buildRecordInjectionContext({
      resourceKind: 'catalog.variant',
      resourceId: isCreateSentinel ? null : variantId,
      updatedAt: savedVariantVersion ?? initialValues?.updatedAt ?? null,
      data: initialValues as Record<string, unknown> | null,
      path: pathname,
    }),
  )

  if (isCreateSentinel) {
    if (!productId) {
      return (
        <Page>
          <PageBody>
            <div className="rounded border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
              {t('catalog.variants.form.errors.productMissing', 'Product identifier is missing.')}
            </div>
          </PageBody>
        </Page>
      )
    }
    return <CreateVariantPage params={{ productId }} />
  }

  if (!variantId || !currentProductId) {
    return (
      <Page>
        <PageBody>
          <div className="rounded border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
            {t('catalog.variants.form.errors.variantMissing', 'Variant identifier is missing.')}
          </div>
        </PageBody>
      </Page>
    )
  }

  const formTitle = productTitle
    ? t('catalog.variants.form.editTitleFor', 'Edit variant • {{title}}').replace('{{title}}', productTitle)
    : t('catalog.variants.form.editTitle', 'Edit variant')
  const productVariantsHref = `/backend/catalog/products/${currentProductId}#variants`

  // When the variant was deleted (e.g. concurrently in another tab) the GET
  // returns no record. Render a dedicated not-found state with a recovery link
  // instead of an empty CrudForm that throws runtime errors (#2055 QA).
  if (isNotFound) {
    return (
      <Page>
        <PageBody>
          <RecordNotFoundState
            label={t('catalog.variants.form.errors.notFound', 'Variant not found.')}
            backHref={productVariantsHref}
            backLabel={t('catalog.variants.form.actions.backToProduct', 'Back to product variants')}
          />
        </PageBody>
      </Page>
    )
  }

  if (error && !loading) {
    return (
      <Page>
        <PageBody>
          <ErrorMessage label={error} />
        </PageBody>
      </Page>
    )
  }

  return (
    <Page>
      <PageBody>
        <CrudForm<VariantFormValues>
          readOnly={Boolean(lookupLoading || lookupError)}
          contentHeader={lookupError ? <ErrorMessage label={t('catalog.commercialLookups.error')} /> : undefined}
          title={formTitle}
          titleHeadingLevel={1}
          backHref={productVariantsHref}
          versionHistory={{ resourceKind: 'catalog.variant', resourceId: variantId ? String(variantId) : '' }}
          extraActions={(
            <SendObjectMessageDialog
              object={{
                entityModule: 'catalog',
                entityType: 'variant',
                entityId: variantId,
                previewData: {
                  title:
                    (typeof initialValues?.name === 'string' && initialValues.name.trim().length
                      ? initialValues.name
                      : variantId),
                  metadata: {
                    [t('catalog.variants.form.skuLabel')]:
                      (typeof initialValues?.sku === 'string' && initialValues.sku.trim().length
                        ? initialValues.sku
                        : '-'),
                    [t('catalog.variants.form.pricesLabel')]:
                      resolveVariantPriceLabel(initialValues?.prices) ?? '-',
                  },
                },
              }}
              viewHref={`/backend/catalog/products/${currentProductId}/variants/${variantId}`}
            />
          )}
          fields={[]}
          groups={groups}
          entityId={E.catalog.catalog_product_variant}
          customFieldsetBindings={{ [E.catalog.catalog_product_variant]: { valueKey: 'customFieldsetCode' } }}
          initialValues={initialValues ?? undefined}
          optimisticLockUpdatedAt={savedVariantVersion}
          isLoading={loading || lookupLoading}
          loadingMessage={lookupLoading ? t('catalog.commercialLookups.loading') : t('catalog.variants.form.loading', 'Loading variant...')}
          submitLabel={t('catalog.variants.form.save', 'Save changes')}
          cancelHref={productVariantsHref}
          onSubmit={async (values) => {
            const name = values.name?.trim()
            if (!name) {
              const message = t('catalog.variants.form.errors.nameRequired', 'Provide the variant name.')
              throw createCrudFormError(message, { name: message })
            }
            const skuUnchanged = isUnchangedCatalogSku(values.sku, initialValues?.sku)
            if (!skuUnchanged) {
              const skuError = validateVariantSkuInput(values.sku)
              if (skuError) {
                const message = resolveVariantSkuErrorMessage(skuError, t)
                throw createCrudFormError(message, { sku: message })
              }
            }
            const invalidPriceKinds = findInvalidVariantPriceKinds(priceKinds, values.prices)
            if (invalidPriceKinds.length) {
              const message = t('catalog.variants.form.errors.invalidPrice', 'Provide a valid non-negative price.')
              throw createCrudFormError(message, { prices: message })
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
              id: variantId,
              productId: currentProductId,
              name,
              ...buildVariantSkuUpdateField(values.sku, initialValues?.sku),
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
              ...(taxRatesPath ? { taxRateId: resolvedTaxRateId, taxRate: resolvedTaxRateValue } : {}),
            }
            const customFields = collectCustomFieldValues(values)
            if (Object.keys(customFields).length) payload.customFields = customFields

            if (priceBatchNeedsReload.current) {
              const message = t('catalog.prices.batch.reloadBeforeRetry')
              throw createCrudFormError(message, { prices: message })
            }
            const pricePayloads = buildVariantPricePayloads({
              priceKinds,
              priceDrafts: values.prices ?? {},
              productId: currentProductId,
              variantId,
              taxRates,
              taxRateId: values.taxRateId,
              productTaxRateId,
              productTaxRate,
            })
            const { upserts, deletes } = planVariantPriceBatch(
              priceKinds,
              pricePayloads,
              initialValues?.prices ?? {},
              savedPrices.current,
              () => {
                const message = t('catalog.prices.batch.reloadBeforeRetry')
                throw createCrudFormError(message, { prices: message })
              },
            )
            const updatedVariant = await updateCrud('catalog/variants', payload)
            const nextVariantVersion = updatedVariant?.response?.headers?.get(OPTIMISTIC_LOCK_RESPONSE_HEADER_NAME)
            if (nextVariantVersion) setSavedVariantVersion(nextVariantVersion)

            const failures = await savePriceBatch(
              { upserts: upserts.map(({ entry }) => entry), deletes: deletes.map(({ entry }) => entry) },
              t,
              (result) => {
                if (!result.ok) return
                if (result.action === 'delete') {
                  const { kindId } = deletes[result.index]
                  savedPrices.current.set(kindId, { id: null, updatedAt: null, fingerprint: null })
                } else {
                  const { kindId, fingerprint } = upserts[result.index]
                  savedPrices.current.set(kindId, { id: result.id, updatedAt: result.updatedAt, fingerprint })
                }
              },
            ).catch((error: unknown) => {
              if (error instanceof Error && 'status' in error && typeof error.status === 'number'
                && error.status >= 400 && error.status < 500) throw error
              priceBatchNeedsReload.current = true
              const message = t('catalog.prices.batch.reloadBeforeRetry')
              throw createCrudFormError(message, { prices: message })
            })
            if (failures.length) throw createPriceBatchFormError(failures, t)
            flash(t('catalog.variants.form.updated', 'Variant updated.'), 'success')
            router.push(productVariantsHref)
          }}
          onDelete={async () => {
            try {
              await deleteCrud('catalog/variants', variantId!, {
                errorMessage: t('catalog.variants.form.deleteError', 'Failed to delete variant.'),
              })
            } catch (err) {
              handleVariantDeleteError(err, t)
              throw err
            }
            flash(t('catalog.variants.form.deleted', 'Variant deleted.'), 'success')
            router.push(productVariantsHref)
          }}
          deleteRedirect={productVariantsHref}
        />
      </PageBody>
    </Page>
  )
}

function reconcileOptionValues(
  optionValues: Record<string, string>,
  optionDefinitions: OptionDefinition[],
): Record<string, string> {
  if (!optionValues || !optionDefinitions.length) {
    return optionValues ?? {}
  }
  const remaining = new Map(Object.entries(optionValues))
  const normalized: Record<string, string> = {}

  for (const option of optionDefinitions) {
    const code = option.code?.trim()
    if (!code) continue
    if (remaining.has(code)) {
      const value = remaining.get(code)
      if (value !== undefined) {
        normalized[code] = value
      }
      remaining.delete(code)
      continue
    }
    const matchKey = findOptionKeyByValue(remaining, option.values)
    if (matchKey) {
      const value = remaining.get(matchKey)
      if (value !== undefined) {
        normalized[code] = value
      }
      remaining.delete(matchKey)
    }
  }

  remaining.forEach((value, key) => {
    if (normalized[key] === undefined) {
      normalized[key] = value
    }
  })

  return normalized
}

function findOptionKeyByValue(
  candidates: Map<string, string>,
  optionValues: { id: string; label: string }[],
): string | null {
  if (!optionValues.length) return null
  const matches: string[] = []
  candidates.forEach((value, key) => {
    if (optionValues.some((entry) => entry.label === value)) {
      matches.push(key)
    }
  })
  return matches.length === 1 ? matches[0] : null
}

async function fetchVariantAttachments(variantId: string): Promise<ProductMediaItem[]> {
  try {
    const res = await apiCall<AttachmentListResponse>(
      `/api/attachments?entityId=${encodeURIComponent(E.catalog.catalog_product_variant)}&recordId=${encodeURIComponent(variantId)}`,
    )
    if (!res.ok) return []
    return Array.isArray(res.result?.items) ? res.result?.items ?? [] : []
  } catch (err) {
    logger.error('catalog.variants.attachments.load', { err })
    return []
  }
}

async function loadVariantPrices(variantId: string, priceKinds: PriceKindSummary[]): Promise<Record<string, VariantPriceDraft>> {
  const kindDisplayModes = new Map(priceKinds.map((k) => [k.id, k.displayMode]))
  const allItems: Array<Record<string, unknown>> = []
  const pageSize = 100
  let page = 1
  try {
    while (true) {
      const res = await apiCall<PriceListResponse>(
        `/api/catalog/prices?variantId=${encodeURIComponent(variantId)}&page=${page}&pageSize=${pageSize}`,
      )
      if (!res.ok) break
      const items = Array.isArray(res.result?.items) ? res.result?.items : []
      for (const item of items) allItems.push(item as Record<string, unknown>)
      if (items.length < pageSize) break
      page += 1
    }
  } catch (err) {
    logger.error('catalog.variants.prices.load', { err })
  }
  return selectPublicVariantPriceDrafts(allItems, kindDisplayModes)
}

type SavedVariantPrice = {
  id: string | null
  updatedAt: string | null
  fingerprint: string | null
}

function planVariantPriceBatch(
  priceKinds: PriceKindSummary[],
  payloads: Map<string, Record<string, unknown>>,
  initialPrices: Record<string, VariantPriceDraft>,
  savedPrices: Map<string, SavedVariantPrice>,
  requireVersion: () => never,
) {
  const upserts: Array<{ kindId: string; fingerprint: string; entry: Record<string, unknown> }> = []
  const deletes: Array<{ kindId: string; entry: { id: string; expectedUpdatedAt: string } }> = []
  for (const { id: kindId } of priceKinds) {
    const saved = savedPrices.get(kindId)
    const id = saved ? saved.id : initialPrices[kindId]?.priceId
    const version = saved ? saved.updatedAt : initialPrices[kindId]?.updatedAt
    const payload = payloads.get(kindId)
    if (!payload) {
      if (id) deletes.push({ kindId, entry: { id, expectedUpdatedAt: version || requireVersion() } })
      continue
    }

    const fingerprint = JSON.stringify(payload)
    if (fingerprint === saved?.fingerprint) continue
    const entry = id ? { ...payload, id, expectedUpdatedAt: version || requireVersion(), announce: false } : payload
    upserts.push({ kindId, fingerprint, entry })
  }
  return { upserts, deletes }
}
