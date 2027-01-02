"use client";

import { useCatalogCommercialLookups } from "@open-mercato/core/modules/catalog/components/useCatalogCommercialLookups";
import { ErrorMessage } from "@open-mercato/ui/backend/detail";
import { InboxActionHandoff, type InboxFormDraft } from "@open-mercato/core/helpers/inbox/InboxActionHandoff";
import * as React from "react";
import { extensionPoints } from "@open-mercato/core/modules/catalog/extension-points";
import { useRouter } from "next/navigation";
import { Page, PageBody } from "@open-mercato/ui/backend/Page";
import {
  CrudForm,
  type CrudFormGroup,
  type CrudFormGroupComponentProps,
} from "@open-mercato/ui/backend/CrudForm";
import { createCrud } from "@open-mercato/ui/backend/utils/crud";
import { createCrudFormError } from "@open-mercato/ui/backend/utils/serverErrors";
import { flash } from "@open-mercato/ui/backend/FlashMessages";
import { createPriceBatchFormError, savePriceBatch } from "@open-mercato/core/modules/catalog/components/prices/savePriceBatch";
import { TagsInput } from "@open-mercato/ui/backend/inputs/TagsInput";
import MarkdownField from "@open-mercato/ui/backend/inputs/MarkdownField";
import { Button } from "@open-mercato/ui/primitives/button";
import { Input } from "@open-mercato/ui/primitives/input";
import { Label } from "@open-mercato/ui/primitives/label";
import { RadioGroup, Radio } from "@open-mercato/ui/primitives/radio";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@open-mercato/ui/primitives/select";
import { cn } from "@open-mercato/shared/lib/utils";
import {
  Plus,
  Trash2,
  FileText,
  AlignLeft,
  ChevronLeft,
  ChevronRight,
  AlertCircle,
  Settings,
} from "lucide-react";
import {
  apiCall,
  readApiResultOrThrow,
} from "@open-mercato/ui/backend/utils/apiCall";
import { useT, useLocale } from "@open-mercato/shared/lib/i18n/context";
import { E } from "#generated/entities.ids.generated";
import {
  ProductMediaManager,
  type ProductMediaItem,
} from "@open-mercato/core/modules/catalog/components/products/ProductMediaManager";
import { ProductCategorizeSection } from "@open-mercato/core/modules/catalog/components/products/ProductCategorizeSection";
import { VariantPriceInput } from "@open-mercato/core/modules/catalog/components/products/VariantPriceInput";
import {
  resolveVariantSkuErrorMessage,
  validateVariantSkuInput,
} from "@open-mercato/core/modules/catalog/components/products/variantForm";
import {
  PRODUCT_FORM_STEPS,
  type PriceKindSummary,
  type PriceKindApiPayload,
  type TaxRateSummary,
  type ProductOptionInput,
  type VariantPriceValue,
  type VariantDraft,
  type ProductFormValues,
  type ProductUnitConversionDraft,
  type ProductUnitRoundingMode,
  buildLocaleAwareProductFormSchema,
  createInitialProductFormValues,
  createVariantDraft,
  buildOptionValuesKey,
  haveSameOptionValues,
  normalizePriceKindSummary,
  formatTaxRateLabel,
  slugify,
  createLocalId,
  buildOptionSchemaDefinition,
  buildVariantCombinations,
  normalizeProductDimensions,
  normalizeProductWeight,
  sanitizeProductDimensions,
  sanitizeProductWeight,
  updateDimensionValue,
  updateWeightValue,
  isConfigurableProductType,
  buildComplianceProductPayload,
} from "@open-mercato/core/modules/catalog/components/products/productForm";
import { CATALOG_PRODUCT_TYPES } from "@open-mercato/core/modules/catalog/data/types";
import {
  buildAttachmentImageUrl,
  slugifyAttachmentFileName,
} from "@open-mercato/core/modules/attachments/lib/imageUrls";
import { ProductUomSection } from "@open-mercato/core/modules/catalog/components/products/ProductUomSection";
import { ProductComplianceSection } from "@open-mercato/core/modules/catalog/components/products/ProductComplianceSection";
import {
  canonicalizeUnitCode,
  isValidReferenceUnitCode,
} from "@open-mercato/core/modules/catalog/lib/unitCodes";
import { validateCatalogPriceAmountInput } from "@open-mercato/core/modules/catalog/lib/priceValidation";
import {
  toTrimmedOrNull,
  parseNumericInput,
  toPositiveNumberOrNull,
  toIntegerInRangeOrDefault,
  normalizeProductConversionInputs,
  type ProductUnitConversionInput,
} from "@open-mercato/core/modules/catalog/components/products/productFormUtils";
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { transferDraftMedia } from "@open-mercato/core/modules/catalog/components/products/mediaTransfer";

const logger = createLogger('catalog')

type VariantPriceRequest = {
  variantDraftId: string;
  priceKindId: string;
  currencyCode: string;
  amount: string;
  displayMode: PriceKindSummary["displayMode"];
  taxRateId: string | null;
  taxRateValue: number | null;
};

type ProductFormStep = (typeof PRODUCT_FORM_STEPS)[number];

const TRUE_BOOLEAN_VALUES = new Set(["true", "1", "yes", "y", "t"]);

const matchField = (fieldId: string) => (value: string) =>
  value === fieldId ||
  value.startsWith(`${fieldId}.`) ||
  value.startsWith(`${fieldId}[`);
const matchPrefix = (prefix: string) => (value: string) =>
  value.startsWith(prefix);

const STEP_FIELD_MATCHERS: Record<
  ProductFormStep,
  ((value: string) => boolean)[]
> = {
  general: [
    matchField("title"),
    matchField("sku"),
    matchField("productType"),
    matchField("description"),
    matchField("mediaItems"),
    matchField("mediaDraftId"),
    matchPrefix("defaultMedia"),
    matchPrefix("dimensions"),
    matchPrefix("weight"),
  ],
  organize: [
    matchField("categoryIds"),
    matchField("channelIds"),
    matchField("tags"),
  ],
  uom: [
    matchField("defaultUnit"),
    matchField("defaultSalesUnit"),
    matchField("defaultSalesUnitQuantity"),
    matchField("uomRoundingScale"),
    matchField("uomRoundingMode"),
    matchField("unitPriceEnabled"),
    matchField("unitPriceReferenceUnit"),
    matchField("unitPriceBaseQuantity"),
    matchPrefix("unitConversions"),
  ],
  compliance: [
    matchField("countryOfOriginCode"),
    matchField("pkwiuCode"),
    matchField("cnCode"),
    matchField("hsCode"),
    matchField("taxClassificationCode"),
    matchField("gtuCodes"),
    matchField("ageMin"),
    matchField("isExciseGood"),
    matchField("exciseCategory"),
    matchField("requiresPrescription"),
    matchPrefix("hazmat"),
    matchField("unNumber"),
    matchField("containsLithiumBattery"),
    matchField("launchAt"),
    matchField("endOfLifeAt"),
    matchField("availableFrom"),
    matchField("availableUntil"),
    matchField("minOrderQty"),
    matchField("maxOrderQty"),
    matchField("orderQtyIncrement"),
    matchField("requiresShipping"),
    matchField("isQuoteOnly"),
    matchField("omnibusExempt"),
    matchField("firstListedAt"),
    matchField("seoTitle"),
    matchField("seoDescription"),
    matchField("canonicalUrl"),
  ],
  variants: [
    matchField("hasVariants"),
    matchPrefix("options"),
    matchPrefix("variants"),
  ],
};

function resolveStepForField(fieldId: string): ProductFormStep | null {
  const normalized = fieldId?.trim();
  if (!normalized) return null;
  for (const step of PRODUCT_FORM_STEPS) {
    const matchers = STEP_FIELD_MATCHERS[step];
    if (matchers.some((matcher) => matcher(normalized))) return step;
  }
  return null;
}

function resolveBooleanFlag(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (!normalized) return false;
    if (TRUE_BOOLEAN_VALUES.has(normalized)) return true;
    if (["false", "0", "no", "n", "f"].includes(normalized)) return false;
  }
  if (typeof value === "number") return value !== 0;
  return false;
}


type VariantPriceEdits = Map<string, Map<string, string>>;

function applyVariantPriceEdits(variants: VariantDraft[], edits: VariantPriceEdits): VariantDraft[] {
  if (!edits.size) return variants;

  return variants.map((variant) => {
    const variantEdits = edits.get(variant.id);
    if (!variantEdits) return variant;

    const prices = { ...variant.prices };
    for (const [priceKindId, amount] of variantEdits) {
      if (amount === "") delete prices[priceKindId];
      else prices[priceKindId] = { amount };
    }
    return { ...variant, prices };
  });
}

export default function CreateCatalogProductPage() {
  return (
    <InboxActionHandoff kind="product">
      {(draft) => <CreateProduct inboxDraft={draft} />}
    </InboxActionHandoff>
  );
}

function CreateProduct({ inboxDraft }: { inboxDraft: InboxFormDraft | null }) {
  const t = useT();
  const { taxRatesPath, loading: lookupLoading, error: lookupError } = useCatalogCommercialLookups();
  const locale = useLocale();
  const productFormTypedSchema = React.useMemo(
    () => buildLocaleAwareProductFormSchema(locale),
    [locale],
  );
  const router = useRouter();

  const initialValuesRef = React.useRef<ProductFormValues | null>(null);
  const variantPriceEditsRef = React.useRef<VariantPriceEdits>(new Map());
  const mediaUploadingRef = React.useRef(false);
  const handleMediaUploadingChange = React.useCallback((isUploading: boolean) => {
    mediaUploadingRef.current = isUploading;
  }, []);
  const defaultVariantTitle = t(
    "catalog.products.create.variants.default",
    "Default variant",
  );
  if (!initialValuesRef.current) {
    const initial = createInitialProductFormValues({ defaultVariantTitle });
    if (inboxDraft?.payload) {
      const p = inboxDraft.payload;
      if (typeof p.title === "string" && p.title.trim()) initial.title = p.title.trim();
      if (typeof p.sku === "string" && p.sku.trim()) initial.sku = p.sku.trim();
      if (typeof p.description === "string" && p.description.trim()) initial.description = p.description.trim();
    }
    initialValuesRef.current = initial;
  }
  const [priceKinds, setPriceKinds] = React.useState<PriceKindSummary[]>([]);
  const [taxRates, setTaxRates] = React.useState<TaxRateSummary[]>([]);
  React.useEffect(() => {
    const loadPriceKinds = async () => {
      try {
        const payload = await readApiResultOrThrow<{
          items?: PriceKindApiPayload[];
        }>("/api/catalog/price-kinds?pageSize=100", undefined, {
          errorMessage: t(
            "catalog.priceKinds.errors.load",
            "Failed to load price kinds.",
          ),
        });
        const items = Array.isArray(payload.items) ? payload.items : [];
        setPriceKinds(
          items
            .map((item) => normalizePriceKindSummary(item))
            .filter((item): item is PriceKindSummary => item !== null),
        );
      } catch (err) {
        logger.error('catalog.price-kinds.fetch failed', { err });
        setPriceKinds([]);
      }
    };
    loadPriceKinds().catch(() => {});
  }, [t]);

  React.useEffect(() => {
    if (!taxRatesPath) return;
    const loadTaxRates = async () => {
      try {
        const payload = await readApiResultOrThrow<{
          items?: Array<Record<string, unknown>>;
        }>(`${taxRatesPath}?pageSize=100`, undefined, {
          errorMessage: t(
            "catalog.products.create.taxRates.error",
            "Failed to load tax rates.",
          ),
          fallback: { items: [] },
        });
        const items = Array.isArray(payload.items) ? payload.items : [];
        setTaxRates(
          items.map((item) => {
            const rawRate =
              typeof item.rate === "number"
                ? item.rate
                : Number(item.rate ?? Number.NaN);
            return {
              id: String(item.id),
              name:
                typeof item.name === "string" && item.name.trim().length
                  ? item.name
                  : t(
                      "catalog.products.create.taxRates.unnamed",
                      "Untitled tax rate",
                    ),
              code:
                typeof item.code === "string" && item.code.trim().length
                  ? item.code
                  : null,
              rate: Number.isFinite(rawRate) ? rawRate : null,
              isDefault: resolveBooleanFlag(
                typeof item.isDefault !== "undefined"
                  ? item.isDefault
                  : item.is_default,
              ),
            };
          }),
        );
      } catch (err) {
        logger.error('catalog.tax-rates.fetch failed', { err });
        reportTelemetryError(err, { module: 'catalog', code: 'catalog.tax_rates_fetch_failed' })
        setTaxRates([]);
      }
    };
    loadTaxRates().catch(() => {});
  }, [t, taxRatesPath]);

  const groups = React.useMemo<CrudFormGroup[]>(
    () => [
      {
        id: "builder",
        column: 1,
        component: ({
          values,
          setValue,
          errors,
          requiredFieldIds,
        }: CrudFormGroupComponentProps) => (
          <ProductBuilder
            values={values as ProductFormValues}
            setValue={setValue}
            errors={errors}
            priceKinds={priceKinds}
            variantPriceEditsRef={variantPriceEditsRef}
            taxRates={taxRates}
            requiredFieldIds={requiredFieldIds}
            onMediaUploadingChange={handleMediaUploadingChange}
          />
        ),
      },
      {
        id: "product-meta",
        column: 2,
        title: t("catalog.products.create.meta.title", "Product meta"),
        description: t(
          "catalog.products.create.meta.description",
          "Manage subtitle and handle for storefronts.",
        ),
        component: ({
          values,
          setValue,
          errors,
        }: CrudFormGroupComponentProps) => (
          <ProductMetaSection
            values={values as ProductFormValues}
            setValue={setValue}
            errors={errors}
            taxRates={taxRates}
          />
        ),
      },
    ],
    [handleMediaUploadingChange, priceKinds, taxRates, t],
  );

  return (
    <Page>
      <PageBody>
        <CrudForm<ProductFormValues>
          isLoading={lookupLoading}
          loadingMessage={t("catalog.commercialLookups.loading")}
          readOnly={Boolean(lookupLoading || lookupError)}
          contentHeader={lookupError ? <ErrorMessage label={t("catalog.commercialLookups.error")} /> : undefined}
          title={t("catalog.products.create.title", "Create product")}
          titleHeadingLevel={1}
          backHref="/backend/catalog/products"
          fields={[]}
          groups={groups}
          entityId={E.catalog.catalog_product}
          injectionSpotId={extensionPoints.hosts.productForm.spotId}
          initialValues={
            initialValuesRef.current ??
            createInitialProductFormValues({ defaultVariantTitle })
          }
          schema={productFormTypedSchema}
          submitLabel={t("catalog.products.create.submit", "Create")}
          cancelHref="/backend/catalog/products"
          onSubmit={async (formValues) => {
            if (mediaUploadingRef.current) {
              throw createCrudFormError(
                t("catalog.products.media.uploading", "Uploading…"),
              );
            }
            const title = formValues.title?.trim();
            if (!title) {
              throw createCrudFormError(
                t(
                  "catalog.products.create.errors.title",
                  "Provide a product title.",
                ),
                {
                  title: t(
                    "catalog.products.create.errors.title",
                    "Provide a product title.",
                  ),
                },
              );
            }
            const handle = formValues.handle?.trim() || undefined;
            const description = formValues.description?.trim() || undefined;
            const defaultMediaId =
              typeof formValues.defaultMediaId === "string" &&
              formValues.defaultMediaId.trim().length
                ? formValues.defaultMediaId
                : null;
            const mediaItems = Array.isArray(formValues.mediaItems)
              ? formValues.mediaItems
              : [];
            const mediaDraftId =
              typeof formValues.mediaDraftId === "string"
                ? formValues.mediaDraftId
                : "";
            const defaultMediaEntry = defaultMediaId
              ? mediaItems.find((item) => item.id === defaultMediaId)
              : null;
            const defaultMediaUrl = defaultMediaEntry
              ? buildAttachmentImageUrl(defaultMediaEntry.id, {
                  slug: slugifyAttachmentFileName(defaultMediaEntry.fileName),
                })
              : null;
            const optionSchemaDefinition = buildOptionSchemaDefinition(
              formValues.options,
              title,
            );
            const dimensions = sanitizeProductDimensions(
              formValues.dimensions ?? null,
            );
            const weight = sanitizeProductWeight(formValues.weight ?? null);
            const resolveTaxRateValue = (taxRateId?: string | null) => {
              if (!taxRateId) return null;
              const match = taxRates.find((rate) => rate.id === taxRateId);
              return typeof match?.rate === "number" ? match.rate : null;
            };
            const productLevelTaxRateId = formValues.taxRateId ?? null;
            const productTaxRate = resolveTaxRateValue(productLevelTaxRateId);
            const resolveVariantTax = (variant: VariantDraft) => {
              const resolvedVariantTaxRateId =
                variant.taxRateId ?? productLevelTaxRateId;
              const resolvedVariantTaxRate =
                resolveTaxRateValue(resolvedVariantTaxRateId) ??
                (resolvedVariantTaxRateId ? null : (productTaxRate ?? null));
              return { resolvedVariantTaxRateId, resolvedVariantTaxRate };
            };
            const defaultUnit = canonicalizeUnitCode(formValues.defaultUnit);
            const defaultSalesUnit = canonicalizeUnitCode(
              formValues.defaultSalesUnit,
            );
            const defaultSalesUnitQuantity =
              toPositiveNumberOrNull(formValues.defaultSalesUnitQuantity) ?? 1;
            const uomRoundingScale = toIntegerInRangeOrDefault(
              formValues.uomRoundingScale,
              0,
              6,
              4,
            );
            const uomRoundingMode: ProductUnitRoundingMode =
              formValues.uomRoundingMode === "down" ||
              formValues.uomRoundingMode === "up"
                ? formValues.uomRoundingMode
                : "half_up";
            const unitPriceEnabled = Boolean(formValues.unitPriceEnabled);
            const unitPriceReferenceUnit = canonicalizeUnitCode(
              formValues.unitPriceReferenceUnit,
            );
            const unitPriceBaseQuantity = toPositiveNumberOrNull(
              formValues.unitPriceBaseQuantity,
            );
            if (defaultSalesUnit && !defaultUnit) {
              const message = t(
                "catalog.products.uom.errors.baseRequired",
                "Base unit is required when default sales unit is set.",
              );
              throw createCrudFormError(message, { defaultSalesUnit: message });
            }
            const conversionInputs = normalizeProductConversionInputs(
              formValues.unitConversions,
              t(
                "catalog.products.uom.errors.duplicateConversion",
                "Duplicate conversion unit is not allowed.",
              ),
            );
            if (conversionInputs.length && !defaultUnit) {
              const message = t(
                "catalog.products.uom.errors.baseRequiredForConversions",
                "Base unit is required when conversions are configured.",
              );
              throw createCrudFormError(message, { defaultUnit: message });
            }
            const defaultUnitKey = defaultUnit?.toLowerCase() ?? null;
            const defaultSalesUnitKey = defaultSalesUnit?.toLowerCase() ?? null;
            if (
              defaultUnitKey &&
              defaultSalesUnitKey &&
              defaultSalesUnitKey !== defaultUnitKey
            ) {
              const hasDefaultSalesConversion = conversionInputs.some(
                (entry) =>
                  entry.isActive &&
                  entry.unitCode.toLowerCase() === defaultSalesUnitKey,
              );
              if (!hasDefaultSalesConversion) {
                const message = t(
                  "catalog.products.uom.errors.defaultSalesConversionRequired",
                  "Active conversion for default sales unit is required when it differs from base unit.",
                );
                throw createCrudFormError(message, {
                  defaultSalesUnit: message,
                  unitConversions: message,
                });
              }
            }
            if (unitPriceEnabled) {
              if (
                !unitPriceReferenceUnit ||
                !isValidReferenceUnitCode(unitPriceReferenceUnit)
              ) {
                const message = t(
                  "catalog.products.unitPrice.errors.referenceUnit",
                  "Reference unit is required when unit price display is enabled.",
                );
                throw createCrudFormError(message, {
                  unitPriceReferenceUnit: message,
                });
              }
              if (unitPriceBaseQuantity === null) {
                const message = t(
                  "catalog.products.unitPrice.errors.baseQuantity",
                  "Base quantity is required when unit price display is enabled.",
                );
                throw createCrudFormError(message, {
                  unitPriceBaseQuantity: message,
                });
              }
            }
            const productPayload: Record<string, unknown> = {
              title,
              subtitle: formValues.subtitle?.trim() || undefined,
              description,
              handle,
              sku: formValues.sku?.trim() || undefined,
              productType: formValues.productType || "simple",
              taxRateId: formValues.taxRateId ?? null,
              taxRate: productTaxRate ?? null,
              isConfigurable: isConfigurableProductType(
                formValues.productType || "simple",
              ),
              defaultMediaId: defaultMediaId ?? undefined,
              defaultMediaUrl: defaultMediaUrl ?? undefined,
              dimensions,
              weightValue: weight?.value ?? null,
              weightUnit: weight?.unit ?? null,
              defaultUnit: defaultUnit ?? null,
              defaultSalesUnit: defaultSalesUnit ?? defaultUnit ?? null,
              defaultSalesUnitQuantity,
              uomRoundingScale,
              uomRoundingMode,
              unitPriceEnabled,
              unitPriceReferenceUnit: unitPriceEnabled
                ? unitPriceReferenceUnit
                : undefined,
              unitPriceBaseQuantity: unitPriceEnabled
                ? unitPriceBaseQuantity
                : undefined,
              ...buildComplianceProductPayload(formValues, initialValuesRef.current?.firstListedAt),
            };
            if (optionSchemaDefinition) {
              productPayload.optionSchema = optionSchemaDefinition;
            }
            const categoryIds = Array.isArray(formValues.categoryIds)
              ? formValues.categoryIds
                  .map((id) => (typeof id === "string" ? id.trim() : ""))
                  .filter((id) => id.length)
              : [];
            if (categoryIds.length) {
              productPayload.categoryIds = Array.from(new Set(categoryIds));
            }
            const tags = Array.isArray(formValues.tags)
              ? Array.from(
                  new Set(
                    formValues.tags
                      .map((tag) => (typeof tag === "string" ? tag.trim() : ""))
                      .filter((tag) => tag.length),
                  ),
                )
              : [];
            if (tags.length) {
              productPayload.tags = tags;
            }
            const channelIds = Array.isArray(formValues.channelIds)
              ? formValues.channelIds
                  .map((id) => (typeof id === "string" ? id.trim() : ""))
                  .filter((id) => id.length)
              : [];
            if (channelIds.length) {
              productPayload.offers = channelIds.map((channelId) => ({
                channelId,
                title,
                description,
                defaultMediaId: defaultMediaId ?? undefined,
                defaultMediaUrl: defaultMediaUrl ?? undefined,
              }));
            }

            const variantDrafts = applyVariantPriceEdits(
              Array.isArray(formValues.variants) && formValues.variants.length
                ? formValues.variants
                : [
                    createVariantDraft(formValues.taxRateId ?? null, {
                      title: defaultVariantTitle,
                      isDefault: true,
                    }),
                  ],
              variantPriceEditsRef.current,
            );
            const variantSkuErrors: Record<string, string> = {};
            variantDrafts.forEach((variant, index) => {
              const skuError = validateVariantSkuInput(variant.sku);
              if (skuError) {
                variantSkuErrors[`variants.${index}.sku`] =
                  resolveVariantSkuErrorMessage(skuError, t);
              }
            });
            if (Object.keys(variantSkuErrors).length) {
              const firstMessage = Object.values(variantSkuErrors)[0];
              throw createCrudFormError(firstMessage, variantSkuErrors);
            }
            const priceRequests: VariantPriceRequest[] = [];
            for (const variant of variantDrafts) {
              const { resolvedVariantTaxRateId, resolvedVariantTaxRate } =
                resolveVariantTax(variant);
              for (const priceKind of priceKinds) {
                const value = variant.prices?.[priceKind.id]?.amount?.trim();
                if (!value) continue;
                const amountValidation = validateCatalogPriceAmountInput(
                  value.replace(",", "."),
                );
                if (!amountValidation.ok) {
                  throw createCrudFormError(
                    amountValidation.reason === "negative"
                      ? t(
                          "catalog.products.create.errors.priceNonNegative",
                          "Prices must be zero or greater.",
                        )
                      : t(
                          "catalog.variants.form.errors.invalidPrice",
                          "Provide a valid non-negative price.",
                        ),
                  );
                }
                const exactAmount = amountValidation.exact;
                const currencyCode =
                  typeof priceKind.currencyCode === "string" &&
                  priceKind.currencyCode.trim().length
                    ? priceKind.currencyCode.trim().toUpperCase()
                    : "";
                if (!currencyCode) {
                  throw createCrudFormError(
                    t(
                      "catalog.products.create.errors.currency",
                      "Provide a currency for all price kinds.",
                    ),
                    {},
                  );
                }
                priceRequests.push({
                  variantDraftId: variant.id,
                  priceKindId: priceKind.id,
                  currencyCode,
                  amount: exactAmount,
                  displayMode: priceKind.displayMode,
                  taxRateId: resolvedVariantTaxRateId ?? null,
                  taxRateValue: resolvedVariantTaxRate ?? null,
                });
              }
            }

            await inboxDraft?.beforeCreate();
            const cleanupState: {
              productId: string | null;
              variantIds: string[];
            } = { productId: null, variantIds: [] };
            try {
              const { result: created } = await createCrud<{ id?: string }>(
                "catalog/products",
                productPayload,
              );
              const productId = created?.id;
              if (!productId) {
                throw createCrudFormError(
                  t(
                    "catalog.products.create.errors.id",
                    "Product id missing after create.",
                  ),
                );
              }
              cleanupState.productId = productId;

              for (const conversion of conversionInputs) {
                await createCrud("catalog/product-unit-conversions", {
                  productId,
                  unitCode: conversion.unitCode,
                  toBaseFactor: conversion.toBaseFactor,
                  sortOrder: conversion.sortOrder,
                  isActive: conversion.isActive,
                });
              }

              const variantIdMap: Record<string, string> = {};
              for (const variant of variantDrafts) {
                const { resolvedVariantTaxRateId, resolvedVariantTaxRate } =
                  resolveVariantTax(variant);
                const variantPayload: Record<string, unknown> = {
                  productId,
                  name:
                    variant.title?.trim() ||
                    Object.values(variant.optionValues).join(" / ") ||
                    t("catalog.products.edit.variantList.defaultTitle", "Variant"),
                  sku: variant.sku?.trim() || undefined,
                  isDefault: Boolean(variant.isDefault),
                  isActive: true,
                  optionValues: Object.keys(variant.optionValues).length
                    ? variant.optionValues
                    : undefined,
                  taxRateId: resolvedVariantTaxRateId ?? null,
                  taxRate: resolvedVariantTaxRate ?? null,
                };
                const { result: variantResult } = await createCrud<{
                  id?: string;
                  variantId?: string;
                }>("catalog/variants", variantPayload);
                const variantId = variantResult?.variantId ?? variantResult?.id;
                if (!variantId) {
                  throw createCrudFormError(
                    t(
                      "catalog.products.create.errors.variant",
                      "Failed to create variant.",
                    ),
                  );
                }
                variantIdMap[variant.id] = variantId;
                cleanupState.variantIds.push(variantId);
              }

              const priceUpserts: Array<Record<string, unknown>> = [];
              for (const draft of priceRequests) {
                const variantId = variantIdMap[draft.variantDraftId];
                if (!variantId) continue;
                const pricePayload: Record<string, unknown> = {
                  productId,
                  variantId,
                  currencyCode: draft.currencyCode,
                  priceKindId: draft.priceKindId,
                };
                if (draft.taxRateId) {
                  pricePayload.taxRateId = draft.taxRateId;
                } else if (
                  typeof draft.taxRateValue === "number" &&
                  Number.isFinite(draft.taxRateValue)
                ) {
                  pricePayload.taxRate = draft.taxRateValue;
                }
                if (draft.displayMode === "including-tax") {
                  pricePayload.unitPriceGross = draft.amount;
                } else {
                  pricePayload.unitPriceNet = draft.amount;
                }
                priceUpserts.push(pricePayload);
              }
              const priceFailures = await savePriceBatch({ upserts: priceUpserts }, t);
              if (priceFailures.length) throw createPriceBatchFormError(priceFailures, t);

              const mediaTransfer = await transferDraftMedia({
                entityId: E.catalog.catalog_product,
                draftId: mediaDraftId,
                recordId: productId,
                mediaItems,
              });
              if (mediaTransfer.failedCount > 0) {
                logger.error("attachments.transfer.failed", {
                  failed: mediaTransfer.failedCount,
                  requested: mediaTransfer.requestedCount,
                  errors: mediaTransfer.errors,
                });
              }

              // A link failure leaves a complete product. Never run create cleanup or create it again.
              if (inboxDraft && !(await inboxDraft.complete(productId))) return;

              if (mediaTransfer.failedCount > 0) {
                flash(
                  t(
                    "catalog.products.create.mediaTransferIncomplete",
                    "Product created, but {failed} of {total} media files could not be attached.",
                    {
                      failed: mediaTransfer.failedCount,
                      total: mediaTransfer.requestedCount,
                    },
                  ),
                  "warning",
                );
              } else {
                flash(
                  t("catalog.products.create.success", "Product created."),
                  "success",
                );
              }
              if (inboxDraft) {
                router.push(inboxDraft.proposalHref);
              } else {
                router.push(`/backend/catalog/products/${productId}`);
              }
            } catch (err) {
              const rolledBack = await cleanupFailedProduct(
                cleanupState.productId,
                cleanupState.variantIds,
              );
              await inboxDraft?.createFailed(err, rolledBack);
              if (cleanupState.productId && !rolledBack) {
                flash(t("catalog.prices.batch.productCleanupIncomplete"), "warning");
                router.push(`/backend/catalog/products/${cleanupState.productId}#variants`);
                return;
              }
              throw err;
            }
          }}
        />
      </PageBody>
    </Page>
  );
}

async function cleanupFailedProduct(
  productId: string | null,
  variantIds: string[],
): Promise<boolean | undefined> {
  if (!productId && variantIds.length === 0) return;
  if (variantIds.length) {
    const variantDeletes = variantIds.map((variantId) =>
      apiCall(`/api/catalog/variants?id=${encodeURIComponent(variantId)}`, {
        method: "DELETE",
      }).catch(() => null),
    );
    await Promise.allSettled(variantDeletes);
  }
  if (productId) {
    const result = await apiCall(`/api/catalog/products?id=${encodeURIComponent(productId)}`, {
      method: "DELETE",
    }).catch(() => null);
    return result?.ok === true;
  }
}

type ProductBuilderProps = {
  values: ProductFormValues;
  setValue: (id: string, value: unknown) => void;
  errors: Record<string, string>;
  priceKinds: PriceKindSummary[];
  variantPriceEditsRef: React.RefObject<VariantPriceEdits>;
  taxRates: TaxRateSummary[];
  requiredFieldIds?: ReadonlySet<string>;
  onMediaUploadingChange: (isUploading: boolean) => void;
};

type ProductMetaSectionProps = {
  values: ProductFormValues;
  setValue: (id: string, value: unknown) => void;
  errors: Record<string, string>;
  taxRates: TaxRateSummary[];
};

type ProductDimensionsSectionProps = {
  values: ProductFormValues;
  setValue: (id: string, value: unknown) => void;
};

function ProductDimensionsFields({
  values,
  setValue,
}: ProductDimensionsSectionProps) {
  const t = useT();
  const dimensionValues = normalizeProductDimensions(values.dimensions);
  const weightValues = normalizeProductWeight(values.weight);

  return (
    <div className="space-y-4 rounded-lg border p-4">
      <h3 className="text-sm font-semibold">
        {t("catalog.products.edit.dimensions", "Dimensions & weight")}
      </h3>
      <div className="grid gap-4 md:grid-cols-2">
        <div className="space-y-2">
          <Label className="text-xs uppercase text-muted-foreground">
            {t("catalog.products.edit.dimensions.width", "Width")}
          </Label>
          <Input
            type="number"
            value={dimensionValues?.width ?? ""}
            onChange={(event) =>
              setValue(
                "dimensions",
                updateDimensionValue(
                  values.dimensions ?? null,
                  "width",
                  event.target.value,
                ),
              )
            }
            placeholder="0"
          />
        </div>
        <div className="space-y-2">
          <Label className="text-xs uppercase text-muted-foreground">
            {t("catalog.products.edit.dimensions.height", "Height")}
          </Label>
          <Input
            type="number"
            value={dimensionValues?.height ?? ""}
            onChange={(event) =>
              setValue(
                "dimensions",
                updateDimensionValue(
                  values.dimensions ?? null,
                  "height",
                  event.target.value,
                ),
              )
            }
            placeholder="0"
          />
        </div>
        <div className="space-y-2">
          <Label className="text-xs uppercase text-muted-foreground">
            {t("catalog.products.edit.dimensions.depth", "Depth")}
          </Label>
          <Input
            type="number"
            value={dimensionValues?.depth ?? ""}
            onChange={(event) =>
              setValue(
                "dimensions",
                updateDimensionValue(
                  values.dimensions ?? null,
                  "depth",
                  event.target.value,
                ),
              )
            }
            placeholder="0"
          />
        </div>
        <div className="space-y-2">
          <Label className="text-xs uppercase text-muted-foreground">
            {t("catalog.products.edit.dimensions.unit", "Size unit")}
          </Label>
          <Input
            value={dimensionValues?.unit ?? ""}
            onChange={(event) =>
              setValue(
                "dimensions",
                updateDimensionValue(
                  values.dimensions ?? null,
                  "unit",
                  event.target.value,
                ),
              )
            }
            placeholder="cm"
          />
        </div>
        <div className="space-y-2">
          <Label className="text-xs uppercase text-muted-foreground">
            {t("catalog.products.edit.weight.value", "Weight")}
          </Label>
          <Input
            type="number"
            value={weightValues?.value ?? ""}
            onChange={(event) =>
              setValue(
                "weight",
                updateWeightValue(
                  values.weight ?? null,
                  "value",
                  event.target.value,
                ),
              )
            }
            placeholder="0"
          />
        </div>
        <div className="space-y-2">
          <Label className="text-xs uppercase text-muted-foreground">
            {t("catalog.products.edit.weight.unit", "Weight unit")}
          </Label>
          <Input
            value={weightValues?.unit ?? ""}
            onChange={(event) =>
              setValue(
                "weight",
                updateWeightValue(
                  values.weight ?? null,
                  "unit",
                  event.target.value,
                ),
              )
            }
            placeholder="kg"
          />
        </div>
      </div>
    </div>
  );
}

function ProductBuilder({
  values,
  setValue,
  errors,
  priceKinds,
  variantPriceEditsRef,
  taxRates,
  requiredFieldIds,
  onMediaUploadingChange,
}: ProductBuilderProps) {
  const t = useT();
  const steps = PRODUCT_FORM_STEPS;
  const [currentStep, setCurrentStep] = React.useState(0);
  const defaultTaxRate = React.useMemo(
    () =>
      values.taxRateId
        ? (taxRates.find((rate) => rate.id === values.taxRateId) ?? null)
        : null,
    [taxRates, values.taxRateId],
  );
  React.useEffect(() => {
    if (values.taxRateId) return;
    if (!taxRates.length) return;
    const fallback = taxRates.find((rate) => rate.isDefault);
    if (!fallback) return;
    setValue("taxRateId", fallback.id);
  }, [taxRates, setValue, values.taxRateId]);
  const stepErrors = React.useMemo(() => {
    const map = steps.reduce<Record<ProductFormStep, string[]>>(
      (acc, step) => {
        acc[step] = [];
        return acc;
      },
      {} as Record<ProductFormStep, string[]>,
    );
    Object.entries(errors).forEach(([fieldId, message]) => {
      const step = resolveStepForField(fieldId);
      if (!step) return;
      const text =
        typeof message === "string" && message.trim().length
          ? message.trim()
          : null;
      if (text) map[step] = [...map[step], text];
    });
    return map;
  }, [errors, steps]);
  const errorSignature = React.useMemo(
    () => Object.keys(errors).sort((a, b) => a.localeCompare(b)).join("|"),
    [errors],
  );
  const lastErrorSignatureRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (!errorSignature || errorSignature === lastErrorSignatureRef.current)
      return;
    lastErrorSignatureRef.current = errorSignature;
    const currentStepKey = steps[currentStep];
    if (currentStepKey && stepErrors[currentStepKey]?.length) return;
    const fallbackIndex = steps.findIndex(
      (step) => (stepErrors[step] ?? []).length > 0,
    );
    if (fallbackIndex >= 0 && fallbackIndex !== currentStep) {
      setCurrentStep(fallbackIndex);
    }
  }, [currentStep, errorSignature, setCurrentStep, stepErrors, steps]);
  const defaultTaxRateLabel = defaultTaxRate
    ? formatTaxRateLabel(defaultTaxRate)
    : null;
  const inventoryDisabledHint = t(
    "catalog.products.create.variantsBuilder.inventoryDisabled",
    "Inventory tracking controls are not available yet.",
  );

  React.useEffect(() => {
    if (currentStep >= steps.length) setCurrentStep(0);
  }, [currentStep, steps.length]);

  const currentStepKey = steps[currentStep] ?? steps[0];

  const mediaItems = React.useMemo(
    () => (Array.isArray(values.mediaItems) ? values.mediaItems : []),
    [values.mediaItems],
  );

  const handleMediaItemsChange = React.useCallback(
    (nextItems: ProductMediaItem[]) => {
      setValue("mediaItems", nextItems);
      const hasCurrent = nextItems.some(
        (item) => item.id === values.defaultMediaId,
      );
      if (!hasCurrent) {
        const fallbackId = nextItems[0]?.id ?? null;
        setValue("defaultMediaId", fallbackId);
        if (fallbackId && nextItems[0]) {
          setValue(
            "defaultMediaUrl",
            buildAttachmentImageUrl(fallbackId, {
              slug: slugifyAttachmentFileName(nextItems[0].fileName),
            }),
          );
        } else {
          setValue("defaultMediaUrl", "");
        }
      }
    },
    [setValue, values.defaultMediaId],
  );

  const handleDefaultMediaChange = React.useCallback(
    (attachmentId: string | null) => {
      setValue("defaultMediaId", attachmentId);
      if (!attachmentId) {
        setValue("defaultMediaUrl", "");
        return;
      }
      const target = mediaItems.find((item) => item.id === attachmentId);
      if (target) {
        setValue(
          "defaultMediaUrl",
          buildAttachmentImageUrl(target.id, {
            slug: slugifyAttachmentFileName(target.fileName),
          }),
        );
      }
    },
    [mediaItems, setValue],
  );

  const defaultVariantTitle = t(
    "catalog.products.create.variants.default",
    "Default variant",
  );
  const ensureVariants = React.useCallback(() => {
    const optionDefinitions = Array.isArray(values.options)
      ? values.options
      : [];
    if (!values.hasVariants || !optionDefinitions.length) {
      if (!values.variants || !values.variants.length) {
        setValue("variants", [
          createVariantDraft(values.taxRateId ?? null, {
            title: defaultVariantTitle,
            isDefault: true,
          }),
        ]);
      }
      return;
    }
    const combos = buildVariantCombinations(optionDefinitions);
    const existing = Array.isArray(values.variants) ? values.variants : [];
    const existingByKey = new Map(
      existing.map((variant) => [
        buildOptionValuesKey(variant.optionValues),
        variant,
      ]),
    );
    let hasDefault = existing.some((variant) => variant.isDefault);
    let changed = existing.length !== combos.length;
    const nextVariants: VariantDraft[] = combos.map((combo, index) => {
      const key = buildOptionValuesKey(combo);
      const existingMatch = existingByKey.get(key);
      if (existingMatch) {
        if (existingMatch.isDefault) hasDefault = true;
        if (!haveSameOptionValues(existingMatch.optionValues, combo)) {
          changed = true;
          return { ...existingMatch, optionValues: combo };
        }
        if (existing[index] !== existingMatch) {
          changed = true;
        }
        return existingMatch;
      }
      changed = true;
      return createVariantDraft(values.taxRateId ?? null, {
        title: Object.values(combo).join(" / "),
        optionValues: combo,
      });
    });
    if (!nextVariants.length) return;
    if (!hasDefault) {
      changed = true;
      nextVariants[0] = { ...nextVariants[0], isDefault: true };
    }
    if (changed) {
      setValue("variants", nextVariants);
    }
  }, [
    defaultVariantTitle,
    values.options,
    values.variants,
    values.hasVariants,
    values.taxRateId,
    setValue,
  ]);

  React.useEffect(() => {
    ensureVariants();
  }, [ensureVariants]);

  React.useEffect(() => {
    if (!values.taxRateId) return;
    const variants = Array.isArray(values.variants) ? values.variants : [];
    if (!variants.length) return;
    let changed = false;
    const nextVariants = variants.map((variant) => {
      if (variant.taxRateId) return variant;
      changed = true;
      return { ...variant, taxRateId: values.taxRateId };
    });
    if (changed) {
      setValue("variants", nextVariants);
    }
  }, [values.taxRateId, values.variants, setValue]);
  const setVariantField = React.useCallback(
    (variantId: string, field: keyof VariantDraft, value: unknown) => {
      const next = (Array.isArray(values.variants) ? values.variants : []).map(
        (variant) => {
          if (variant.id !== variantId) return variant;
          return { ...variant, [field]: value };
        },
      );
      setValue("variants", next);
    },
    [values.variants, setValue],
  );

  const setVariantPrice = React.useCallback(
    (variantId: string, priceKindId: string, amount: string) => {
      const edits = variantPriceEditsRef.current;
      const variantEdits = edits.get(variantId) ?? new Map<string, string>();
      variantEdits.set(priceKindId, amount);
      edits.set(variantId, variantEdits);
      setValue(
        "variants",
        applyVariantPriceEdits(Array.isArray(values.variants) ? values.variants : [], edits),
      );
    },
    [values.variants, setValue, variantPriceEditsRef],
  );

  const markDefaultVariant = React.useCallback(
    (variantId: string) => {
      const next = (Array.isArray(values.variants) ? values.variants : []).map(
        (variant) => ({
          ...variant,
          isDefault: variant.id === variantId,
        }),
      );
      setValue("variants", next);
    },
    [values.variants, setValue],
  );

  const handleOptionTitleChange = React.useCallback(
    (optionId: string, title: string) => {
      const next = (Array.isArray(values.options) ? values.options : []).map(
        (option) => {
          if (option.id !== optionId) return option;
          return { ...option, title };
        },
      );
      setValue("options", next);
    },
    [values.options, setValue],
  );

  const setOptionValues = React.useCallback(
    (optionId: string, labels: string[]) => {
      const normalized = labels
        .map((label) => label.trim())
        .filter((label) => label.length);
      const unique = Array.from(new Set(normalized));
      const next = (Array.isArray(values.options) ? values.options : []).map(
        (option) => {
          if (option.id !== optionId) return option;
          const existingByLabel = new Map(
            option.values.map((value) => [value.label, value]),
          );
          const nextValues = unique.map(
            (label) =>
              existingByLabel.get(label) ?? { id: createLocalId(), label },
          );
          return {
            ...option,
            values: nextValues,
          };
        },
      );
      setValue("options", next);
    },
    [values.options, setValue],
  );

  const addOption = React.useCallback(() => {
    const next = [
      ...(Array.isArray(values.options) ? values.options : []),
      { id: createLocalId(), title: "", values: [] },
    ];
    setValue("options", next);
  }, [values.options, setValue]);

  const removeOption = React.useCallback(
    (optionId: string) => {
      const next = (Array.isArray(values.options) ? values.options : []).filter(
        (option) => option.id !== optionId,
      );
      setValue("options", next);
    },
    [values.options, setValue],
  );

  return (
    <div className="space-y-6">
      <nav className="flex flex-wrap gap-x-6 gap-y-2 border-b pb-2 text-sm font-medium scroll-mt-20 scroll-mb-6">
        {steps.map((step, index) => (
          <Button
            key={step}
            type="button"
            variant="ghost"
            size="sm"
            className={cn(
              "relative h-auto rounded-none px-0 py-1 pb-2 font-medium scroll-mt-20 scroll-mb-6",
              currentStep === index
                ? "text-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
            onClick={() => setCurrentStep(index)}
          >
            {step === "general" &&
              t("catalog.products.create.steps.general", "General data")}
            {step === "organize" &&
              t("catalog.products.create.steps.organize", "Organize")}
            {step === "uom" &&
              t("catalog.products.uom.title", "Units of measure")}
            {step === "compliance" &&
              t("catalog.products.compliance.title", "Compliance & commerce")}
            {step === "variants" &&
              t("catalog.products.create.steps.variants", "Variants")}
            {(stepErrors[step]?.length ?? 0) > 0 ? (
              <span
                className="absolute -right-2 top-0 h-2 w-2 rounded-full bg-destructive"
                aria-hidden="true"
              />
            ) : null}
            {currentStep === index ? (
              <span className="absolute inset-x-0 -bottom-px h-0.5 bg-foreground rounded-full" />
            ) : null}
          </Button>
        ))}
      </nav>

      {currentStepKey === "general" ? (
        <div className="space-y-6">
          <div className="space-y-2" data-crud-field-id="title">
            <Label className="flex items-center gap-1">
              {t("catalog.products.form.title", "Title")}
              <span className="text-status-error-text">*</span>
            </Label>
            <Input
              value={values.title}
              onChange={(event) => setValue("title", event.target.value)}
              placeholder={t(
                "catalog.products.create.placeholders.title",
                "e.g., Summer sneaker",
              )}
            />
            {errors.title ? (
              <p className="text-xs text-status-error-text">{errors.title}</p>
            ) : null}
          </div>

          <div className="space-y-2" data-crud-field-id="description">
            <div className="flex items-center justify-between">
              <Label className="flex items-center gap-1">
                {t("catalog.products.form.description", "Description")}
                {requiredFieldIds?.has("description") ? (
                  <span className="text-status-error-text">*</span>
                ) : null}
              </Label>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setValue("useMarkdown", !values.useMarkdown)}
                className="gap-2 text-xs"
              >
                {values.useMarkdown ? (
                  <AlignLeft className="h-4 w-4" />
                ) : (
                  <FileText className="h-4 w-4" />
                )}
                {values.useMarkdown
                  ? t(
                      "catalog.products.create.actions.usePlain",
                      "Use plain text",
                    )
                  : t(
                      "catalog.products.create.actions.useMarkdown",
                      "Use markdown",
                    )}
              </Button>
            </div>
            {values.useMarkdown ? (
              <MarkdownField
                value={values.description}
                onChange={(val) => setValue("description", val ?? "")}
              />
            ) : (
              <textarea
                className="min-h-[180px] w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                value={values.description}
                onChange={(event) =>
                  setValue("description", event.target.value)
                }
                placeholder={t(
                  "catalog.products.create.placeholders.description",
                  "Describe the product...",
                )}
              />
            )}
            {errors.description ? (
              <p className="text-xs text-status-error-text">{errors.description}</p>
            ) : null}
          </div>

          <ProductMediaManager
            entityId={E.catalog.catalog_product}
            draftRecordId={values.mediaDraftId}
            items={mediaItems}
            defaultMediaId={values.defaultMediaId ?? null}
            onItemsChange={handleMediaItemsChange}
            onDefaultChange={handleDefaultMediaChange}
            onUploadingChange={onMediaUploadingChange}
          />

          <ProductDimensionsFields
            values={values as ProductFormValues}
            setValue={setValue}
          />
        </div>
      ) : null}

      {currentStepKey === "organize" ? (
        <ProductCategorizeSection
          values={values as ProductFormValues}
          setValue={setValue}
          errors={errors}
        />
      ) : null}

      {currentStepKey === "uom" ? (
        <ProductUomSection
          values={values as ProductFormValues}
          setValue={setValue}
          errors={errors}
          embedded
        />
      ) : null}

      {currentStepKey === "compliance" ? (
        <ProductComplianceSection
          values={values as ProductFormValues}
          setValue={setValue}
          errors={errors}
          embedded
        />
      ) : null}

      {currentStepKey === "variants" ? (
        <div className="space-y-6">
          <label className="flex items-center gap-2 text-sm font-medium">
            <input
              type="checkbox"
              className="h-4 w-4 rounded border"
              checked={values.hasVariants}
              onChange={(event) => {
                const checked = event.target.checked;
                setValue("hasVariants", checked);
                if (
                  checked &&
                  !isConfigurableProductType(
                    values.productType || "simple",
                  )
                ) {
                  setValue("productType", "configurable");
                } else if (
                  !checked &&
                  isConfigurableProductType(
                    values.productType || "simple",
                  )
                ) {
                  setValue("productType", "simple");
                }
              }}
            />
            {t(
              "catalog.products.create.variantsBuilder.toggle",
              "Yes, this is a product with variants",
            )}
          </label>

          {values.hasVariants ? (
            <div className="space-y-4 rounded-lg border p-4">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold">
                  {t(
                    "catalog.products.create.optionsBuilder.title",
                    "Product options",
                  )}
                </h3>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={addOption}
                >
                  <Plus className="mr-2 h-4 w-4" />
                  {t(
                    "catalog.products.create.optionsBuilder.add",
                    "Add option",
                  )}
                </Button>
              </div>
              {(Array.isArray(values.options) ? values.options : []).map(
                (option) => (
                  <div key={option.id} className="rounded-md bg-muted/50 p-4">
                    <div className="flex items-center gap-2">
                      <Input
                        value={option.title}
                        onChange={(event) =>
                          handleOptionTitleChange(option.id, event.target.value)
                        }
                        placeholder={t(
                          "catalog.products.create.optionsBuilder.placeholder",
                          "e.g., Color",
                        )}
                        className="flex-1"
                      />
                      <Button
                        variant="ghost"
                        size="icon"
                        type="button"
                        onClick={() => removeOption(option.id)}
                      >
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </div>
                    <div className="mt-3 space-y-2">
                      <Label className="text-xs uppercase text-muted-foreground">
                        {t(
                          "catalog.products.create.optionsBuilder.values",
                          "Values",
                        )}
                      </Label>
                      <TagsInput
                        value={option.values.map((value) => value.label)}
                        onChange={(labels) =>
                          setOptionValues(option.id, labels)
                        }
                        placeholder={t(
                          "catalog.products.create.optionsBuilder.valuePlaceholder",
                          "Type a value and press Enter",
                        )}
                      />
                    </div>
                  </div>
                ),
              )}
              {!values.options?.length ? (
                <p className="text-sm text-muted-foreground">
                  {t(
                    "catalog.products.create.optionsBuilder.empty",
                    "No options yet. Add your first option to generate variants.",
                  )}
                </p>
              ) : null}
            </div>
          ) : null}

          <div className="rounded-lg border">
            <RadioGroup
              className="contents"
              name="defaultVariant"
              value={(Array.isArray(values.variants) ? values.variants : []).find((v) => v.isDefault)?.id ?? ''}
              onValueChange={(next) => markDefaultVariant(next)}
            >
            <div className="relative w-full overflow-x-auto">
              <table className="w-full min-w-5xl table-auto border-collapse text-sm">
                <thead className="bg-muted/50">
                  <tr>
                    <th className="px-3 py-2 text-left">
                      {t(
                        "catalog.products.create.variantsBuilder.defaultOption",
                        "Default option",
                      )}
                    </th>
                    <th className="px-3 py-2 text-left">
                      {t("catalog.products.form.variants", "Variant title")}
                    </th>
                    <th className="px-3 py-2 text-left">
                      {t("catalog.products.create.variantsBuilder.sku", "SKU")}
                    </th>
                    <th className="px-3 py-2 text-left">
                      {t(
                        "catalog.products.create.variantsBuilder.vatColumn",
                        "Tax class",
                      )}
                    </th>
                    {priceKinds.map((kind) => (
                      <th key={kind.id} className="min-w-48 px-3 py-2 text-left">
                        <div className="flex flex-col gap-1">
                          <div className="flex items-center gap-1">
                            <span>
                              {t(
                                "catalog.products.create.variantsBuilder.priceColumn",
                                "Price {{title}}",
                              ).replace("{{title}}", kind.title)}
                            </span>
                            <small
                              title={
                                kind.displayMode === "including-tax"
                                  ? t(
                                      "catalog.priceKinds.form.displayMode.include",
                                      "Including tax",
                                    )
                                  : t(
                                      "catalog.priceKinds.form.displayMode.exclude",
                                      "Excluding tax",
                                    )
                              }
                              className="text-xs text-muted-foreground"
                            >
                              {kind.displayMode === "including-tax" ? "Ⓣ" : "Ⓝ"}
                            </small>
                          </div>
                          <span className="text-xs text-muted-foreground">
                            {kind.currencyCode?.toUpperCase() ??
                              t(
                                "catalog.products.create.variantsBuilder.currencyMissing",
                                "Currency missing",
                              )}
                          </span>
                        </div>
                      </th>
                    ))}
                    <th className="px-3 py-2 text-center">
                      {t(
                        "catalog.products.create.variantsBuilder.manageInventory",
                        "Managed inventory",
                      )}
                    </th>
                    <th className="px-3 py-2 text-center">
                      {t(
                        "catalog.products.create.variantsBuilder.allowBackorder",
                        "Allow backorder",
                      )}
                    </th>
                    <th className="px-3 py-2 text-center">
                      {t(
                        "catalog.products.create.variantsBuilder.inventoryKit",
                        "Has inventory kit",
                      )}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {(Array.isArray(values.variants) && values.variants.length
                    ? values.variants
                    : [
                        createVariantDraft(values.taxRateId ?? null, {
                          title: defaultVariantTitle,
                          isDefault: true,
                        }),
                      ]
                  ).map((variant, variantIndex) => {
                    const variantSkuError =
                      errors[`variants.${variantIndex}.sku`];
                    return (
                    <tr key={variant.id} className="border-t">
                      <td className="px-3 py-2">
                        <label className="inline-flex items-center gap-1 text-xs">
                          <Radio value={variant.id} />
                          {variant.isDefault
                            ? t(
                                "catalog.products.create.variantsBuilder.defaultLabel",
                                "Default option value",
                              )
                            : t(
                                "catalog.products.create.variantsBuilder.makeDefault",
                                "Set as default",
                              )}
                        </label>
                        {values.hasVariants && variant.optionValues ? (
                          <p className="text-xs text-muted-foreground">
                            {Object.values(variant.optionValues).join(" / ")}
                          </p>
                        ) : null}
                      </td>
                      <td className="px-3 py-2">
                        <Input
                          value={variant.title}
                          onChange={(event) =>
                            setVariantField(
                              variant.id,
                              "title",
                              event.target.value,
                            )
                          }
                          placeholder={t(
                            "catalog.products.create.variantsBuilder.titlePlaceholder",
                            "Variant title",
                          )}
                        />
                      </td>
                      <td className="px-3 py-2">
                        <Input
                          value={variant.sku}
                          onChange={(event) =>
                            setVariantField(
                              variant.id,
                              "sku",
                              event.target.value,
                            )
                          }
                          placeholder={t(
                            "catalog.products.create.variantsBuilder.skuPlaceholder",
                            "e.g., SKU-001",
                          )}
                          aria-invalid={Boolean(variantSkuError)}
                        />
                        {variantSkuError ? (
                          <p role="alert" className="mt-1 text-xs text-status-error-text">
                            {variantSkuError}
                          </p>
                        ) : null}
                      </td>
                      <td className="px-3 py-2">
                        <Select
                          value={variant.taxRateId || undefined}
                          onValueChange={(value) =>
                            setVariantField(variant.id, "taxRateId", value || null)
                          }
                          disabled={!taxRates.length}
                        >
                          <SelectTrigger>
                            <SelectValue
                              placeholder={
                                defaultTaxRateLabel
                                  ? t(
                                      "catalog.products.create.variantsBuilder.vatOptionDefault",
                                      "Use product tax class ({{label}})",
                                    ).replace("{{label}}", defaultTaxRateLabel)
                                  : t(
                                      "catalog.products.create.variantsBuilder.vatOptionNone",
                                      "No tax class",
                                    )
                              }
                            />
                          </SelectTrigger>
                          <SelectContent>
                            {taxRates.map((rate) => (
                              <SelectItem key={rate.id} value={rate.id}>
                                {formatTaxRateLabel(rate)}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </td>
                      {priceKinds.map((kind) => (
                        <td key={kind.id} className="px-3 py-2">
                          <div className="flex items-center gap-2">
                            <span className="shrink-0 text-xs text-muted-foreground">
                              {kind.currencyCode ?? "—"}
                            </span>
                            <VariantPriceInput
                              amount={variant.prices?.[kind.id]?.amount ?? ""}
                              currencyCode={kind.currencyCode}
                              onAmountChange={(amount) =>
                                setVariantPrice(variant.id, kind.id, amount)
                              }
                            />
                          </div>
                        </td>
                      ))}
                      <td className="px-3 py-2 text-center">
                        <input
                          type="checkbox"
                          className="h-4 w-4 rounded border disabled:cursor-not-allowed disabled:opacity-50"
                          checked={variant.manageInventory}
                          onChange={(event) =>
                            setVariantField(
                              variant.id,
                              "manageInventory",
                              event.target.checked,
                            )
                          }
                          disabled
                          title={inventoryDisabledHint}
                        />
                      </td>
                      <td className="px-3 py-2 text-center">
                        <input
                          type="checkbox"
                          className="h-4 w-4 rounded border disabled:cursor-not-allowed disabled:opacity-50"
                          checked={variant.allowBackorder}
                          onChange={(event) =>
                            setVariantField(
                              variant.id,
                              "allowBackorder",
                              event.target.checked,
                            )
                          }
                          disabled
                          title={inventoryDisabledHint}
                        />
                      </td>
                      <td className="px-3 py-2 text-center">
                        <input
                          type="checkbox"
                          className="h-4 w-4 rounded border disabled:cursor-not-allowed disabled:opacity-50"
                          checked={variant.hasInventoryKit}
                          onChange={(event) =>
                            setVariantField(
                              variant.id,
                              "hasInventoryKit",
                              event.target.checked,
                            )
                          }
                          disabled
                          title={inventoryDisabledHint}
                        />
                      </td>
                    </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            </RadioGroup>
            {!priceKinds.length ? (
              <div className="flex items-center gap-2 border-t px-4 py-3 text-sm text-muted-foreground">
                <AlertCircle className="h-4 w-4" />
                {t(
                  "catalog.products.create.variantsBuilder.noPriceKinds",
                  "Configure price kinds in Catalog settings to add price columns.",
                )}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="flex justify-between border-t pt-4">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => setCurrentStep(Math.max(0, currentStep - 1))}
          disabled={currentStep === 0}
          className="gap-2"
        >
          <ChevronLeft className="h-4 w-4" />
          {t("catalog.products.create.steps.previous", "Previous")}
        </Button>
        {currentStepKey !== "variants" ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() =>
              setCurrentStep(Math.min(steps.length - 1, currentStep + 1))
            }
            className="gap-2"
          >
            {t("catalog.products.create.steps.continue", "Continue")}
            <ChevronRight className="h-4 w-4" />
          </Button>
        ) : (
          <span />
        )}
      </div>
    </div>
  );
}

function ProductMetaSection({
  values,
  setValue,
  errors,
  taxRates,
}: ProductMetaSectionProps) {
  const t = useT();
  const { taxSettingsHref } = useCatalogCommercialLookups();
  const handleValue = typeof values.handle === "string" ? values.handle : "";
  const titleSource = typeof values.title === "string" ? values.title : "";
  const autoHandleEnabledRef = React.useRef(handleValue.trim().length === 0);

  React.useEffect(() => {
    if (!autoHandleEnabledRef.current) return;
    const normalizedTitle = titleSource.trim();
    if (!normalizedTitle) {
      if (handleValue) {
        setValue("handle", "");
      }
      return;
    }
    const nextHandle = slugify(normalizedTitle);
    if (nextHandle !== handleValue) {
      setValue("handle", nextHandle);
    }
  }, [titleSource, handleValue, setValue]);

  const handleHandleInputChange = React.useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      const nextValue = event.target.value;
      autoHandleEnabledRef.current = nextValue.trim().length === 0;
      setValue("handle", nextValue);
    },
    [setValue],
  );

  const handleGenerateHandle = React.useCallback(() => {
    const slug = slugify(titleSource);
    autoHandleEnabledRef.current = true;
    setValue("handle", slug);
  }, [titleSource, setValue]);

  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <Label>{t("catalog.products.form.subtitle", "Subtitle")}</Label>
        <Input
          value={typeof values.subtitle === "string" ? values.subtitle : ""}
          onChange={(event) => setValue("subtitle", event.target.value)}
          placeholder={t(
            "catalog.products.create.placeholders.subtitle",
            "Optional subtitle",
          )}
        />
        {errors.subtitle ? (
          <p className="text-xs text-status-error-text">{errors.subtitle}</p>
        ) : null}
      </div>

      <div className="space-y-2">
        <Label>{t("catalog.products.form.handle", "Handle")}</Label>
        <div className="flex gap-2">
          <Input
            value={handleValue}
            onChange={handleHandleInputChange}
            placeholder={t(
              "catalog.products.create.placeholders.handle",
              "e.g., summer-sneaker",
            )}
            className="font-mono lowercase"
          />
          <Button
            type="button"
            variant="outline"
            onClick={handleGenerateHandle}
          >
            {t("catalog.products.create.actions.generateHandle", "Generate")}
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          {t(
            "catalog.products.create.handleHelp",
            "Handle is used for URLs and must be unique.",
          )}
        </p>
        {errors.handle ? (
          <p className="text-xs text-status-error-text">{errors.handle}</p>
        ) : null}
      </div>

      <div className="space-y-2">
        <Label>{t("catalog.products.form.sku", "SKU")}</Label>
        <Input
          value={values.sku}
          onChange={(event) => setValue("sku", event.target.value)}
          placeholder={t(
            "catalog.products.create.placeholders.sku",
            "e.g., PROD-001",
          )}
          className="font-mono"
        />
        <p className="text-xs text-muted-foreground">
          {t(
            "catalog.products.create.skuHelp",
            "Unique product identifier. Use visible characters and spaces.",
          )}
        </p>
        {errors.sku ? (
          <p className="text-xs text-status-error-text">{errors.sku}</p>
        ) : null}
      </div>

      <div className="space-y-2">
        <Label>
          {t("catalog.products.form.productType", "Product type")}
        </Label>
        <Select
          value={values.productType || "simple"}
          onValueChange={(value) => {
            const nextType = value;
            setValue("productType", nextType);
            const nextIsConfigurable = isConfigurableProductType(nextType);
            if (nextIsConfigurable && !values.hasVariants) {
              setValue("hasVariants", true);
            } else if (!nextIsConfigurable && values.hasVariants) {
              setValue("hasVariants", false);
            }
          }}
        >
          <SelectTrigger>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {CATALOG_PRODUCT_TYPES.map((type) => {
              const isDisabled = type === "bundle" || type === "grouped";
              return (
                <SelectItem key={type} value={type} disabled={isDisabled}>
                  {t(`catalog.products.types.${type}`, type)}
                  {isDisabled ? ` (${t("common.comingSoon", "Coming soon")})` : ""}
                </SelectItem>
              );
            })}
          </SelectContent>
        </Select>
        {errors.productType ? (
          <p className="text-xs text-status-error-text">
            {errors.productType}
          </p>
        ) : null}
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <Label>
            {t("catalog.products.create.taxRates.label", "Tax class")}
          </Label>
          {taxSettingsHref ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={() => {
                if (typeof window !== "undefined") {
                  window.open(
                    taxSettingsHref,
                    "_blank",
                    "noopener,noreferrer",
                  );
                }
              }}
              title={t(
                "catalog.products.create.taxRates.manage",
                "Manage tax classes",
              )}
              className="text-muted-foreground hover:text-foreground"
            >
              <Settings className="h-4 w-4" />
              <span className="sr-only">
                {t(
                  "catalog.products.create.taxRates.manage",
                  "Manage tax classes",
                )}
              </span>
            </Button>
          ) : null}
        </div>
        <Select
          value={values.taxRateId || undefined}
          onValueChange={(value) => setValue("taxRateId", value || null)}
          disabled={!taxRates.length}
        >
          <SelectTrigger>
            <SelectValue
              placeholder={
                taxRates.length
                  ? t("catalog.products.create.taxRates.noneSelected", "No tax class selected")
                  : t("catalog.products.create.taxRates.emptyOption", "No tax classes available")
              }
            />
          </SelectTrigger>
          <SelectContent>
            {taxRates.map((rate) => (
              <SelectItem key={rate.id} value={rate.id}>
                {formatTaxRateLabel(rate)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <p className="text-xs text-muted-foreground">
          {taxRates.length
            ? t(
                "catalog.products.create.taxRates.help",
                "Applied to new prices unless overridden per variant.",
              )
            : t(
                "catalog.products.create.taxRates.empty",
                "Define tax classes under Sales → Configuration.",
              )}
        </p>
        {errors.taxRateId ? (
          <p className="text-xs text-status-error-text">{errors.taxRateId}</p>
        ) : null}
      </div>
    </div>
  );
}
