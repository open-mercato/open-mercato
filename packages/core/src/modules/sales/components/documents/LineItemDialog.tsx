"use client";

import * as React from "react";
import {
  LookupSelect,
  type LookupSelectItem,
} from "@open-mercato/ui/backend/inputs";
import {
  CrudForm,
  type CrudField,
  type CrudFormGroup,
  type CrudCustomFieldRenderProps,
} from "@open-mercato/ui/backend/CrudForm";
import { collectCustomFieldValues } from "@open-mercato/ui/backend/utils/customFieldValues";
import {
  apiCall,
  withScopedApiRequestHeaders,
} from "@open-mercato/ui/backend/utils/apiCall";
import { buildOptimisticLockHeader } from "@open-mercato/ui/backend/utils/optimisticLock";
import { createCrud, updateCrud } from "@open-mercato/ui/backend/utils/crud";
import {
  createCrudFormError,
  normalizeCrudServerError,
} from "@open-mercato/ui/backend/utils/serverErrors";
import { BuyerPricePreselect } from "./BuyerPricePreselect";
import type { BuyerPrice } from "../../lib/buyerPrice";
import { handleSectionMutationError, salesDocumentMutationVersion } from "./optimisticLock";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@open-mercato/ui/primitives/dialog";
import { useDialogKeyHandler } from "@open-mercato/ui/hooks/useDialogKeyHandler";
import { Button } from "@open-mercato/ui/primitives/button";
import { Input } from "@open-mercato/ui/primitives/input";
import {
  Alert,
  AlertDescription,
  AlertTitle,
} from "@open-mercato/ui/primitives/alert";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@open-mercato/ui/primitives/select";
import { DollarSign, Settings } from "lucide-react";
import { normalizeCustomFieldValues } from "@open-mercato/shared/lib/custom-fields/normalize";
import {
  DictionaryValue,
  renderDictionaryIcon,
  renderDictionaryColor,
} from "@open-mercato/core/modules/dictionaries/components/dictionaryAppearance";
import { E } from "#generated/entities.ids.generated";
import { useT, useLocale } from "@open-mercato/shared/lib/i18n/context";
import { useOrganizationScopeDetail } from "@open-mercato/shared/lib/frontend/useOrganizationScope";
import {
  buildServiceLookupSubtitle,
  deriveUnitPrices,
  formatMoney,
  normalizeCurrencyCode,
  normalizeNumber,
  resolveCatalogPriceAmountExact,
  resolveMoneyDecimalPlaces,
  roundMoney,
  toExactAmount,
  translateLineItemServerError,
} from "./lineItemUtils";
import type { SalesLineRecord } from "./lineItemTypes";
import { prepareShippedLineUpdatePayload } from "./lineItemShipmentLock";
import { useCurrencyDecimalPlacesLoader } from "./currencyDecimalPlaces";
import {
  normalizeCustomFieldSubmitValue,
  extractCustomFieldValues,
} from "./customFieldHelpers";
import { canonicalizeUnitCode } from "@open-mercato/shared/lib/units/unitCodes";
import {
  formatLocaleDecimalInput,
  formatLocaleNumberInput,
  parseLocaleDecimal,
  parseLocaleNumber,
} from "@open-mercato/shared/lib/number";
import {
  compareDecimals,
  decimalToString,
  divideDecimals,
  multiplyDecimals,
  type DecimalInput,
} from "@open-mercato/shared/lib/decimal";
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('sales')

function DefaultLineTaxRate({
  enabled,
  defaultRate,
  values,
  setFormValue,
}: {
  enabled: boolean;
  defaultRate: TaxRateOption | null;
  values: FieldRenderProps["values"];
  setFormValue: FieldRenderProps["setFormValue"];
}) {
  React.useEffect(() => {
    if (!enabled || !defaultRate || values?.taxRateId || values?.taxRate != null) return;
    setFormValue?.("taxRateId", defaultRate.id);
    setFormValue?.("taxRate", defaultRate.rate ?? null);
  }, [defaultRate, enabled, setFormValue, values]);
  return null;
}

type ProductOption = {
  id: string;
  title: string;
  sku: string | null;
  thumbnailUrl: string | null;
  taxRateId?: string | null;
  taxRate?: number | null;
  defaultUnit?: string | null;
  defaultSalesUnit?: string | null;
  defaultSalesUnitQuantity?: number | null;
};

type ServiceOption = {
  id: string;
  title: string;
  description: string | null;
  scope: string | null;
  defaultPriceAmount: string | null;
  defaultPriceCurrencyCode: string | null;
  defaultMediaUrl: string | null;
  workRequirements: unknown[];
};

type VariantOption = {
  id: string;
  title: string;
  sku: string | null;
  thumbnailUrl: string | null;
  taxRateId?: string | null;
  taxRate?: number | null;
};

type PriceOption = {
  id: string;
  amountNet: string | null;
  amountGross: string | null;
  currencyCode: string | null;
  displayMode: "including-tax" | "excluding-tax" | null;
  taxRate: number | null;
  label: string;
  priceKindId?: string | null;
  priceKindTitle?: string | null;
  priceKindCode?: string | null;
  scopeReason?: string | null;
  scopeTags?: string[];
  isBuyerPrice?: boolean;
};

type TaxRateOption = {
  id: string;
  name: string;
  code: string | null;
  rate: number | null;
  isDefault: boolean;
};

function mapTaxRateOption(item: Record<string, unknown>): TaxRateOption | null {
  const id = typeof item.id === "string" ? item.id : null;
  const name =
    typeof item.name === "string" && item.name.trim().length
      ? item.name.trim()
      : typeof item.code === "string"
        ? item.code
        : null;
  if (!id || !name) return null;
  const rate = normalizeNumber((item as ApiTaxRateItem).rate);
  const code =
    typeof (item as ApiTaxRateItem).code === "string" &&
    (item as ApiTaxRateItem).code?.trim().length
      ? (item as ApiTaxRateItem).code?.trim() ?? null
      : null;
  const isDefault = Boolean(
    (item as ApiTaxRateItem).isDefault ?? (item as ApiTaxRateItem).is_default,
  );
  return {
    id,
    name,
    code,
    rate: Number.isFinite(rate) ? rate : null,
    isDefault,
  };
}

function mergeTaxRateOptions(
  options: TaxRateOption[],
  selected: TaxRateOption | null,
): TaxRateOption[] {
  if (!selected) return options;
  if (options.some((option) => option.id === selected.id)) return options;
  return [selected, ...options];
}

type StatusOption = {
  id: string;
  value: string;
  label: string;
  color: string | null;
  icon: string | null;
};

type UnitOption = {
  code: string;
  toBaseFactor: number | null;
  isBase: boolean;
};

type OrgUnitOption = {
  code: string;
  label: string;
};

const UNIT_DICTIONARY_KEYS = new Set(["unit", "units", "measurement_units"]);

type LineFormState = {
  lineMode: "product" | "service" | "custom";
  productId: string | null;
  variantId: string | null;
  serviceId: string | null;
  quantity: string;
  quantityUnit: string | null;
  priceId: string | null;
  priceMode: "net" | "gross";
  unitPrice: string;
  taxRate: number | null;
  taxRateId: string | null;
  name: string;
  currencyCode: string | null;
  catalogSnapshot?: Record<string, unknown> | null;
  customFieldSetId?: string | null;
  statusEntryId?: string | null;
};

type FieldRenderProps = CrudCustomFieldRenderProps;

type ApiPriceKind = {
  title?: string | null;
  name?: string | null;
  code?: string | null;
};

type ApiPriceItem = Record<string, unknown> & {
  unit_price_net?: number | string | null;
  unit_price_gross?: number | string | null;
  currency_code?: string | null;
  currencyCode?: string | null;
  display_mode?: string | null;
  displayMode?: string | null;
  tax_rate?: number | null;
  price_kind_id?: string | null;
  priceKindId?: string | null;
  price_kind_title?: string | null;
  priceKindTitle?: string | null;
  price_kind_code?: string | null;
  priceKindCode?: string | null;
  price_kind?: ApiPriceKind | null;
  kind?: string | null;
};

type ApiTaxRateItem = Record<string, unknown> & {
  rate?: number | null;
  code?: string | null;
  isDefault?: boolean;
  is_default?: boolean;
  min_quantity?: number | null;
  max_quantity?: number | null;
  starts_at?: string | null;
  ends_at?: string | null;
};

type ApiProductItem = Record<string, unknown> & {
  name?: string;
  sku?: string;
  default_media_url?: string;
  defaultMediaUrl?: string;
  pricing?: Record<string, unknown> | null;
  metadata?: Record<string, unknown> | null;
  tax_rate?: number | null;
  taxRate?: number | null;
};

type ApiVariantItem = Record<string, unknown> & {
  sku?: string;
  default_media_url?: string;
  thumbnailUrl?: string;
  metadata?: Record<string, unknown> | null;
  tax_rate?: number | null;
  taxRate?: number | null;
};

type ApiPricingMetadata = {
  tax_rate_id?: string;
  taxRateId?: string;
  tax_rate?: number | null;
  taxRate?: number | null;
};

type LineMetadataRecord = {
  lineMode?: string;
  customLine?: boolean | null;
  priceMode?: string;
  taxRateId?: string;
  priceId?: string;
  productTitle?: string;
  productSku?: string;
  productThumbnail?: string;
  variantTitle?: string;
  variantSku?: string;
  variantThumbnail?: string;
  serviceTitle?: string;
  serviceScope?: string | null;
};

type CatalogSnapshotRecord = Record<string, unknown> & {
  product?: Record<string, unknown> | null;
  variant?: Record<string, unknown> | null;
  service?: Record<string, unknown> | null;
};

type SnapshotEntity = {
  defaultUnit?: string | null;
  default_unit?: string | null;
  defaultSalesUnit?: string | null;
  default_sales_unit?: string | null;
  defaultSalesUnitQuantity?: number | null;
  default_sales_unit_quantity?: number | null;
  title?: string;
  sku?: string;
  thumbnailUrl?: string;
  thumbnail_url?: string;
  taxRate?: number | null;
  taxRateId?: string;
};

type SalesLineDialogProps = {
  open: boolean;
  kind: "order" | "quote";
  documentId?: string;
  currencyCode: string | null | undefined;
  documentUpdatedAt?: string | null;
  /** The document's customer and channel; without a customer no price is preselected. */
  customerId?: string | null;
  channelId?: string | null;
  organizationId: string | null;
  tenantId: string | null;
  initialLine?: SalesLineRecord | null;
  shippedQuantity?: number;
  /**
   * Whether `shippedQuantity` reflects a fully resolved shipment state. Defaults
   * to `true` so callers that genuinely know the value keep working; pass `false`
   * while the host is still loading shipments or after the load failed, and the
   * dialog locks pricing instead of assuming the line is unshipped.
   */
  shippedQuantityResolved?: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved?: () => Promise<void> | void;
  onDraftSaved?: (payload: Record<string, unknown>, lineId: string | null) => Promise<void> | void;
};

const defaultForm = (currencyCode?: string | null): LineFormState => ({
  lineMode: "product",
  productId: null,
  variantId: null,
  serviceId: null,
  quantity: "1",
  quantityUnit: null,
  priceId: null,
  priceMode: "gross",
  unitPrice: "",
  taxRate: null,
  taxRateId: null,
  name: "",
  currencyCode: currencyCode ?? null,
  catalogSnapshot: null,
  customFieldSetId: null,
  statusEntryId: null,
});

const OPTIONAL_CATALOG_SERVICE_HEADERS = {
  "x-om-forbidden-redirect": "0",
  "x-om-unauthorized-redirect": "0",
};

function buildPriceScopeReason(
  item: Record<string, unknown>,
  t: (k: string, f: string) => string,
): {
  reason: string | null;
  tags: string[];
} {
  const tags: string[] = [];
  const add = (key: string) => tags.push(key);
  if (item.channel_id || item.channelId)
    add(t("sales.documents.items.priceScope.channel", "Channel"));
  if (item.offer_id || item.offerId)
    add(t("sales.documents.items.priceScope.offer", "Offer"));
  if (item.variant_id || item.variantId)
    add(t("sales.documents.items.priceScope.variant", "Variant"));
  if (item.customer_group_id || item.customerGroupId)
    add(t("sales.documents.items.priceScope.customerGroup", "Customer group"));
  if (item.customer_id || item.customerId)
    add(t("sales.documents.items.priceScope.customer", "Customer"));
  if (item.user_group_id || item.userGroupId)
    add(t("sales.documents.items.priceScope.userGroup", "User group"));
  if (item.user_id || item.userId)
    add(t("sales.documents.items.priceScope.user", "User"));
  const minQty = normalizeNumber((item as ApiPriceItem).min_quantity, Number.NaN);
  const maxQty = normalizeNumber((item as ApiPriceItem).max_quantity, Number.NaN);
  if (Number.isFinite(minQty) || Number.isFinite(maxQty)) {
    add(t("sales.documents.items.priceScope.quantity", "Quantity"));
  }
  if ((item as ApiPriceItem).starts_at || (item as ApiPriceItem).ends_at) {
    add(t("sales.documents.items.priceScope.schedule", "Scheduled"));
  }
  if (tags.length === 0) return { reason: null, tags };
  return { reason: tags.join(" • "), tags };
}

function buildPlaceholder(label?: string | null) {
  return (
    <div className="flex h-8 w-8 items-center justify-center rounded border bg-muted text-xs uppercase text-muted-foreground">
      {(label ?? "").slice(0, 2) || "•"}
    </div>
  );
}

function normalizeUnitCode(value: unknown): string | null {
  return canonicalizeUnitCode(value);
}

function getRecordBoolean(
  record: Record<string, unknown>,
  fallback: boolean,
  ...keys: string[]
): boolean {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === "boolean") return val;
  }
  return fallback;
}

function getUomProductFields(item: Record<string, unknown>) {
  return {
    defaultUnit: normalizeUnitCode(item.default_unit ?? item.defaultUnit),
    defaultSalesUnit: normalizeUnitCode(
      item.default_sales_unit ?? item.defaultSalesUnit,
    ),
    defaultSalesUnitQuantity: normalizeNumber(
      item.default_sales_unit_quantity ?? item.defaultSalesUnitQuantity,
      Number.NaN,
    ),
  };
}

function getUomConversionFields(row: Record<string, unknown>) {
  return {
    unitCode: normalizeUnitCode(row.unit_code ?? row.unitCode),
    isActive: getRecordBoolean(row, true, "is_active", "isActive"),
    toBaseFactor: normalizeNumber(
      row.to_base_factor ?? row.toBaseFactor,
      Number.NaN,
    ),
  };
}

function normalizeQuantityPreview(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 1_000_000) / 1_000_000;
}

function normalizeUnitPriceInputValue(value: DecimalInput, source: DecimalInput): string {
  return roundMoney(value, resolveMoneyDecimalPlaces(source));
}

function mapProductOption(item: Record<string, unknown>): ProductOption | null {
  const id = typeof item.id === "string" ? item.id : null;
  if (!id) return null;
  const productItem = item as ApiProductItem;
  const title =
    typeof item.title === "string"
      ? item.title
      : typeof productItem.name === "string"
        ? productItem.name
        : id;
  const sku = typeof productItem.sku === "string" ? productItem.sku : null;
  const thumbnail =
    typeof productItem.default_media_url === "string"
      ? productItem.default_media_url
      : typeof productItem.defaultMediaUrl === "string"
        ? productItem.defaultMediaUrl
        : null;
  const pricing =
    typeof productItem.pricing === "object" && productItem.pricing
      ? productItem.pricing
      : null;
  const metadata =
    typeof productItem.metadata === "object" && productItem.metadata
      ? productItem.metadata
      : null;
  const pricingMeta = pricing as ApiPricingMetadata | null;
  const metaMeta = metadata as ApiPricingMetadata | null;
  const pricingTaxRateId =
    typeof pricingMeta?.tax_rate_id === "string" &&
    pricingMeta.tax_rate_id.trim().length
      ? pricingMeta.tax_rate_id.trim()
      : typeof pricingMeta?.taxRateId === "string" &&
          pricingMeta.taxRateId.trim().length
        ? pricingMeta.taxRateId.trim()
        : null;
  const metaTaxRateId =
    typeof metaMeta?.taxRateId === "string" && metaMeta.taxRateId.trim().length
      ? metaMeta.taxRateId.trim()
      : typeof metaMeta?.tax_rate_id === "string" &&
          metaMeta.tax_rate_id.trim().length
        ? metaMeta.tax_rate_id.trim()
        : null;
  const taxRateValue = normalizeNumber(
    pricingMeta?.tax_rate ??
      pricingMeta?.taxRate ??
      productItem.tax_rate ??
      productItem.taxRate,
    Number.NaN,
  );
  const uomFields = getUomProductFields(item);
  return {
    id,
    title,
    sku,
    thumbnailUrl: thumbnail,
    taxRateId: pricingTaxRateId ?? metaTaxRateId ?? null,
    taxRate: Number.isFinite(taxRateValue) ? taxRateValue : null,
    defaultUnit: uomFields.defaultUnit,
    defaultSalesUnit: uomFields.defaultSalesUnit,
    defaultSalesUnitQuantity: Number.isFinite(uomFields.defaultSalesUnitQuantity)
      ? uomFields.defaultSalesUnitQuantity
      : null,
  };
}

function mapServiceOption(item: Record<string, unknown>): ServiceOption | null {
  const id = typeof item.id === "string" ? item.id : null;
  if (!id) return null;
  const title = typeof item.title === "string" && item.title.trim().length ? item.title : id;
  const priceAmount = toExactAmount(item.defaultPriceAmount ?? item.default_price_amount);
  const currency =
    typeof item.defaultPriceCurrencyCode === "string"
      ? item.defaultPriceCurrencyCode
      : typeof item.default_price_currency_code === "string"
        ? item.default_price_currency_code
        : null;
  const mediaUrl =
    typeof item.defaultMediaUrl === "string"
      ? item.defaultMediaUrl
      : typeof item.default_media_url === "string"
        ? item.default_media_url
        : null;
  return {
    id,
    title,
    description: typeof item.description === "string" ? item.description : null,
    scope: typeof item.scope === "string" ? item.scope : null,
    defaultPriceAmount: priceAmount,
    defaultPriceCurrencyCode: currency,
    defaultMediaUrl: mediaUrl,
    workRequirements: Array.isArray(item.workRequirements)
      ? item.workRequirements
      : Array.isArray(item.work_requirements)
        ? item.work_requirements
        : [],
  };
}

export function LineItemDialog({
  open,
  kind,
  documentId,
  currencyCode,
  documentUpdatedAt,
  customerId,
  channelId,
  organizationId,
  tenantId,
  initialLine,
  shippedQuantity = 0,
  shippedQuantityResolved = true,
  onOpenChange,
  onSaved,
  onDraftSaved,
}: SalesLineDialogProps) {
  const t = useT();
  const locale = useLocale();
  // These fields are hand-rolled text inputs, so the raw string a user typed reaches the
  // submit handler. It carries the separator the surrounding UI displays, which follows the
  // application locale — `110,70` under Polish (issue #5552). A blank field keeps its old
  // "must be greater than 0" message; only genuinely unparseable input returns null.
  const parseUserNumber = React.useCallback(
    (value: unknown): number | null => {
      if (value == null) return 0;
      if (typeof value === "number") return Number.isFinite(value) ? value : null;
      if (typeof value !== "string") return null;
      if (!value.trim()) return 0;
      return parseLocaleNumber(value, locale);
    },
    [locale],
  );
  const parseUserDecimal = React.useCallback(
    (value: unknown): string | null => {
      if (value == null) return "0";
      if (typeof value === "number") return Number.isFinite(value) ? decimalToString(value) : null;
      if (typeof value !== "string") return null;
      if (!value.trim()) return "0";
      return parseLocaleDecimal(value, locale);
    },
    [locale],
  );
  const numberExample = React.useMemo(() => {
    try {
      return new Intl.NumberFormat(locale, {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }).format(110.7);
    } catch {
      return "110.70";
    }
  }, [locale]);
  const loadDecimalPlacesForCurrency = useCurrencyDecimalPlacesLoader();
  const scope = useOrganizationScopeDetail();
  const resolvedOrganizationId = organizationId ?? scope.organizationId ?? null;
  const resolvedTenantId = tenantId ?? scope.tenantId ?? null;
  const [initialValues, setInitialValues] = React.useState<LineFormState>(() =>
    defaultForm(currencyCode),
  );
  const [lineMode, setLineMode] = React.useState<"product" | "service" | "custom">(
    defaultForm(currencyCode).lineMode,
  );
  const [productOption, setProductOption] =
    React.useState<ProductOption | null>(null);
  const [serviceOption, setServiceOption] =
    React.useState<ServiceOption | null>(null);
  const [variantOption, setVariantOption] =
    React.useState<VariantOption | null>(null);
  const [priceOptions, setPriceOptions] = React.useState<PriceOption[]>([]);
  const [priceLoading, setPriceLoading] = React.useState(false);
  const [formResetKey, setFormResetKey] = React.useState(0);
  const [editingId, setEditingId] = React.useState<string | null>(null);
  const [taxRates, setTaxRates] = React.useState<TaxRateOption[]>([]);
  const [lineStatuses, setLineStatuses] = React.useState<StatusOption[]>([]);
  const [unitOptions, setUnitOptions] = React.useState<UnitOption[]>([]);
  const [orgUnitOptions, setOrgUnitOptions] = React.useState<OrgUnitOption[]>([]);
  const orgUnitOptionsRef = React.useRef<OrgUnitOption[]>([]);
  const customUnitDatalistId = React.useId();
  const [deletedCatalogReference, setDeletedCatalogReference] =
    React.useState(false);
  const [, setLineStatusLoading] = React.useState(false);
  const productOptionsRef = React.useRef<Map<string, ProductOption>>(new Map());
  const serviceOptionsRef = React.useRef<Map<string, ServiceOption>>(new Map());
  const variantOptionsRef = React.useRef<Map<string, VariantOption>>(new Map());
  const selectedProductIdRef = React.useRef<string | null>(null);
  const taxRatesRef = React.useRef<TaxRateOption[]>([]);
  const defaultTaxRateRef = React.useRef<TaxRateOption | null>(null);
  const taxRatesRequestRef = React.useRef<Promise<TaxRateOption[] | null> | null>(null);
  const dialogContentRef = React.useRef<HTMLDivElement | null>(null);
  const [buyerPriceId, setBuyerPriceId] = React.useState<string | null>(null);
  const buyerPriceRef = React.useRef<
    (BuyerPrice & { productId: string; variantId: string | null }) | null
  >(null);
  const loadPricesRequestIdRef = React.useRef(0);
  const [productSelectionCount, setProductSelectionCount] = React.useState(0);
  /** What the dialog itself put into the form; a form that differs from it was edited by the operator. */
  const autoPriceRef = React.useRef<{
    priceId: string;
    priceMode: "net" | "gross";
    unitPrice: string;
  } | null>(null);
  const buyerPriceScopeKey = `${resolvedTenantId ?? ""}:${resolvedOrganizationId ?? ""}`;

  React.useEffect(() => {
    if (!open || !customerId) {
      buyerPriceRef.current = null;
      setBuyerPriceId(null);
      if (!open) autoPriceRef.current = null;
    }
  }, [customerId, open]);

  const resourcePath = React.useMemo(
    () => (kind === "order" ? "sales/order-lines" : "sales/quote-lines"),
    [kind],
  );
  // A line the caller has not resolved shipment state for is treated as shipped:
  // the server rejects pricing changes on shipped lines, so guessing "unshipped"
  // from a pending or failed shipments load hands the user an edit that cannot
  // be saved. A brand-new line has no shipments by construction.
  const hasExistingLine = Boolean(initialLine);
  const shipmentStateUnknown = kind === "order" && hasExistingLine && !shippedQuantityResolved;
  const isShippedOrderLine =
    kind === "order" &&
    hasExistingLine &&
    (shipmentStateUnknown || shippedQuantity > 0);
  // While the shipments read is unresolved the shipped quantity is unknown, so the
  // only safe floor for a quantity edit is the quantity already stored on the line:
  // whatever turns out to be shipped can never exceed it. Raising stays allowed,
  // exactly as it is once the state resolves.
  const storedQuantity = Number(initialLine?.quantity ?? 0);
  const safeStoredQuantity = Number.isFinite(storedQuantity) ? storedQuantity : 0;
  const quantityFloor = shipmentStateUnknown ? safeStoredQuantity : shippedQuantity;
  const documentKey = kind === "order" ? "orderId" : "quoteId";
  const customFieldEntityId =
    kind === "order" ? E.sales.sales_order_line : E.sales.sales_quote_line;

  const taxRateMap = React.useMemo(
    () =>
      taxRates.reduce<Map<string, TaxRateOption>>((acc, rate) => {
        acc.set(rate.id, rate);
        return acc;
      }, new Map()),
    [taxRates],
  );

  const findTaxRateIdByValue = React.useCallback(
    (value: number | null | undefined): string | null => {
      const numeric = normalizeNumber(value, Number.NaN);
      if (!Number.isFinite(numeric)) return null;
      const match = taxRatesRef.current.find(
        (rate) =>
          Number.isFinite(rate.rate) &&
          Math.abs((rate.rate as number) - numeric) < 0.0001,
      );
      return match?.id ?? null;
    },
    [],
  );

  const resolveTaxSelection = React.useCallback(
    (
      source?: { taxRateId?: string | null; taxRate?: number | null } | null,
    ) => {
      const taxRateId =
        typeof source?.taxRateId === "string" && source.taxRateId.trim().length
          ? source.taxRateId.trim()
          : null;
      const rateFromId = taxRateId
        ? normalizeNumber(taxRateMap.get(taxRateId)?.rate, Number.NaN)
        : Number.NaN;
      const numericRate = normalizeNumber(source?.taxRate, Number.NaN);
      const resolvedRateId =
        taxRateId ??
        (Number.isFinite(numericRate)
          ? findTaxRateIdByValue(numericRate)
          : null);
      const resolvedRate = Number.isFinite(rateFromId)
        ? rateFromId
        : Number.isFinite(numericRate)
          ? numericRate
          : null;
      return { taxRateId: resolvedRateId, taxRate: resolvedRate };
    },
    [findTaxRateIdByValue, taxRateMap],
  );

  const hasTaxMetadata = React.useCallback(
    (
      source?: { taxRateId?: string | null; taxRate?: number | null } | null,
    ) => {
      if (!source) return false;
      const id =
        typeof source.taxRateId === "string" ? source.taxRateId.trim() : "";
      if (id.length) return true;
      const numericRate = normalizeNumber(source.taxRate, Number.NaN);
      return Number.isFinite(numericRate);
    },
    [],
  );

  const resetForm = React.useCallback(
    (next?: Partial<LineFormState>) => {
      const base = { ...defaultForm(currencyCode), ...next };
      setInitialValues(base);
      setLineMode(base.lineMode);
      selectedProductIdRef.current = null;
      setProductOption(null);
      setServiceOption(null);
      setVariantOption(null);
      setPriceOptions([]);
      buyerPriceRef.current = null;
      setBuyerPriceId(null);
      autoPriceRef.current = null;
      setUnitOptions([]);
      setDeletedCatalogReference(false);
      setEditingId(null);
      setFormResetKey((prev) => prev + 1);
    },
    [currencyCode],
  );

  const closeDialog = React.useCallback(() => {
    onOpenChange(false);
    resetForm();
  }, [onOpenChange, resetForm]);

  const loadTaxRates = React.useCallback(async (isCurrent: () => boolean) => {
    try {
      const response = await apiCall<{
        items?: Array<Record<string, unknown>>;
      }>("/api/sales/tax-rates?pageSize=100", undefined, {
        fallback: { items: [] },
      });
      if (!response.ok) return null;
      const items = Array.isArray(response.result?.items)
        ? response.result.items
        : [];
      const parsed = items
        .map<TaxRateOption | null>((item) => mapTaxRateOption(item))
        .filter((entry): entry is TaxRateOption => Boolean(entry));
      if (!isCurrent()) return parsed;
      taxRatesRef.current = parsed;
      defaultTaxRateRef.current = parsed.find((rate) => rate.isDefault) ?? null;
      setTaxRates(parsed);
      return parsed;
    } catch (err) {
      if (!isCurrent()) return null;
      logger.error('sales.tax-rates.fetch', { err });
      reportTelemetryError(err, { module: 'sales', code: 'sales.tax_rates_fetch_failed' });
      taxRatesRef.current = [];
      defaultTaxRateRef.current = null;
      setTaxRates([]);
      return null;
    }
  }, []);

  const loadTaxRateById = React.useCallback(
    async (taxRateId: string): Promise<TaxRateOption | null> => {
      const response = await apiCall<{
        items?: Array<Record<string, unknown>>;
      }>(
        `/api/sales/tax-rates?id=${encodeURIComponent(taxRateId)}&pageSize=1`,
        undefined,
        { fallback: { items: [] } },
      );
      const items = Array.isArray(response.result?.items)
        ? response.result.items
        : [];
      return (
        items
          .map<TaxRateOption | null>((item) => mapTaxRateOption(item))
          .find((entry): entry is TaxRateOption => entry?.id === taxRateId) ??
        null
      );
    },
    [],
  );

  React.useEffect(() => {
    const selectedId =
      typeof initialValues.taxRateId === "string" && initialValues.taxRateId.trim().length
        ? initialValues.taxRateId.trim()
        : null;
    if (!selectedId || taxRates.some((rate) => rate.id === selectedId)) return;
    loadTaxRateById(selectedId)
      .then((selected) => {
        taxRatesRef.current = mergeTaxRateOptions(taxRatesRef.current, selected);
        setTaxRates((current) => mergeTaxRateOptions(current, selected));
      })
      .catch(() => {});
  }, [initialValues.taxRateId, loadTaxRateById, taxRates]);

  const loadProductOptionById = React.useCallback(
    async (productId: string): Promise<ProductOption | null> => {
      if (!productId) return null;
      const response = await apiCall<{
        items?: Array<Record<string, unknown>>;
      }>(
        `/api/catalog/products?id=${encodeURIComponent(productId)}&pageSize=1`,
        undefined,
        { fallback: { items: [] } },
      );
      const items = Array.isArray(response.result?.items)
        ? response.result.items
        : [];
      const matched =
        items.find((entry) => entry.id === productId) ?? items[0] ?? null;
      if (!matched) return null;
      const option = mapProductOption(matched);
      if (option) productOptionsRef.current.set(option.id, option);
      return option;
    },
    [],
  );

  const loadProductOptions = React.useCallback(
    async (query?: string): Promise<LookupSelectItem[]> => {
      const params = new URLSearchParams({ pageSize: "8" });
      if (query && query.trim().length) {
        params.set("search", query.trim());
      } else {
        params.set("sortField", "title");
      }
      const response = await apiCall<{
        items?: Array<Record<string, unknown>>;
      }>(`/api/catalog/products?${params.toString()}`, undefined, {
        fallback: { items: [] },
      });
      const items = Array.isArray(response.result?.items)
        ? (response.result?.items ?? [])
        : [];
      const mapped = items
        .map((item) => {
          const option = mapProductOption(item);
          if (!option) return null;
          return {
            id: option.id,
            title: option.title,
            subtitle: option.sku ?? undefined,
            icon: option.thumbnailUrl ? (
              <img
                src={option.thumbnailUrl}
                alt=""
                aria-hidden="true"
                className="h-8 w-8 rounded object-cover"
              />
            ) : (
              buildPlaceholder(option.title)
            ),
            option,
          } as LookupSelectItem & { option: ProductOption };
        })
        .filter(
          (entry): entry is LookupSelectItem & { option: ProductOption } =>
            Boolean(entry),
        );
      return mapped.map((entry) => {
        productOptionsRef.current.set(entry.option.id, entry.option);
        return entry;
      });
    },
    [],
  );

  const loadServiceOptionById = React.useCallback(
    async (serviceId: string): Promise<ServiceOption | null> => {
      if (!serviceId) return null;
      const response = await apiCall<{
        items?: Array<Record<string, unknown>>;
      }>(
        `/api/catalog/services?ids=${encodeURIComponent(serviceId)}&pageSize=1`,
        { headers: OPTIONAL_CATALOG_SERVICE_HEADERS },
        { fallback: { items: [] } },
      );
      const items = Array.isArray(response.result?.items)
        ? response.result.items
        : [];
      const matched =
        items.find((entry) => entry.id === serviceId) ?? items[0] ?? null;
      if (!matched) return null;
      const option = mapServiceOption(matched);
      if (option) serviceOptionsRef.current.set(option.id, option);
      return option;
    },
    [],
  );

  const loadServiceOptions = React.useCallback(
    async (query?: string): Promise<LookupSelectItem[]> => {
      const params = new URLSearchParams({ pageSize: "8", isActive: "true" });
      if (query && query.trim().length) params.set("search", query.trim());
      const response = await apiCall<{
        items?: Array<Record<string, unknown>>;
      }>(
        `/api/catalog/services?${params.toString()}`,
        { headers: OPTIONAL_CATALOG_SERVICE_HEADERS },
        { fallback: { items: [] } },
      );
      const items = Array.isArray(response.result?.items)
        ? (response.result?.items ?? [])
        : [];
      return items
        .filter((item) => Boolean(resolvedOrganizationId)
          && (item.organizationId ?? item.organization_id) === resolvedOrganizationId)
        .map((item) => {
          const option = mapServiceOption(item);
          if (!option) return null;
          serviceOptionsRef.current.set(option.id, option);
          const subtitle = buildServiceLookupSubtitle(
            option.title,
            option.scope,
            option.description,
          );
          return {
            id: option.id,
            title: option.title,
            subtitle,
            icon: option.defaultMediaUrl ? (
              <img
                src={option.defaultMediaUrl}
                alt=""
                aria-hidden="true"
                className="h-8 w-8 rounded object-cover"
              />
            ) : (
              buildPlaceholder(option.title)
            ),
          } as LookupSelectItem;
        })
        .filter((entry): entry is LookupSelectItem => Boolean(entry));
    },
    [resolvedOrganizationId],
  );

  const loadVariantOptions = React.useCallback(
    async (
      productId: string,
      fallbackThumbnail?: string | null,
    ): Promise<LookupSelectItem[]> => {
      if (!productId) return [];
      const response = await apiCall<{
        items?: Array<Record<string, unknown>>;
      }>(
        `/api/catalog/variants?productId=${encodeURIComponent(productId)}&pageSize=50`,
        undefined,
        { fallback: { items: [] } },
      );
      const items = Array.isArray(response.result?.items)
        ? response.result.items
        : [];
      return items
        .map((item) => {
          const id = typeof item.id === "string" ? item.id : null;
          if (!id) return null;
          const title = typeof item.name === "string" ? item.name : id;
          const variantItem = item as ApiVariantItem;
          const sku =
            typeof variantItem.sku === "string" ? variantItem.sku : null;
          const metadata =
            typeof variantItem.metadata === "object" && variantItem.metadata
              ? variantItem.metadata
              : null;
          const variantMeta = metadata as ApiPricingMetadata | null;
          const variantTaxRateId =
            typeof variantMeta?.taxRateId === "string" &&
            variantMeta.taxRateId.trim().length
              ? variantMeta.taxRateId.trim()
              : typeof variantMeta?.tax_rate_id === "string" &&
                  variantMeta.tax_rate_id.trim().length
                ? variantMeta.tax_rate_id.trim()
                : null;
          const variantTaxRate = normalizeNumber(
            variantItem.tax_rate ??
              variantItem.taxRate ??
              variantMeta?.tax_rate ??
              variantMeta?.taxRate,
            Number.NaN,
          );
          const thumbnail =
            typeof variantItem.default_media_url === "string"
              ? variantItem.default_media_url
              : typeof variantItem.thumbnailUrl === "string"
                ? variantItem.thumbnailUrl
                : (fallbackThumbnail ?? null);
          return {
            id,
            title,
            subtitle: sku ?? undefined,
            icon: thumbnail ? (
              <img
                src={thumbnail}
                alt=""
                aria-hidden="true"
                className="h-8 w-8 rounded object-cover"
              />
            ) : (
              buildPlaceholder(title)
            ),
            option: {
              id,
              title,
              sku,
              thumbnailUrl: thumbnail,
              taxRateId: variantTaxRateId,
              taxRate: Number.isFinite(variantTaxRate) ? variantTaxRate : null,
            } satisfies VariantOption,
          } as LookupSelectItem & { option: VariantOption };
        })
        .filter(
          (entry): entry is LookupSelectItem & { option: VariantOption } =>
            Boolean(entry),
        )
        .map((entry) => {
          variantOptionsRef.current.set(entry.option.id, entry.option);
          return entry;
        });
    },
    [],
  );

  const loadProductUnits = React.useCallback(
    async (
      productId: string | null,
      option: ProductOption | null,
    ): Promise<UnitOption[]> => {
      if (!productId) {
        setUnitOptions([]);
        return [];
      }
      const map = new Map<string, UnitOption>();
      let baseUnit = normalizeUnitCode(option?.defaultUnit);
      let defaultSalesUnit = normalizeUnitCode(option?.defaultSalesUnit);
      if (!baseUnit || !defaultSalesUnit) {
        try {
          const response = await apiCall<{
            items?: Array<Record<string, unknown>>;
          }>(
            `/api/catalog/products?id=${encodeURIComponent(productId)}&pageSize=1`,
            undefined,
            { fallback: { items: [] } },
          );
          const records = Array.isArray(response.result?.items)
            ? response.result.items
            : [];
          const matched =
            records.find((entry) => entry.id === productId) ??
            records[0] ??
            null;
          if (matched) {
            const matchedUom = getUomProductFields(matched);
            baseUnit = baseUnit ?? matchedUom.defaultUnit;
            defaultSalesUnit = defaultSalesUnit ?? matchedUom.defaultSalesUnit;
          }
        } catch (err) {
          logger.error('sales.document.items.loadProductUnits.hydration', { err });
        }
      }
      if (baseUnit) {
        map.set(baseUnit, { code: baseUnit, toBaseFactor: 1, isBase: true });
      }
      try {
        const response = await apiCall<{
          items?: Array<Record<string, unknown>>;
        }>(
          `/api/catalog/product-unit-conversions?productId=${encodeURIComponent(productId)}&pageSize=100`,
          undefined,
          { fallback: { items: [] } },
        );
        const rows = Array.isArray(response.result?.items)
          ? response.result.items
          : [];
        for (const row of rows) {
          const conv = getUomConversionFields(row);
          if (!conv.unitCode) continue;
          if (!conv.isActive) continue;
          map.set(conv.unitCode, {
            code: conv.unitCode,
            toBaseFactor:
              Number.isFinite(conv.toBaseFactor) && conv.toBaseFactor > 0
                ? conv.toBaseFactor
                : null,
            isBase: baseUnit ? conv.unitCode === baseUnit : false,
          });
        }
      } catch (err) {
        logger.error('sales.document.items.loadUnits', { err });
      }
      if (defaultSalesUnit && !map.has(defaultSalesUnit)) {
        map.set(defaultSalesUnit, {
          code: defaultSalesUnit,
          toBaseFactor: baseUnit && defaultSalesUnit === baseUnit ? 1 : null,
          isBase: baseUnit ? defaultSalesUnit === baseUnit : false,
        });
      }
      const nextOptions = Array.from(map.values()).sort((left, right) =>
        left.code.localeCompare(right.code),
      );
      setUnitOptions(nextOptions);
      return nextOptions;
    },
    [],
  );

  const loadPrices = React.useCallback(
    async (
      productId: string | null,
      variantId: string | null,
      quantity?: string | number | null,
      quantityUnit?: string | null,
    ) => {
      if (!productId) {
        loadPricesRequestIdRef.current += 1;
        setPriceOptions([]);
        return [];
      }
      const requestId = ++loadPricesRequestIdRef.current;
      setPriceLoading(true);
      try {
        const params = new URLSearchParams({ productId, pageSize: "20" });
        if (variantId) params.set("variantId", variantId);
        const quantityValue = parseUserNumber(quantity) ?? Number.NaN;
        if (Number.isFinite(quantityValue) && quantityValue > 0) {
          params.set("quantity", String(quantityValue));
        }
        const quantityUnitCode = normalizeUnitCode(quantityUnit);
        if (quantityUnitCode) {
          params.set("quantityUnit", quantityUnitCode);
        }
        const response = await apiCall<{
          items?: Array<Record<string, unknown>>;
        }>(`/api/catalog/prices?${params.toString()}`, undefined, {
          fallback: { items: [] },
        });
        const items = Array.isArray(response.result?.items)
          ? [...response.result.items]
          : [];
        /** The list is one page of variant-level rows, so the customer's row can be missing from it. */
        const buyerPrice =
          buyerPriceRef.current?.productId === productId &&
          buyerPriceRef.current.variantId === variantId
            ? buyerPriceRef.current
            : null;
        if (buyerPrice && !items.some((item) => item.id === buyerPrice.priceId)) {
          const buyerRow = await apiCall<{
            items?: Array<Record<string, unknown>>;
          }>(
            `/api/catalog/prices?ids=${encodeURIComponent(buyerPrice.priceId)}&pageSize=1`,
            undefined,
            { fallback: { items: [] } },
          );
          items.unshift(...(buyerRow.result?.items ?? []));
        }
        const mapped: PriceOption[] = items
          .map((item) => {
            const id = typeof item.id === "string" ? item.id : null;
            if (!id) return null;
            const amountNet = toExactAmount(
              (item as ApiPriceItem).unit_price_net,
            );
            const amountGross = toExactAmount(
              (item as ApiPriceItem).unit_price_gross,
            );
            const currency =
              typeof (item as ApiPriceItem).currency_code === "string"
                ? (item as ApiPriceItem).currency_code
                : typeof (item as ApiPriceItem).currencyCode === "string"
                  ? (item as ApiPriceItem).currencyCode
                  : null;
            const isBuyerPrice = id === buyerPrice?.priceId;
            const displayMode = isBuyerPrice
              ? buyerPrice?.priceMode === "net"
                ? "excluding-tax"
                : "including-tax"
              : (item as ApiPriceItem).display_mode === "including-tax" ||
              (item as ApiPriceItem).display_mode === "excluding-tax"
                ? (item as ApiPriceItem).display_mode
                : (item as ApiPriceItem).displayMode === "including-tax" ||
                    (item as ApiPriceItem).displayMode === "excluding-tax"
                  ? (item as ApiPriceItem).displayMode
                  : null;
            const taxRateRaw = normalizeNumber(
              (item as ApiPriceItem).tax_rate,
              Number.NaN,
            );
            const taxRate = Number.isFinite(taxRateRaw) ? taxRateRaw : null;
            const priceKindId =
              typeof (item as ApiPriceItem).price_kind_id === "string"
                ? (item as ApiPriceItem).price_kind_id
                : typeof (item as ApiPriceItem).priceKindId === "string"
                  ? (item as ApiPriceItem).priceKindId
                  : null;
            const priceKindTitle =
              typeof (item as ApiPriceItem).price_kind_title === "string"
                ? (item as ApiPriceItem).price_kind_title
                : typeof (item as ApiPriceItem).priceKindTitle === "string"
                  ? (item as ApiPriceItem).priceKindTitle
                  : typeof (item as ApiPriceItem).price_kind === "object" &&
                      item &&
                      typeof (item as ApiPriceItem).price_kind?.title === "string"
                    ? (item as ApiPriceItem).price_kind!.title
                    : typeof (item as ApiPriceItem).price_kind === "object" &&
                        item &&
                        typeof (item as ApiPriceItem).price_kind?.name === "string"
                      ? (item as ApiPriceItem).price_kind!.name
                      : null;
            const priceKindCode =
              typeof (item as ApiPriceItem).price_kind_code === "string"
                ? (item as ApiPriceItem).price_kind_code
                : typeof (item as ApiPriceItem).priceKindCode === "string"
                  ? (item as ApiPriceItem).priceKindCode
                  : typeof (item as ApiPriceItem).price_kind === "object" &&
                      item &&
                      typeof (item as ApiPriceItem).price_kind?.code === "string"
                    ? (item as ApiPriceItem).price_kind!.code
                    : null;
            const resolvedPriceKindTitle =
              priceKindTitle ??
              priceKindCode ??
              (typeof (item as ApiPriceItem).kind === "string"
                ? (item as ApiPriceItem).kind
                : null);
            const labelParts = [
              displayMode === "including-tax" &&
              amountGross !== null &&
              currency
                ? formatMoney(amountGross, currency, locale)
                : null,
              displayMode === "excluding-tax" && amountNet !== null && currency
                ? formatMoney(amountNet, currency, locale)
                : null,
              displayMode
                ? displayMode === "including-tax"
                  ? t("sales.documents.items.priceGross", "Gross")
                  : t("sales.documents.items.priceNet", "Net")
                : null,
            ].filter(Boolean);
            const { reason, tags } = buildPriceScopeReason(
              item,
              (key, fallback) => t(key, fallback),
            );
            const label =
              labelParts.length > 0
                ? labelParts.join(" • ")
                : amountGross !== null && currency
                  ? formatMoney(amountGross, currency, locale)
                  : amountNet !== null && currency
                    ? formatMoney(amountNet, currency, locale)
                    : id;
            return {
              id,
              amountNet: amountNet ?? null,
              amountGross: amountGross ?? null,
              currencyCode: currency,
              displayMode: displayMode as PriceOption["displayMode"],
              taxRate: Number.isFinite(taxRate) ? taxRate : null,
              label,
              priceKindId,
              priceKindTitle: resolvedPriceKindTitle ?? null,
              priceKindCode: priceKindCode ?? null,
              scopeReason: reason,
              scopeTags: tags,
              isBuyerPrice,
            } as PriceOption;
          })
          .filter((entry): entry is PriceOption => Boolean(entry))
          .filter(
            (entry) =>
              resolveCatalogPriceAmountExact(
                entry.amountNet,
                entry.amountGross,
                entry.displayMode === "excluding-tax" ? "net" : "gross",
              ) !== null,
          );
        if (requestId === loadPricesRequestIdRef.current) {
          setPriceOptions(mapped);
        }
        return mapped;
      } catch (err) {
        logger.error('sales.document.items.loadPrices', { err });
        return [];
      } finally {
        if (requestId === loadPricesRequestIdRef.current) {
          setPriceLoading(false);
        }
      }
    },
    [locale, parseUserNumber, t],
  );

  const selectPriceAfterRefresh = React.useCallback(
    (
      prices: PriceOption[],
      currentPriceId: string | null,
      currentPriceKindId: string | null,
    ): PriceOption | null => {
      if (!prices.length) return null;
      if (currentPriceId) {
        const sameId = prices.find((entry) => entry.id === currentPriceId);
        if (sameId) return sameId;
      }
      if (currentPriceKindId) {
        const sameKind = prices.find(
          (entry) => entry.priceKindId === currentPriceKindId,
        );
        if (sameKind) return sameKind;
      }
      return null;
    },
    [],
  );

  const resolveUnitPriceFactor = React.useCallback(
    (quantityUnit: string | null | undefined): number => {
      const normalized = normalizeUnitCode(quantityUnit);
      if (!normalized) return 1;
      const unit = unitOptions.find((entry) => entry.code === normalized) ?? null;
      const factor = normalizeNumber(unit?.toBaseFactor, Number.NaN);
      if (!Number.isFinite(factor) || factor <= 0) return 1;
      return factor;
    },
    [unitOptions],
  );

  const convertUnitPriceForUnitChange = React.useCallback(
    (
      rawUnitPrice: unknown,
      fromUnit: string | null | undefined,
      toUnit: string | null | undefined,
    ): string | null => {
      const amount = parseUserDecimal(rawUnitPrice);
      if (amount === null || compareDecimals(amount, 0) <= 0) return null;
      const fromCode = normalizeUnitCode(fromUnit);
      const toCode = normalizeUnitCode(toUnit);
      if (!fromCode || !toCode || fromCode === toCode) return null;
      const fromFactor = resolveUnitPriceFactor(fromCode);
      const toFactor = resolveUnitPriceFactor(toCode);
      if (
        !Number.isFinite(fromFactor) ||
        !Number.isFinite(toFactor) ||
        fromFactor <= 0 ||
        toFactor <= 0
      ) {
        return null;
      }
      const convertedAmount = divideDecimals(
        multiplyDecimals(amount, toFactor),
        fromFactor,
        resolveMoneyDecimalPlaces(amount),
      );
      if (compareDecimals(convertedAmount, 0) <= 0) return null;
      return formatLocaleDecimalInput(
        normalizeUnitPriceInputValue(convertedAmount, amount),
        locale,
      );
    },
    [locale, parseUserDecimal, resolveUnitPriceFactor],
  );

  const buildCatalogUnitPrice = React.useCallback(
    (selected: PriceOption, quantityUnit: string | null | undefined) => {
      const priceMode: "net" | "gross" =
        selected.displayMode === "excluding-tax" ? "net" : "gross";
      const amountPerBaseUnit =
        resolveCatalogPriceAmountExact(
          selected.amountNet,
          selected.amountGross,
          priceMode,
        ) ?? "0";
      const amount = multiplyDecimals(
        amountPerBaseUnit,
        resolveUnitPriceFactor(quantityUnit),
      );
      return {
        priceMode,
        unitPrice: formatLocaleDecimalInput(
          normalizeUnitPriceInputValue(amount, amountPerBaseUnit),
          locale,
        ),
      };
    },
    [locale, resolveUnitPriceFactor],
  );

  const isAutoPrice = React.useCallback(
    (values: Record<string, unknown> | undefined) => {
      const auto = autoPriceRef.current;
      return (
        auto !== null &&
        values?.priceId === auto.priceId &&
        values?.priceMode === auto.priceMode &&
        values?.unitPrice === auto.unitPrice
      );
    },
    [],
  );

  const isPickedCatalogPrice = React.useCallback(
    (values: Record<string, unknown> | undefined) => {
      const selected = priceOptions.find((entry) => entry.id === values?.priceId);
      if (!selected || isAutoPrice(values)) return false;
      const catalogPrice = buildCatalogUnitPrice(
        selected,
        typeof values?.quantityUnit === "string" ? values.quantityUnit : null,
      );
      const current = parseUserDecimal(values?.unitPrice);
      const expected = parseUserDecimal(catalogPrice.unitPrice);
      return (
        current !== null &&
        expected !== null &&
        values?.priceMode === catalogPrice.priceMode &&
        compareDecimals(current, expected) === 0
      );
    },
    [buildCatalogUnitPrice, isAutoPrice, parseUserDecimal, priceOptions],
  );

  const applyPriceSelection = React.useCallback(
    (
      selected: PriceOption | null,
      setFormValue: ((id: string, value: unknown) => void) | undefined,
      options?: {
        fallbackTaxSource?: { taxRateId?: string | null; taxRate?: number | null } | null;
        quantityUnit?: string | null;
        auto?: boolean;
      },
    ) => {
      if (!setFormValue) return;
      autoPriceRef.current = null;
      if (selected) {
        const { priceMode, unitPrice } = buildCatalogUnitPrice(
          selected,
          options?.quantityUnit,
        );
        if (options?.auto) {
          autoPriceRef.current = { priceId: selected.id, priceMode, unitPrice };
        }
        const keepProductTax = options?.auto && selected.taxRate === null;
        const tax =
          keepProductTax
            ? resolveTaxSelection(options?.fallbackTaxSource)
            : {
                taxRate: selected.taxRate,
                taxRateId: findTaxRateIdByValue(selected.taxRate),
              };
        setFormValue("priceId", selected.id);
        setFormValue("priceMode", priceMode);
        setFormValue("unitPrice", unitPrice);
        setFormValue("taxRate", tax.taxRate ?? null);
        setFormValue("taxRateId", tax.taxRateId);
        setFormValue(
          "currencyCode",
          selected.currencyCode ?? currencyCode ?? null,
        );
        return;
      }
      const fallbackTax = resolveTaxSelection(options?.fallbackTaxSource ?? null);
      setFormValue("taxRate", fallbackTax.taxRate ?? null);
      setFormValue("taxRateId", fallbackTax.taxRateId ?? null);
    },
    [buildCatalogUnitPrice, currencyCode, findTaxRateIdByValue, resolveTaxSelection],
  );

  const buildBuyerPriceQuery = React.useCallback(
    (values: Record<string, unknown> | undefined): string | null => {
      const documentCurrency = normalizeCurrencyCode(currencyCode);
      if (!customerId || !documentCurrency || typeof values?.productId !== "string") return null;
      const unitCode = normalizeUnitCode(values.quantityUnit);
      const unitFactor = unitCode
        ? normalizeNumber(
            unitOptions.find((entry) => entry.code === unitCode)?.toBaseFactor,
            Number.NaN,
          )
        : 1;
      const quantity = normalizeQuantityPreview(
        (parseUserNumber(values.quantity) ?? Number.NaN) * unitFactor,
      );
      if (quantity <= 0) return null;
      const params = new URLSearchParams({
        kind,
        customerId,
        currencyCode: documentCurrency,
        productId: values.productId,
        quantity: String(quantity),
      });
      if (typeof values.variantId === "string") params.set("variantId", values.variantId);
      if (channelId) params.set("channelId", channelId);
      return params.toString();
    },
    [channelId, currencyCode, customerId, kind, parseUserNumber, unitOptions],
  );

  const loadBuyerPriceOption = React.useCallback(
    async (
      price: BuyerPrice | null,
      values: Record<string, unknown> | undefined,
    ): Promise<PriceOption | null> => {
      const productId = typeof values?.productId === "string" ? values.productId : null;
      const variantId = typeof values?.variantId === "string" ? values.variantId : null;
      buyerPriceRef.current = price && productId ? { ...price, productId, variantId } : null;
      setBuyerPriceId(price?.priceId ?? null);
      if (!price) return null;
      const prices = await loadPrices(
        productId,
        variantId,
        typeof values?.quantity === "string" || typeof values?.quantity === "number"
          ? values.quantity
          : 1,
        typeof values?.quantityUnit === "string" ? values.quantityUnit : null,
      );
      return prices.find((entry) => entry.isBuyerPrice) ?? null;
    },
    [loadPrices],
  );

  const preselectBuyerPrice = React.useCallback(
    (
      option: PriceOption | null,
      values: Record<string, unknown> | undefined,
      setFormValue: ((id: string, value: unknown) => void) | undefined,
    ) => {
      const isAuto = isAutoPrice(values);
      const isEmpty = !values?.priceId && !String(values?.unitPrice ?? "").trim();
      if (!isAuto && !isEmpty) return;
      const fallbackTaxSource = hasTaxMetadata(variantOption) ? variantOption : productOption;
      if (option) {
        applyPriceSelection(option, setFormValue, {
          auto: true,
          fallbackTaxSource,
          quantityUnit:
            typeof values?.quantityUnit === "string" ? values.quantityUnit : null,
        });
      } else if (isAuto) {
        autoPriceRef.current = null;
        setFormValue?.("priceId", null);
        setFormValue?.("unitPrice", "");
        const fallbackTax = resolveTaxSelection(fallbackTaxSource);
        setFormValue?.("taxRate", fallbackTax.taxRate ?? null);
        setFormValue?.("taxRateId", fallbackTax.taxRateId);
      }
    },
    [applyPriceSelection, hasTaxMetadata, isAutoPrice, productOption, resolveTaxSelection, variantOption],
  );

  const commitVariantSelection = React.useCallback(
    ({
      variantId,
      productId,
      product,
      values,
      setFormValue,
    }: {
      variantId: string | null;
      productId: string | null;
      product: ProductOption | null;
      values: Record<string, unknown> | undefined;
      setFormValue: ((id: string, value: unknown) => void) | undefined;
    }) => {
      const selectedOption = variantId
        ? (variantOptionsRef.current.get(variantId) ?? null)
        : null;
      setVariantOption(selectedOption);
      setFormValue?.("variantId", variantId);
      const existingName = typeof values?.name === "string" ? values.name : "";
      if (!existingName.trim()) {
        setFormValue?.(
          "name",
          selectedOption?.title ?? product?.title ?? existingName,
        );
      }
      const taxSource = hasTaxMetadata(selectedOption)
        ? selectedOption
        : hasTaxMetadata(product)
          ? product
          : null;
      if (taxSource) {
        const taxSelection = resolveTaxSelection(taxSource);
        setFormValue?.("taxRate", taxSelection.taxRate ?? null);
        setFormValue?.("taxRateId", taxSelection.taxRateId ?? null);
      }
      const prevSnapshot =
        typeof values?.catalogSnapshot === "object" && values.catalogSnapshot
          ? (values.catalogSnapshot as Record<string, unknown>)
          : null;
      if (variantId) {
        setFormValue?.("catalogSnapshot", {
          ...(prevSnapshot ?? {}),
          variant: {
            id: variantId,
            title: selectedOption?.title ?? null,
            sku: selectedOption?.sku ?? null,
            thumbnailUrl: selectedOption?.thumbnailUrl ?? null,
          },
        });
      } else if (prevSnapshot) {
        const snapshot = { ...prevSnapshot };
        if ("variant" in snapshot)
          delete (snapshot as CatalogSnapshotRecord).variant;
        setFormValue?.(
          "catalogSnapshot",
          Object.keys(snapshot).length ? snapshot : null,
        );
      } else {
        setFormValue?.("catalogSnapshot", null);
      }
      if (productId) {
        const currentQuantity =
          typeof values?.quantity === "string" || typeof values?.quantity === "number"
            ? values.quantity
            : 1;
        const currentQuantityUnit =
          typeof values?.quantityUnit === "string" ? values.quantityUnit : null;
        void loadPrices(
          productId,
          variantId,
          currentQuantity,
          currentQuantityUnit,
        );
      }
    },
    [hasTaxMetadata, loadPrices, resolveTaxSelection],
  );

  const autoSelectSoleVariant = React.useCallback(
    async ({
      productId,
      product,
      values,
      setFormValue,
    }: {
      productId: string;
      product: ProductOption | null;
      values: Record<string, unknown>;
      setFormValue: ((id: string, value: unknown) => void) | undefined;
    }) => {
      let variants: LookupSelectItem[] = [];
      try {
        variants = await loadVariantOptions(
          productId,
          product?.thumbnailUrl ?? null,
        );
      } catch (err) {
        logger.error('sales.document.items.autoSelectVariant', { err });
      }
      if (selectedProductIdRef.current !== productId) return;
      if (variants.length === 1) {
        commitVariantSelection({
          variantId: variants[0].id,
          productId,
          product,
          values,
          setFormValue,
        });
        return;
      }
      void loadPrices(
        productId,
        null,
        typeof values.quantity === "string" || typeof values.quantity === "number"
          ? values.quantity
          : 1,
        typeof values.quantityUnit === "string" ? values.quantityUnit : null,
      );
    },
    [commitVariantSelection, loadPrices, loadVariantOptions],
  );

  const loadLineStatuses = React.useCallback(async (): Promise<
    StatusOption[]
  > => {
    setLineStatusLoading(true);
    try {
      const params = new URLSearchParams({ page: "1", pageSize: "100" });
      const response = await apiCall<{
        items?: Array<Record<string, unknown>>;
      }>(`/api/sales/order-line-statuses?${params.toString()}`, undefined, {
        fallback: { items: [] },
      });
      const items = Array.isArray(response.result?.items)
        ? response.result.items
        : [];
      const mapped = items
        .map((entry) => {
          const id = typeof entry.id === "string" ? entry.id : null;
          const value = typeof entry.value === "string" ? entry.value : null;
          if (!id || !value) return null;
          const label =
            typeof entry.label === "string" && entry.label.trim().length
              ? entry.label
              : value;
          const color =
            typeof entry.color === "string" && entry.color.trim().length
              ? entry.color
              : null;
          const icon =
            typeof entry.icon === "string" && entry.icon.trim().length
              ? entry.icon
              : null;
          return { id, value, label, color, icon };
        })
        .filter((entry): entry is StatusOption => Boolean(entry));
      setLineStatuses(mapped);
      return mapped;
    } catch (err) {
      logger.error('sales.lines.statuses.load', { err });
      setLineStatuses([]);
      return [];
    } finally {
      setLineStatusLoading(false);
    }
  }, []);

  const fetchLineStatusItems = React.useCallback(
    async (query?: string): Promise<LookupSelectItem[]> => {
      const options =
        lineStatuses.length && !query ? lineStatuses : await loadLineStatuses();
      const term = query?.trim().toLowerCase() ?? "";
      const currentMap = options.reduce<
        Record<
          string,
          {
            value: string;
            label: string;
            color?: string | null;
            icon?: string | null;
          }
        >
      >((acc, entry) => {
        acc[entry.value] = {
          value: entry.value,
          label: entry.label,
          color: entry.color,
          icon: entry.icon ?? null,
        };
        return acc;
      }, {});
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
          subtitle: option.label !== option.value ? option.value : undefined,
          icon:
            renderDictionaryIcon(option.icon, "h-4 w-4") ??
            renderDictionaryColor(option.color, "h-4 w-4 rounded-full"),
        }));
    },
    [lineStatuses, loadLineStatuses],
  );

  const shouldLoadOrgUnits =
    open && lineMode !== "product" && Boolean(resolvedOrganizationId);

  React.useEffect(() => {
    if (!shouldLoadOrgUnits) {
      orgUnitOptionsRef.current = [];
      setOrgUnitOptions([]);
      return;
    }
    let cancelled = false;
    orgUnitOptionsRef.current = [];
    setOrgUnitOptions([]);
    const loadOrgUnits = async () => {
      try {
        const listResponse = await apiCall<{
          items?: Array<{
            id?: string;
            key?: string;
            organizationId?: string;
            isActive?: boolean;
            createdAt?: string;
          }>;
        }>(
          "/api/dictionaries",
          { headers: OPTIONAL_CATALOG_SERVICE_HEADERS },
          { fallback: { items: [] } },
        );
        if (cancelled) return;
        if (listResponse?.ok === false) {
          orgUnitOptionsRef.current = [];
          setOrgUnitOptions([]);
          return;
        }
        const dictionaries = Array.isArray(listResponse?.result?.items)
          ? listResponse.result.items
          : [];
        const matching = dictionaries
          .filter((entry) => {
            if (!entry || typeof entry.id !== "string" || typeof entry.key !== "string") return false;
            if (entry.isActive === false) return false;
            if (!UNIT_DICTIONARY_KEYS.has(entry.key.trim().toLowerCase())) return false;
            return entry.organizationId === resolvedOrganizationId;
          })
          .sort((left, right) => {
            const leftParsed = left.createdAt ? Date.parse(left.createdAt) : 0;
            const rightParsed = right.createdAt ? Date.parse(right.createdAt) : 0;
            const leftTime = Number.isFinite(leftParsed) ? leftParsed : 0;
            const rightTime = Number.isFinite(rightParsed) ? rightParsed : 0;
            return leftTime - rightTime;
          });
        const unitDictionary = matching[0];
        if (!unitDictionary?.id) {
          orgUnitOptionsRef.current = [];
          setOrgUnitOptions([]);
          return;
        }
        const entriesResponse = await apiCall<{
          items?: Array<{ value?: string; label?: string }>;
        }>(
          `/api/dictionaries/${encodeURIComponent(unitDictionary.id)}/entries`,
          { headers: OPTIONAL_CATALOG_SERVICE_HEADERS },
          { fallback: { items: [] } },
        );
        if (cancelled) return;
        if (entriesResponse?.ok === false) {
          orgUnitOptionsRef.current = [];
          setOrgUnitOptions([]);
          return;
        }
        const entries = Array.isArray(entriesResponse?.result?.items)
          ? entriesResponse.result.items
          : [];
        const deduped = new Map<string, OrgUnitOption>();
        for (const entry of entries) {
          const code = normalizeUnitCode(entry?.value);
          if (!code || deduped.has(code)) continue;
          const label =
            typeof entry?.label === "string" && entry.label.trim().length
              ? entry.label.trim()
              : code;
          deduped.set(code, { code, label });
        }
        const nextOptions = Array.from(deduped.values());
        orgUnitOptionsRef.current = nextOptions;
        setOrgUnitOptions(nextOptions);
      } catch {
        if (cancelled) return;
        orgUnitOptionsRef.current = [];
        setOrgUnitOptions([]);
      }
    };
    void loadOrgUnits();
    return () => {
      cancelled = true;
      orgUnitOptionsRef.current = [];
      setOrgUnitOptions([]);
    };
  }, [resolvedOrganizationId, resolvedTenantId, shouldLoadOrgUnits]);

  React.useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const request = loadTaxRates(() => !cancelled);
    taxRatesRequestRef.current = request;
    loadLineStatuses().catch(() => {});
    return () => {
      cancelled = true;
      taxRatesRequestRef.current = null;
      taxRatesRef.current = [];
      defaultTaxRateRef.current = null;
      setTaxRates([]);
    };
  }, [loadLineStatuses, loadTaxRates, open]);

  const handleFormSubmit = React.useCallback(
    async (values: LineFormState & Record<string, unknown>) => {
      // Resolve required scope and ids
      const resolvedDocumentId =
        typeof documentId === "string" && documentId.trim().length
          ? documentId
          : null;
      const resolvedOrg = resolvedOrganizationId;
      const resolvedTenant = resolvedTenantId;

      if (!onDraftSaved && (!resolvedOrg || !resolvedTenant || !resolvedDocumentId)) {
        throw createCrudFormError(
          t(
            "sales.documents.items.errorScope",
            "Organization and tenant are required.",
          ),
        );
      }
      const lineMode =
        values.lineMode === "custom"
          ? "custom"
          : values.lineMode === "service"
            ? "service"
            : "product";
      const isCustomLine = lineMode === "custom";
      const isServiceLine = lineMode === "service";
      const isProductLine = lineMode === "product";

      if (isProductLine && !values.productId) {
        throw createCrudFormError(
          t(
            "sales.documents.items.errorProductRequired",
            "Select a product to continue.",
          ),
          {
            productId: t(
              "sales.documents.items.errorProductRequired",
              "Select a product to continue.",
            ),
          },
        );
      }
      if (isProductLine && !values.variantId) {
        throw createCrudFormError(
          t(
            "sales.documents.items.errorVariantRequired",
            "Select a variant to continue.",
          ),
          {
            variantId: t(
              "sales.documents.items.errorVariantRequired",
              "Select a variant to continue.",
            ),
          },
        );
      }
      if (isServiceLine && !values.serviceId) {
        throw createCrudFormError(
          t(
            "sales.documents.items.errorServiceRequired",
            "Select a service to continue.",
          ),
          {
            serviceId: t(
              "sales.documents.items.errorServiceRequired",
              "Select a service to continue.",
            ),
          },
        );
      }

      const qtyNumber = parseUserNumber(values.quantity);
      if (qtyNumber === null) {
        const message = t(
          "sales.documents.items.errorQuantityInvalid",
          "Enter the quantity as a number, for example {{example}}.",
          { example: numberExample },
        );
        throw createCrudFormError(message, { quantity: message });
      }
      if (qtyNumber <= 0) {
        throw createCrudFormError(
          t(
            "sales.documents.items.errorQuantity",
            "Quantity must be greater than 0.",
          ),
          {
            quantity: t(
              "sales.documents.items.errorQuantity",
              "Quantity must be greater than 0.",
            ),
          },
        );
      }
      if (quantityFloor > 0 && qtyNumber < quantityFloor) {
        const message = shipmentStateUnknown
          ? t(
              "sales.documents.items.errorQuantityShipmentsUnknown",
              "The quantity cannot be lowered until this order's shipments have been read. Reopen the order to try again.",
            )
          : t(
              "sales.documents.items.errorQuantityBelowShipped",
              "You cannot lower the quantity below the {{shipped}} already shipped.",
              { shipped: shippedQuantity },
            );
        throw createCrudFormError(message, { quantity: message });
      }
      const resolvedQuantityUnit = (() => {
        const entered = normalizeUnitCode(values.quantityUnit);
        if (!isProductLine) return entered;
        return (
          entered ??
          normalizeUnitCode(productOption?.defaultSalesUnit) ??
          normalizeUnitCode(productOption?.defaultUnit)
        );
      })();

      const unitPriceAmount = parseUserDecimal(values.unitPrice);
      if (unitPriceAmount === null) {
        const message = t(
          "sales.documents.items.errorUnitPriceInvalid",
          "Enter the unit price as a number, for example {{example}}.",
          { example: numberExample },
        );
        throw createCrudFormError(message, { unitPrice: message });
      }
      if (compareDecimals(unitPriceAmount, 0) <= 0) {
        throw createCrudFormError(
          t(
            "sales.documents.items.errorUnitPrice",
            "Unit price must be greater than 0.",
          ),
          {
            unitPrice: t(
              "sales.documents.items.errorUnitPrice",
              "Unit price must be greater than 0.",
            ),
          },
        );
      }

      const selectedPrice =
        isProductLine && values.priceId
          ? (priceOptions.find((price) => price.id === values.priceId) ?? null)
          : null;
      const resolvedCurrency =
        normalizeCurrencyCode(values.currencyCode) ??
        normalizeCurrencyCode(selectedPrice?.currencyCode) ??
        normalizeCurrencyCode(currencyCode);
      if (!resolvedCurrency) {
        throw createCrudFormError(
          t("sales.documents.items.errorCurrency", "Currency is required."),
          {
            priceId: t(
              "sales.documents.items.errorCurrency",
              "Currency is required.",
            ),
          },

        );
      }

      if (resolvedCurrency !== normalizeCurrencyCode(currencyCode)) {
        const message = t('sales.documents.currencyMismatch', 'Item and adjustment currencies must match the document currency. Enter a price in the document currency.')
        throw createCrudFormError(message, { currencyCode: message })
      }

      const resolvedNameRaw = (values.name ?? "").toString().trim();
      const resolvedName = isCustomLine
        ? resolvedNameRaw
        : isServiceLine
          ? resolvedNameRaw || serviceOption?.title || undefined
        : resolvedNameRaw ||
          variantOption?.title ||
          productOption?.title ||
          undefined;
      if (isCustomLine && !resolvedName) {
        throw createCrudFormError(
          t(
            "sales.documents.items.errorNameRequired",
            "Name is required for custom lines.",
          ),
          {
            name: t(
              "sales.documents.items.errorNameRequired",
              "Name is required for custom lines.",
            ),
          },
        );
      }
      const resolvedPriceMode = values.priceMode === "net" ? "net" : "gross";
      const catalogSnapshot =
        !isCustomLine &&
        typeof values.catalogSnapshot === "object" &&
        values.catalogSnapshot
          ? values.catalogSnapshot
          : null;
      let taxSelection = { taxRateId: values.taxRateId, taxRate: values.taxRate };
      if (!initialLine && !hasTaxMetadata(taxSelection)) {
        const request = taxRatesRequestRef.current;
        const rates = request ? await request : null;
        if (!rates || taxRatesRequestRef.current !== request) {
          throw createCrudFormError(
            t("sales.config.taxRates.errors.load", "Failed to load tax rates."),
          );
        }
        const defaultRate = rates.find((rate) => rate.isDefault);
        if (defaultRate) taxSelection = { taxRateId: defaultRate.id, taxRate: defaultRate.rate };
      }
      const selectedTaxRateId =
        typeof taxSelection.taxRateId === "string" && taxSelection.taxRateId.trim().length
          ? taxSelection.taxRateId
          : null;
      const resolvedTaxRate = Number.isFinite(taxSelection.taxRate)
        ? (taxSelection.taxRate as number)
        : normalizeNumber(taxSelection.taxRate);
      const normalizedTaxRate = Number.isFinite(resolvedTaxRate)
        ? resolvedTaxRate
        : 0;
      const currencyPrecision = {
        code: String(resolvedCurrency),
        decimalPlaces: await loadDecimalPlacesForCurrency(String(resolvedCurrency)),
      };
      const {
        unitPriceNet: safeUnitPriceNet,
        unitPriceGross: safeUnitPriceGross,
      } = deriveUnitPrices(
        resolvedPriceMode,
        unitPriceAmount,
        normalizedTaxRate,
        currencyPrecision,
      );
      const totalNetAmount = decimalToString(multiplyDecimals(safeUnitPriceNet, qtyNumber));
      const totalGrossAmount = decimalToString(multiplyDecimals(safeUnitPriceGross, qtyNumber));

      const metadata = {
        ...(catalogSnapshot ?? {}),
        ...(isProductLine && values.priceId ? { priceId: values.priceId } : {}),
        priceMode: resolvedPriceMode,
        ...(selectedTaxRateId ? { taxRateId: selectedTaxRateId } : {}),
        ...(isProductLine && productOption
          ? {
              productTitle: productOption.title,
              productSku: productOption.sku ?? null,
              productThumbnail: productOption.thumbnailUrl ?? null,
            }
          : {}),
        ...(isProductLine && variantOption
          ? {
              variantTitle: variantOption.title,
              variantSku: variantOption.sku ?? null,
              variantThumbnail:
                variantOption.thumbnailUrl ??
                productOption?.thumbnailUrl ??
                null,
            }
          : {}),
        ...(isServiceLine && serviceOption
          ? {
              serviceTitle: serviceOption.title,
              serviceScope: serviceOption.scope ?? null,
            }
          : {}),
        ...(isCustomLine ? { customLine: true } : {}),
        lineMode,
        ...(resolvedQuantityUnit ? { quantityUnit: resolvedQuantityUnit } : {}),
      };

      const initialLineMode = initialValues.lineMode;
      const lineModeChanged = Boolean(editingId) && initialLineMode !== lineMode;
      const switchedToCustomLine =
        Boolean(editingId) && initialLineMode !== "custom";
      const isDraftEdit = Boolean(editingId) && Boolean(onDraftSaved);
      const storedKind =
        typeof initialLine?.kind === "string" && initialLine.kind.length
          ? initialLine.kind
          : null;
      const modeKind = isServiceLine ? "service" : isProductLine ? "product" : null;
      const switchedKind = !lineModeChanged
        ? null
        : modeKind ?? (initialLineMode === "service" ? "product" : null);
      const resolvedKind = !editingId
        ? modeKind
        : (switchedKind ?? (isDraftEdit ? (storedKind ?? modeKind) : null));
      const kindPayload: Record<string, unknown> = resolvedKind
        ? { kind: resolvedKind }
        : {};
      const lineReferencePayload: Record<string, unknown> = isProductLine
        ? {
            ...kindPayload,
            productId: String(values.productId),
            productVariantId: String(values.variantId),
            serviceId: null,
          }
        : isServiceLine
          ? {
              ...kindPayload,
              serviceId: String(values.serviceId),
              productId: null,
              productVariantId: null,
            }
          : switchedToCustomLine
            ? {
                ...kindPayload,
                productId: null,
                productVariantId: null,
                serviceId: null,
              }
            : isDraftEdit
              ? {
                  ...kindPayload,
                  productId: initialLine?.productId ?? null,
                  productVariantId: initialLine?.productVariantId ?? null,
                  serviceId: initialLine?.serviceId ?? null,
                }
              : kindPayload;

      const payload: Record<string, unknown> = {
        ...(resolvedDocumentId ? { [documentKey]: resolvedDocumentId } : {}),
        ...(resolvedOrg ? { organizationId: resolvedOrg } : {}),
        ...(resolvedTenant ? { tenantId: resolvedTenant } : {}),
        ...lineReferencePayload,
        quantity: qtyNumber,
        quantityUnit: resolvedQuantityUnit ?? (editingId ? null : undefined),
        currencyCode: resolvedCurrency,
        priceId:
          isProductLine && values.priceId ? String(values.priceId) : undefined,
        priceMode: resolvedPriceMode,
        taxRate: Number.isFinite(resolvedTaxRate) ? resolvedTaxRate : undefined,
        unitPriceNet: safeUnitPriceNet,
        unitPriceGross: safeUnitPriceGross,
        totalNetAmount,
        totalGrossAmount,
        ...(catalogSnapshot
          ? { catalogSnapshot }
          : lineModeChanged
            ? { catalogSnapshot: null }
            : isDraftEdit && initialLine?.catalogSnapshot
              ? { catalogSnapshot: initialLine.catalogSnapshot }
              : {}),
        metadata,
        customFieldSetId: values.customFieldSetId ?? undefined,
        ...(typeof values.statusEntryId === "string" &&
        values.statusEntryId.trim().length
          ? { statusEntryId: values.statusEntryId.trim() }
          : {}),
      };

      const customFields = collectCustomFieldValues(values, {
        transform: (value) => normalizeCustomFieldSubmitValue(value),
      });
      if (Object.keys(customFields).length) {
        payload.customFields = normalizeCustomFieldValues(customFields);
      }
      if (resolvedName) payload.name = resolvedName;

      const shippedLine =
        isShippedOrderLine && initialLine
          ? {
              quantity: initialLine.quantity,
              totalNetAmount: initialLine.totalNetExact ?? initialLine.totalNet,
              totalGrossAmount: initialLine.totalGrossExact ?? initialLine.totalGross,
            }
          : null;
      const submittedPayload = prepareShippedLineUpdatePayload(
        payload,
        shippedLine,
        shippedLine && shippedLine.quantity !== qtyNumber
          ? currencyPrecision
          : null,
      );

      try {
        if (onDraftSaved) {
          await onDraftSaved(submittedPayload, editingId);
          closeDialog();
          return;
        }
        const action = editingId ? updateCrud : createCrud;
        const requestBody = editingId ? { id: editingId, ...submittedPayload } : submittedPayload;
        const errorMessage = t("sales.documents.items.errorSave", "Failed to save line.");
        const expectedUpdatedAt = salesDocumentMutationVersion(
          { kind, id: resolvedDocumentId, updatedAt: documentUpdatedAt },
          t,
        );
        const result = await withScopedApiRequestHeaders(
          buildOptimisticLockHeader(expectedUpdatedAt),
          () => action(resourcePath, requestBody, { errorMessage }),
        );
        if (!result.ok) {
          throw createCrudFormError(errorMessage);
        }
      } catch (err) {
        const handledConflict = handleSectionMutationError(err, t, () => {
          if (onSaved) void onSaved();
        });
        if (!handledConflict) {
          const serverError = normalizeCrudServerError(err);
          if (
            typeof serverError.message === "string" &&
            serverError.message.startsWith("uom.")
          ) {
            const availableUnits = isProductLine
              ? unitOptions.map((option) => option.code)
              : orgUnitOptionsRef.current.map((option) => option.code);
            throw new Error(
              translateLineItemServerError(serverError.message, t, {
                availableUnits,
              }),
              { cause: err },
            );
          }
        }
        throw err;
      }
    },
    [
      currencyCode,
      documentId,
      documentKey,
      documentUpdatedAt,
      editingId,
      hasTaxMetadata,
      initialLine,
      initialValues.lineMode,
      isShippedOrderLine,
      kind,
      loadDecimalPlacesForCurrency,
      onDraftSaved,
      priceOptions,
      productOption,
      quantityFloor,
      resourcePath,
      serviceOption,
      shipmentStateUnknown,
      shippedQuantity,
      t,
      unitOptions,
      variantOption,
      onSaved,
      closeDialog,
      numberExample,
      parseUserDecimal,
      parseUserNumber,
      resolvedOrganizationId,
      resolvedTenantId,
    ],
  );

  const fields = React.useMemo<CrudField[]>(() => {
    const isCustomLine = lineMode === "custom";
    const isProductLine = lineMode === "product";
    const isServiceLine = lineMode === "service";
    return [
      {
        id: "lineMode",
        label: t("sales.documents.items.lineMode.label", "Line type"),
        type: "custom",
        layout: "full",
        component: ({ value, setValue, setFormValue }: FieldRenderProps) => {
          const mode =
            value === "custom" ? "custom" : value === "service" ? "service" : "product";
          const switchMode = (next: "product" | "service" | "custom") => {
            if (next === mode) return;
            setValue(next);
            selectedProductIdRef.current = null;
            setLineMode(next);
            if (next !== "product") {
              setProductOption(null);
              setVariantOption(null);
              setPriceOptions([]);
              setUnitOptions([]);
              setFormValue?.("productId", null);
              setFormValue?.("variantId", null);
              setFormValue?.("priceId", null);
              setFormValue?.("quantityUnit", null);
            }
            if (next !== "service") {
              setServiceOption(null);
              setFormValue?.("serviceId", null);
            }
            if (next === "custom") {
              setFormValue?.("catalogSnapshot", null);
            } else if (next === "product") {
              if (deletedCatalogReference) {
                setDeletedCatalogReference(false);
                setProductOption(null);
                setVariantOption(null);
                setPriceOptions([]);
                setUnitOptions([]);
                setFormValue?.("productId", null);
                setFormValue?.("variantId", null);
                setFormValue?.("priceId", null);
                setFormValue?.("catalogSnapshot", null);
                setFormValue?.("quantityUnit", null);
              }
              setFormValue?.("unitPrice", "");
              setFormValue?.("priceMode", "gross");
            } else {
              if (deletedCatalogReference) setDeletedCatalogReference(false);
              setFormValue?.("unitPrice", "");
              setFormValue?.("priceMode", "gross");
              setFormValue?.("catalogSnapshot", null);
            }
          };
          return (
            <div className="flex flex-col gap-2">
              <div className="inline-flex w-fit gap-1 rounded-md border bg-muted/50 p-1">
                <Button
                  type="button"
                  size="sm"
                  variant={mode === "product" ? "default" : "ghost"}
                  disabled={isShippedOrderLine}
                  onClick={() => switchMode("product")}
                >
                  {t("sales.documents.items.lineMode.product", "Product")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={mode === "service" ? "default" : "ghost"}
                  disabled={isShippedOrderLine}
                  onClick={() => switchMode("service")}
                >
                  {t("sales.documents.items.lineMode.service", "Service")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={mode === "custom" ? "default" : "ghost"}
                  disabled={isShippedOrderLine}
                  onClick={() => switchMode("custom")}
                >
                  {t("sales.documents.items.lineMode.custom", "Custom line")}
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                {t(
                  "sales.documents.items.lineMode.helper",
                  "Use catalog products, catalog services, or a freeform line with your own price.",
                )}
              </p>
            </div>
          );
        },
      } satisfies CrudField,
      ...(deletedCatalogReference
        ? [
            {
              id: "deletedCatalogReference",
              label: t(
                "sales.documents.items.deletedCatalogReference.label",
                "Deleted catalog item",
              ),
              type: "custom",
              layout: "full",
              component: () => (
                <Alert status="information" style="lighter">
                  <AlertTitle>
                    {t(
                      "sales.documents.items.deletedCatalogReference.title",
                      "This catalog item was deleted",
                    )}
                  </AlertTitle>
                  <AlertDescription>
                    {t(
                      "sales.documents.items.deletedCatalogReference.description",
                      "The saved line data is kept and the line is shown as a custom line. Switch to Product to replace it with an existing product.",
                    )}
                  </AlertDescription>
                </Alert>
              ),
            } satisfies CrudField,
          ]
        : []),
      ...(isServiceLine
        ? [
            {
              id: "serviceId",
              label: t("sales.documents.items.service", "Service"),
              type: "custom",
              required: true,
              layout: "full",
              component: ({ value, setValue, setFormValue, values }: FieldRenderProps) => (
                <LookupSelect
                  value={typeof value === "string" ? value : null}
                  onChange={(next) => {
                    const selectedOption = next
                      ? (serviceOptionsRef.current.get(next) ?? null)
                      : null;
                    setServiceOption(selectedOption);
                    setValue(next ?? null);
                    if (selectedOption) {
                      setFormValue?.("name", selectedOption.title);
                      setFormValue?.("productId", null);
                      setFormValue?.("variantId", null);
                      setFormValue?.("priceId", null);
                      setFormValue?.("quantityUnit", null);
                      if (selectedOption.defaultPriceAmount !== null) {
                        setFormValue?.(
                          "unitPrice",
                          normalizeUnitPriceInputValue(selectedOption.defaultPriceAmount, selectedOption.defaultPriceAmount),
                        );
                      }
                      if (selectedOption.defaultPriceCurrencyCode) {
                        setFormValue?.("currencyCode", selectedOption.defaultPriceCurrencyCode);
                      }
                      setFormValue?.("catalogSnapshot", {
                        service: {
                          id: selectedOption.id,
                          title: selectedOption.title,
                          description: selectedOption.description,
                          scope: selectedOption.scope,
                          defaultPriceAmount: selectedOption.defaultPriceAmount,
                          defaultPriceCurrencyCode: selectedOption.defaultPriceCurrencyCode,
                          workRequirements: selectedOption.workRequirements,
                        },
                      });
                    } else {
                      setFormValue?.("catalogSnapshot", null);
                    }
                    const existingQuantity = typeof values?.quantity === "string" ? values.quantity : "";
                    if (!existingQuantity.trim()) setFormValue?.("quantity", "1");
                  }}
                  fetchItems={loadServiceOptions}
                  options={
                    serviceOption
                      ? [
                          {
                            id: serviceOption.id,
                            title: serviceOption.title,
                            subtitle: buildServiceLookupSubtitle(
                              serviceOption.title,
                              serviceOption.scope,
                              serviceOption.description,
                            ),
                            icon: serviceOption.defaultMediaUrl ? (
                              <img
                                src={serviceOption.defaultMediaUrl}
                                alt=""
                                aria-hidden="true"
                                className="h-8 w-8 rounded object-cover"
                              />
                            ) : (
                              buildPlaceholder(serviceOption.title)
                            ),
                          },
                        ]
                      : undefined
                  }
                  minQuery={1}
                  searchPlaceholder={t(
                    "sales.documents.items.serviceSearch",
                    "Search service",
                  )}
                  selectLabel={t("ui.lookupSelect.select", "Select")}
                  selectedLabel={t("ui.lookupSelect.selected", "Selected")}
                  clearLabel={t("ui.lookupSelect.clearSelection", "Clear selection")}
                  emptyLabel={t("ui.lookupSelect.noResults", "No results")}
                  loadingLabel={t("ui.lookupSelect.searching", "Searching...")}
                  startTypingLabel={t("ui.lookupSelect.startTyping", "Start typing to search.")}
                  selectedHintLabel={(id) =>
                    t("sales.documents.items.selectedService", "Selected {{id}}", {
                      id: serviceOption?.title ?? id,
                    })
                  }
                />
              ),
            } satisfies CrudField,
          ]
        : []),
      ...(isProductLine
        ? [
            {
              id: "productId",
              label: t("sales.documents.items.product", "Product"),
              type: "custom",
              required: true,
              layout: "half",
              component: ({
                value,
                setValue,
                setFormValue,
                values,
              }: FieldRenderProps) => (
                <LookupSelect
                  defaultOpen
                  value={typeof value === "string" ? value : null}
                  onChange={(next) => {
                    const selectedOption = next
                      ? (productOptionsRef.current.get(next) ?? null)
                      : null;
                    if (next) setDeletedCatalogReference(false);
                    setProductSelectionCount((count) => count + 1);
                    buyerPriceRef.current = null;
                    setBuyerPriceId(null);
                    autoPriceRef.current = null;
                    setProductOption(selectedOption);
                    setVariantOption(null);
                    setPriceOptions([]);
                    setUnitOptions([]);
                    setValue(next ?? null);
                    setFormValue?.("variantId", null);
                    setFormValue?.("priceId", null);
                    setFormValue?.("unitPrice", "");
                    setFormValue?.("priceMode", "gross");
                    const defaultQuantityUnit =
                      selectedOption?.defaultSalesUnit ??
                      selectedOption?.defaultUnit ??
                      null;
                    setFormValue?.("quantityUnit", defaultQuantityUnit);
                    const defaultQuantity =
                      typeof selectedOption?.defaultSalesUnitQuantity ===
                        "number" &&
                      Number.isFinite(
                        selectedOption.defaultSalesUnitQuantity,
                      ) &&
                      selectedOption.defaultSalesUnitQuantity > 0
                        ? String(selectedOption.defaultSalesUnitQuantity)
                        : null;
                    if (defaultQuantity) {
                      setFormValue?.("quantity", defaultQuantity);
                    }
                    const taxSelection = selectedOption
                      ? resolveTaxSelection(selectedOption)
                      : { taxRate: null, taxRateId: null };
                    setFormValue?.("taxRate", taxSelection.taxRate ?? null);
                    setFormValue?.("taxRateId", taxSelection.taxRateId ?? null);
                    const existingName =
                      typeof values?.name === "string" ? values.name : "";
                    if (!existingName.trim() && selectedOption?.title) {
                      setFormValue?.("name", selectedOption.title);
                    }
                    const productSnapshot = next
                      ? {
                          product: {
                            id: next,
                            title: selectedOption?.title ?? null,
                            sku: selectedOption?.sku ?? null,
                            thumbnailUrl:
                              selectedOption?.thumbnailUrl ?? null,
                            defaultUnit: selectedOption?.defaultUnit ?? null,
                            defaultSalesUnit:
                              selectedOption?.defaultSalesUnit ?? null,
                          },
                        }
                      : null;
                    setFormValue?.("catalogSnapshot", productSnapshot);
                    selectedProductIdRef.current = next ?? null;
                    if (next) {
                      void loadProductUnits(next, selectedOption);
                      const valuesAfterProductChange = {
                        ...values,
                        name:
                          existingName.trim() || selectedOption?.title || "",
                        catalogSnapshot: productSnapshot,
                        quantity: defaultQuantity ?? values?.quantity,
                        quantityUnit: defaultQuantityUnit,
                      };
                      void autoSelectSoleVariant({
                        productId: next,
                        product: selectedOption,
                        values: valuesAfterProductChange,
                        setFormValue,
                      });
                    }
                  }}
                  fetchItems={loadProductOptions}
                  options={
                    productOption
                      ? [
                          {
                            id: productOption.id,
                            title: productOption.title || productOption.id,
                            subtitle: productOption.sku ?? undefined,
                            icon: productOption.thumbnailUrl ? (
                              <img
                                src={productOption.thumbnailUrl}
                                alt=""
                                aria-hidden="true"
                                className="h-8 w-8 rounded object-cover"
                              />
                            ) : (
                              buildPlaceholder(
                                productOption.title || productOption.id,
                              )
                            ),
                          },
                        ]
                      : undefined
                  }
                  minQuery={1}
                  searchPlaceholder={t(
                    "sales.documents.items.productSearch",
                    "Search product",
                  )}
                  selectLabel={t("ui.lookupSelect.select", "Select")}
                  selectedLabel={t("ui.lookupSelect.selected", "Selected")}
                  clearLabel={t(
                    "ui.lookupSelect.clearSelection",
                    "Clear selection",
                  )}
                  emptyLabel={t("ui.lookupSelect.noResults", "No results")}
                  loadingLabel={t("ui.lookupSelect.searching", "Searching…")}
                  startTypingLabel={t(
                    "ui.lookupSelect.startTyping",
                    "Start typing to search.",
                  )}
                  selectedHintLabel={(id) =>
                    t(
                      "sales.documents.items.selectedProduct",
                      "Selected {{id}}",
                      {
                        id: productOption?.title ?? id,
                      },
                    )
                  }
                  disabled={isShippedOrderLine}
                />
              ),
            } satisfies CrudField,
            {
              id: "variantId",
              label: t("sales.documents.items.variant", "Variant"),
              type: "custom",
              required: true,
              layout: "half",
              component: ({
                value,
                setValue,
                setFormValue,
                values,
              }: FieldRenderProps) => {
                const productId =
                  typeof values?.productId === "string"
                    ? values.productId
                    : null;
                return (
                  <LookupSelect
                    defaultOpen
                    key={productId ?? "no-product"}
                    value={typeof value === "string" ? value : null}
                    onChange={(next) => {
                      setValue(next ?? null);
                      commitVariantSelection({
                        variantId: next ?? null,
                        productId,
                        product: productOption,
                        values,
                        setFormValue,
                      });
                    }}
                    fetchItems={async (query) => {
                      if (!productId) return [];
                      const productThumb = productId
                        ? productOptionsRef.current.get(productId)?.thumbnailUrl
                        : null;
                      const options = await loadVariantOptions(
                        productId,
                        productThumb,
                      );
                      const needle = query?.trim().toLowerCase() ?? "";
                      return needle.length
                        ? options.filter((option) =>
                            option.title.toLowerCase().includes(needle),
                          )
                        : options;
                    }}
                    searchPlaceholder={t(
                      "sales.documents.items.variantSearch",
                      "Search variant",
                    )}
                    selectLabel={t("ui.lookupSelect.select", "Select")}
                    selectedLabel={t("ui.lookupSelect.selected", "Selected")}
                    clearLabel={t(
                      "ui.lookupSelect.clearSelection",
                      "Clear selection",
                    )}
                    emptyLabel={t("ui.lookupSelect.noResults", "No results")}
                    loadingLabel={t("ui.lookupSelect.searching", "Searching…")}
                    startTypingLabel={t(
                      "ui.lookupSelect.startTyping",
                      "Start typing to search.",
                    )}
                    minQuery={0}
                    options={
                      variantOption
                        ? [
                            {
                              id: variantOption.id,
                              title: variantOption.title || variantOption.id,
                              subtitle: variantOption.sku ?? undefined,
                              icon: variantOption.thumbnailUrl ? (
                                <img
                                  src={variantOption.thumbnailUrl}
                                  alt=""
                                  aria-hidden="true"
                                  className="h-8 w-8 rounded object-cover"
                                />
                              ) : (
                                buildPlaceholder(
                                  variantOption.title || variantOption.id,
                                )
                              ),
                            },
                          ]
                        : undefined
                    }
                    selectedHintLabel={(id) =>
                      t(
                        "sales.documents.items.selectedVariant",
                        "Selected {{id}}",
                        {
                          id: variantOption?.title ?? id,
                        },
                      )
                    }
                    disabled={isShippedOrderLine || !productId}
                  />
                );
              },
            } satisfies CrudField,
            {
              id: "priceId",
              label: t("sales.documents.items.price", "Price"),
              type: "custom",
              layout: "half",
              component: ({
                value,
                setValue,
                setFormValue,
                values,
              }: FieldRenderProps) => {
                const productId =
                  typeof values?.productId === "string"
                    ? values.productId
                    : null;
                const variantId =
                  typeof values?.variantId === "string"
                    ? values.variantId
                    : null;
                const selectedPriceId =
                  typeof value === "string" ? value : null;
                const selectedPrice = selectedPriceId
                  ? (priceOptions.find(
                      (entry) => entry.id === selectedPriceId,
                    ) ?? null)
                  : null;
                if (isShippedOrderLine) {
                  const lockedAmount = parseUserDecimal(values?.unitPrice);
                  const lockedCurrency =
                    selectedPrice?.currencyCode ??
                    (typeof values?.currencyCode === "string"
                      ? values.currencyCode
                      : currencyCode) ??
                    undefined;
                  const lockedModeLabel =
                    values?.priceMode === "net"
                      ? t("sales.documents.items.priceNet", "Net")
                      : t("sales.documents.items.priceGross", "Gross");
                  const lockedAmountLabel = lockedAmount !== null
                    ? `${formatMoney(lockedAmount, lockedCurrency, locale)} — ${lockedModeLabel}`
                    : lockedModeLabel;
                  const lockedPriceDetail =
                    selectedPrice?.priceKindTitle ??
                    selectedPrice?.priceKindCode ??
                    null;
                  return (
                    <div className="space-y-2">
                      <Input
                        readOnly
                        disabled
                        value={lockedAmountLabel}
                        aria-label={t("sales.documents.items.price", "Price")}
                      />
                      {lockedPriceDetail ? (
                        <p className="text-xs text-muted-foreground">
                          {lockedPriceDetail}
                        </p>
                      ) : null}
                    </div>
                  );
                }
                return (
                  <>
                  <BuyerPricePreselect
                    key={`buyer-price-${productSelectionCount}`}
                    query={buildBuyerPriceQuery(values)}
                    scopeKey={buyerPriceScopeKey}
                    headers={OPTIONAL_CATALOG_SERVICE_HEADERS}
                    loadOption={(price) => loadBuyerPriceOption(price, values)}
                    onResolved={(option) => preselectBuyerPrice(option, values, setFormValue)}
                  />
                  <LookupSelect
                    defaultOpen
                    key={
                      productId
                        ? `${productId}-${variantId ?? "no-variant"}-${buyerPriceId ?? "no-buyer-price"}`
                        : "price"
                    }
                    value={selectedPriceId}
                    onChange={(next) => {
                      setValue(next ?? null);
                      const selected = next
                        ? (priceOptions.find((entry) => entry.id === next) ??
                          null)
                        : null;
                      applyPriceSelection(
                        selected,
                        setFormValue,
                        {
                          fallbackTaxSource: variantOption ?? productOption ?? null,
                          quantityUnit:
                            typeof values?.quantityUnit === "string"
                              ? values.quantityUnit
                              : null,
                        },
                      );
                    }}
                    fetchItems={async (query) => {
                      const prices = await loadPrices(
                        productId,
                        variantId,
                        typeof values?.quantity === "string" || typeof values?.quantity === "number"
                          ? values.quantity
                          : 1,
                        typeof values?.quantityUnit === "string"
                          ? values.quantityUnit
                          : null,
                      );
                      const needle = query?.trim().toLowerCase() ?? "";
                      return prices
                        .filter((price) => {
                          if (!needle.length) return true;
                          const haystack = [
                            price.label,
                            price.priceKindTitle,
                            price.priceKindCode,
                            price.currencyCode,
                            ...(price.scopeTags ?? []),
                          ]
                            .filter(Boolean)
                            .join(" ")
                            .toLowerCase();
                          return haystack.includes(needle);
                        })
                        .map<LookupSelectItem>((price) => ({
                          id: price.id,
                          title: price.label,
                          subtitle:
                            price.priceKindTitle ??
                            price.priceKindCode ??
                            undefined,
                          description: price.scopeReason ?? undefined,
                          badge: price.isBuyerPrice
                            ? t("sales.documents.items.buyerPrice", "Price for this customer")
                            : undefined,
                          rightLabel: price.currencyCode ?? undefined,
                          icon: (
                            <DollarSign className="h-5 w-5 text-muted-foreground" />
                          ),
                        }));
                    }}
                    minQuery={0}
                    loading={priceLoading}
                    searchPlaceholder={t(
                      "sales.documents.items.priceSearch",
                      "Select price",
                    )}
                    selectLabel={t("ui.lookupSelect.select", "Select")}
                    selectedLabel={t("ui.lookupSelect.selected", "Selected")}
                    clearLabel={t(
                      "ui.lookupSelect.clearSelection",
                      "Clear selection",
                    )}
                    emptyLabel={t("ui.lookupSelect.noResults", "No results")}
                    loadingLabel={t("ui.lookupSelect.searching", "Searching…")}
                    startTypingLabel={t(
                      "ui.lookupSelect.startTyping",
                      "Start typing to search.",
                    )}
                    disabled={!productId}
                  />
                  </>
                );
              },
            } satisfies CrudField,
          ]
        : []),
      {
        id: "unitPrice",
        label: t("sales.documents.items.unitPrice", "Unit price"),
        type: "custom",
        layout: "half",
        component: ({
          value,
          setValue,
          setFormValue,
          values,
        }: FieldRenderProps) => {
          const mode = values?.priceMode === "net" ? "net" : "gross";
          const selectedPriceId =
            typeof values?.priceId === "string" ? values.priceId : null;
          const selectedPrice = selectedPriceId
            ? (priceOptions.find((entry) => entry.id === selectedPriceId) ?? null)
            : null;
          const selectedCurrency =
            selectedPrice?.currencyCode ??
            (typeof values?.currencyCode === "string" ? values.currencyCode : null);
          const quantityUnitCode = normalizeUnitCode(values?.quantityUnit);
          const baseUnitCode =
            unitOptions.find((option) => option.isBase)?.code ?? null;
          const selectedUnitOption = quantityUnitCode
            ? (unitOptions.find((option) => option.code === quantityUnitCode) ?? null)
            : null;
          const unitFactor = (() => {
            if (!quantityUnitCode) return null;
            if (baseUnitCode && quantityUnitCode === baseUnitCode) return 1;
            const value = normalizeNumber(selectedUnitOption?.toBaseFactor, Number.NaN);
            return Number.isFinite(value) && value > 0 ? value : null;
          })();
          const selectedBaseAmount = selectedPrice
            ? mode === "net"
              ? (selectedPrice.amountNet ?? selectedPrice.amountGross ?? null)
              : (selectedPrice.amountGross ?? selectedPrice.amountNet ?? null)
            : null;
          const convertedAmount =
            selectedBaseAmount !== null && unitFactor !== null
              ? decimalToString(multiplyDecimals(selectedBaseAmount, unitFactor))
              : null;
          const isCatalogLine = lineMode === "product";
          return (
            <div className="space-y-2">
              <div className="flex gap-2">
                <Input
                  value={
                    typeof value === "string"
                      ? value
                      : value == null
                        ? ""
                        : String(value)
                  }
                  onChange={(event) => setValue(event.target.value)}
                  placeholder="0.00"
                  disabled={isShippedOrderLine}
                />
                <Select
                  value={mode}
                  disabled={isShippedOrderLine}
                  onValueChange={(value) => {
                    const nextMode = value === "net" ? "net" : "gross";
                    setFormValue?.("priceMode", nextMode);
                  }}
                >
                  <SelectTrigger className="w-32">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="gross">
                      {t("sales.documents.items.priceGross", "Gross")}
                    </SelectItem>
                    <SelectItem value="net">
                      {t("sales.documents.items.priceNet", "Net")}
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>
              {isCatalogLine && selectedPrice && quantityUnitCode && baseUnitCode ? (
                unitFactor !== null && convertedAmount !== null ? (
                  <p className="text-xs text-muted-foreground">
                    {t(
                      "sales.documents.items.priceBasisTemplate",
                      "Catalog price basis: {{baseAmount}} / {{baseUnit}}. Converted for {{unit}}: {{baseAmount}} × {{factor}} = {{convertedAmount}}.",
                      {
                        baseAmount: formatMoney(selectedBaseAmount as string, selectedCurrency, locale),
                        baseUnit: baseUnitCode,
                        unit: quantityUnitCode,
                        factor: unitFactor,
                        convertedAmount: formatMoney(convertedAmount, selectedCurrency, locale),
                      },
                    )}
                  </p>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    {t(
                      "sales.documents.items.priceBasisMissingConversion",
                      "Catalog price basis is base unit, but conversion for selected unit is missing.",
                    )}
                  </p>
                )
              ) : null}
              {isCatalogLine && !selectedPrice ? (
                <p className="text-xs text-muted-foreground">
                  {t(
                    "sales.documents.items.priceBasisManual",
                    "Manual unit price mode. Price will not auto-convert until you select a catalog price.",
                  )}
                </p>
              ) : null}
            </div>
          );
        },
      } satisfies CrudField,
      {
        id: "taxRateId",
        label: t("sales.documents.items.taxRate", "Tax class"),
        type: "custom",
        layout: "half",
        component: ({
          value,
          setValue,
          setFormValue,
          values,
        }: FieldRenderProps) => {
          const resolvedValue =
            typeof value === "string" && value.trim().length
              ? value
              : findTaxRateIdByValue((values as Record<string, unknown>)?.taxRate as number | null | undefined);
          const selectedTaxRate = resolvedValue
            ? taxRateMap.get(resolvedValue) ?? null
            : null;
          const handleChange = (
            event: React.ChangeEvent<HTMLSelectElement>,
          ) => {
            const nextId = event.target.value || null;
            if (!nextId) return;
            const option = taxRateMap.get(nextId) ?? null;
            setValue(nextId);
            const rate = normalizeNumber(option?.rate, Number.NaN);
            setFormValue?.("taxRate", Number.isFinite(rate) ? rate : null);
          };
          return (
            <div className="flex items-center gap-2">
              <DefaultLineTaxRate
                enabled={open && !initialLine}
                defaultRate={defaultTaxRateRef.current}
                values={values}
                setFormValue={setFormValue}
              />
              <Select
                value={resolvedValue || undefined}
                onValueChange={(value) => handleChange({ target: { value } } as React.ChangeEvent<HTMLSelectElement>)}
                disabled={isShippedOrderLine || !taxRates.length}
              >
                <SelectTrigger>
                  <SelectValue
                    placeholder={
                      taxRates.length
                        ? t(
                            "sales.documents.items.taxRate.none",
                            "No tax class selected",
                          )
                        : t(
                            "sales.documents.items.taxRate.empty",
                            "No tax classes available",
                          )
                    }
                  >
                    {selectedTaxRate
                      ? `${selectedTaxRate.name}${selectedTaxRate.code ? ` • ${selectedTaxRate.code.toUpperCase()}` : ""}${Number.isFinite(selectedTaxRate.rate) ? ` • ${selectedTaxRate.rate}%` : ""}`
                      : undefined}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {taxRates.map((rate) => (
                    <SelectItem key={rate.id} value={rate.id}>
                      {rate.name}
                      {rate.code ? ` • ${rate.code.toUpperCase()}` : ""}
                      {Number.isFinite(rate.rate) ? ` • ${rate.rate}%` : ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                onClick={() => {
                  if (typeof window !== "undefined") {
                    window.open(
                      "/backend/config/sales?section=tax-rates",
                      "_blank",
                      "noopener,noreferrer",
                    );
                  }
                }}
                title={t(
                  "catalog.products.create.taxRates.manage",
                  "Manage tax classes",
                )}
              >
                <Settings className="h-4 w-4" />
              </Button>
            </div>
          );
        },
      } satisfies CrudField,
      {
        id: "quantityUnit",
        label: t("sales.documents.items.quantityUnit", "Unit"),
        type: "custom",
        layout: "half",
        component: ({ value, setValue, setFormValue, values }: FieldRenderProps) => {
          const productId =
            typeof values?.productId === "string" ? values.productId : null;
          const variantId =
            typeof values?.variantId === "string" ? values.variantId : null;
          if (!isProductLine) {
            const suggestedPlaceholderUnit =
              orgUnitOptions.find((option) => option.code === "pc")?.code ??
              orgUnitOptions[0]?.code ??
              null;
            const unitPlaceholder =
              suggestedPlaceholderUnit && suggestedPlaceholderUnit !== "pc"
                ? t(
                    "sales.documents.items.quantityUnitPlaceholderExample",
                    "e.g. {{unit}}",
                    { unit: suggestedPlaceholderUnit },
                  )
                : t(
                    "sales.documents.items.quantityUnitPlaceholder",
                    "e.g. pc",
                  );
            return (
              <>
                <Input
                  value={typeof value === "string" ? value : ""}
                  onChange={(event) => setValue(event.target.value || null)}
                  disabled={isShippedOrderLine}
                  list={orgUnitOptions.length > 0 ? customUnitDatalistId : undefined}
                  placeholder={unitPlaceholder}
                />
                {orgUnitOptions.length > 0 ? (
                  <datalist id={customUnitDatalistId}>
                    {orgUnitOptions.map((option) => (
                      <option
                        key={option.code}
                        value={option.code}
                        label={option.label !== option.code ? option.label : undefined}
                      />
                    ))}
                  </datalist>
                ) : null}
              </>
            );
          }
          const selectedUnitCode =
            typeof value === "string" && value ? value : null;
          const selectedUnitOption = selectedUnitCode
            ? (unitOptions.find((option) => option.code === selectedUnitCode) ??
              null)
            : null;
          const selectedUnitLabel = selectedUnitOption
            ? selectedUnitOption.isBase
              ? `${selectedUnitOption.code} (${t("sales.documents.items.baseUnitTag", "base")})`
              : selectedUnitOption.code
            : (selectedUnitCode ?? undefined);
          return (
            <Select
              value={selectedUnitCode ?? undefined}
              onValueChange={(next) => {
                // Radix SelectBubbleInput fires an empty-string change event when a
                // controlled value (e.g. defaultSalesUnit) is set before unitOptions load.
                if (!next) return;
                const nextValue = next;
                const nextUnitPrice = convertUnitPriceForUnitChange(
                  values?.unitPrice,
                  typeof value === "string" ? value : null,
                  nextValue,
                );
                const followCatalogPrice = isPickedCatalogPrice(values);
                setValue(nextValue);
                if (nextUnitPrice) {
                  if (autoPriceRef.current && isAutoPrice(values)) {
                    autoPriceRef.current.unitPrice = nextUnitPrice;
                  }
                  setFormValue?.("unitPrice", nextUnitPrice);
                }
                if (productId) {
                  const selectedPriceId =
                    typeof values?.priceId === "string" ? values.priceId : null;
                  const selectedPriceKindId =
                    selectedPriceId
                      ? (priceOptions.find(
                          (entry) => entry.id === selectedPriceId,
                        )?.priceKindId ?? null)
                      : null;
                  void loadPrices(
                    productId,
                    variantId,
                    typeof values?.quantity === "string" || typeof values?.quantity === "number"
                      ? values.quantity
                      : 1,
                    nextValue,
                  ).then((prices) => {
                    if (!selectedPriceId || !followCatalogPrice) return;
                    const nextSelected = selectPriceAfterRefresh(
                      prices,
                      selectedPriceId,
                      selectedPriceKindId,
                    );
                    if (!nextSelected) {
                      setFormValue?.("priceId", null);
                      return;
                    }
                    applyPriceSelection(
                      nextSelected,
                      setFormValue,
                      {
                        fallbackTaxSource: variantOption ?? productOption ?? null,
                        quantityUnit: nextValue,
                      },
                    );
                  });
                }
              }}
              disabled={isShippedOrderLine || !productId}
            >
              <SelectTrigger>
                <SelectValue
                  placeholder={t("sales.documents.items.quantityUnitSelect", "Select unit")}
                >
                  {selectedUnitLabel}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {unitOptions.map((option) => (
                  <SelectItem key={option.code} value={option.code}>
                    {option.isBase
                      ? `${option.code} (${t("sales.documents.items.baseUnitTag", "base")})`
                      : option.code}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          );
        },
      } satisfies CrudField,
      {
        id: "quantity",
        label: t("sales.documents.items.quantity", "Quantity"),
        type: "custom",
        layout: "half",
        component: ({ value, setValue, setFormValue, values }: FieldRenderProps) => (
          <Input
            value={
              typeof value === "string"
                ? value
                : value == null
                  ? ""
                  : String(value)
            }
            onChange={(event) => {
              const nextQuantity = event.target.value;
              setValue(nextQuantity);
              const productId =
                typeof values?.productId === "string" ? values.productId : null;
              const variantId =
                typeof values?.variantId === "string" ? values.variantId : null;
              const quantityUnit =
                typeof values?.quantityUnit === "string"
                  ? values.quantityUnit
                  : null;
              if (productId && !isShippedOrderLine) {
                const selectedPriceId =
                  typeof values?.priceId === "string" ? values.priceId : null;
                const followCatalogPrice = isPickedCatalogPrice(values);
                const selectedPriceKindId =
                  selectedPriceId
                    ? (priceOptions.find((entry) => entry.id === selectedPriceId)
                        ?.priceKindId ?? null)
                    : null;
                void loadPrices(
                  productId,
                  variantId,
                  nextQuantity,
                  quantityUnit,
                ).then((prices) => {
                  if (!selectedPriceId || !followCatalogPrice) return;
                  const nextSelected = selectPriceAfterRefresh(
                    prices,
                    selectedPriceId,
                    selectedPriceKindId,
                  );
                  if (!nextSelected) {
                    setFormValue?.("priceId", null);
                    return;
                  }
                  applyPriceSelection(
                    nextSelected,
                    setFormValue,
                    {
                      fallbackTaxSource: variantOption ?? productOption ?? null,
                      quantityUnit,
                    },
                  );
                });
              }
            }}
            placeholder="1"
          />
        ),
      } satisfies CrudField,
      {
        id: "uomPreview",
        label: t("sales.documents.items.uomPreview", "Normalized quantity"),
        type: "custom",
        layout: "full",
        component: ({ values }: FieldRenderProps) => {
          if (isCustomLine) return null;
          if (!isProductLine) return null;
          const quantity = parseUserNumber(values?.quantity) ?? Number.NaN;
          const enteredUnit = normalizeUnitCode(values?.quantityUnit);
          if (!Number.isFinite(quantity) || quantity <= 0 || !enteredUnit) {
            return (
              <p className="text-xs text-muted-foreground">
                {t(
                  "sales.documents.items.uomPreviewEmpty",
                  "Select unit and quantity to preview normalization.",
                )}
              </p>
            );
          }
          const selectedOption =
            unitOptions.find((option) => option.code === enteredUnit) ?? null;
          const baseOption =
            unitOptions.find((option) => option.isBase) ?? null;
          const factor = selectedOption?.toBaseFactor;
          if (!Number.isFinite(factor) || !factor || !baseOption) {
            return (
              <p className="text-xs text-muted-foreground">
                {t(
                  "sales.documents.items.uomPreviewUnavailable",
                  "Missing conversion to base unit.",
                )}
              </p>
            );
          }
          const normalized = normalizeQuantityPreview(quantity * factor);
          return (
            <p className="text-xs text-muted-foreground">
              {t(
                "sales.documents.items.uomPreviewTemplate",
                "{{quantity}} {{unit}} → {{normalized}} {{baseUnit}}",
                {
                  quantity,
                  unit: enteredUnit,
                  normalized,
                  baseUnit: baseOption.code,
                },
              )}
            </p>
          );
        },
      } satisfies CrudField,
      {
        id: "statusEntryId",
        label: t("sales.documents.items.status", "Status"),
        type: "custom",
        layout: "half",
        component: ({ value, setValue }: FieldRenderProps) => (
          <LookupSelect
            value={typeof value === "string" ? value : null}
            onChange={(next) => setValue(next ?? null)}
            placeholder={t(
              "sales.documents.items.statusPlaceholder",
              "Select status",
            )}
            emptyLabel={t("sales.documents.items.statusEmpty", "No status")}
            fetchItems={fetchLineStatusItems}
            loadingLabel={t(
              "sales.documents.items.statusLoading",
              "Loading statuses…",
            )}
            selectLabel={t("ui.lookupSelect.select", "Select")}
            selectedLabel={t("ui.lookupSelect.selected", "Selected")}
            clearLabel={t("ui.lookupSelect.clearSelection", "Clear selection")}
            startTypingLabel={t(
              "ui.lookupSelect.startTyping",
              "Start typing to search.",
            )}
            minQuery={1}
          />
        ),
      } satisfies CrudField,
      {
        id: "name",
        label: t("sales.documents.items.name", "Name"),
        type: "text",
        placeholder: t(
          "sales.documents.items.namePlaceholder",
          "Optional line name",
        ),
        layout: "full",
        required: isCustomLine,
      } satisfies CrudField,
    ];
  }, [
    applyPriceSelection,
    autoSelectSoleVariant,
    commitVariantSelection,
    convertUnitPriceForUnitChange,
    currencyCode,
    findTaxRateIdByValue,
    loadPrices,
    buildBuyerPriceQuery,
    buyerPriceId,
    buyerPriceScopeKey,
    productSelectionCount,
    isAutoPrice,
    isPickedCatalogPrice,
    loadBuyerPriceOption,
    preselectBuyerPrice,
    loadProductUnits,
    loadProductOptions,
    loadServiceOptions,
    loadVariantOptions,
    fetchLineStatusItems,
    deletedCatalogReference,
    priceLoading,
    priceOptions,
    productOption,
    serviceOption,
    unitOptions,
    orgUnitOptions,
    customUnitDatalistId,
    lineMode,
    variantOption,
    t,
    taxRateMap,
    taxRates,
    open,
    initialLine,
    resolveTaxSelection,
    selectPriceAfterRefresh,
    hasTaxMetadata,
    isShippedOrderLine,
    parseUserDecimal,
    parseUserNumber,
  ]);

  const groups = React.useMemo<CrudFormGroup[]>(() => {
    return [
      { id: "line-core", fields },
      {
        id: "line-custom",
        column: 2,
        title: t("entities.customFields.title", "Custom fields"),
        kind: "customFields",
      },
    ];
  }, [fields, t]);

  React.useEffect(() => {
    if (!open) return;
    if (!initialLine) {
      resetForm();
      return;
    }
    let cancelled = false;
    selectedProductIdRef.current = null;
    setDeletedCatalogReference(false);
    setEditingId(initialLine.id);
    const nextForm = defaultForm(initialLine.currencyCode ?? currencyCode);
    const meta = initialLine.metadata ?? {};
    const snapshot =
      (initialLine.catalogSnapshot as
        | Record<string, unknown>
        | null
        | undefined) ?? null;
    const snapshotProduct =
      snapshot &&
      typeof snapshot === "object" &&
      typeof (snapshot as CatalogSnapshotRecord).product === "object" &&
      (snapshot as CatalogSnapshotRecord).product
        ? ((snapshot as CatalogSnapshotRecord).product as Record<string, unknown>)
        : null;
    const snapshotVariant =
      snapshot &&
      typeof snapshot === "object" &&
      typeof (snapshot as CatalogSnapshotRecord).variant === "object" &&
      (snapshot as CatalogSnapshotRecord).variant
        ? ((snapshot as CatalogSnapshotRecord).variant as Record<string, unknown>)
        : null;
    const snapshotService =
      snapshot &&
      typeof snapshot === "object" &&
      typeof (snapshot as CatalogSnapshotRecord).service === "object" &&
      (snapshot as CatalogSnapshotRecord).service
        ? ((snapshot as CatalogSnapshotRecord).service as Record<string, unknown>)
        : null;
    const metaRec = (typeof meta === "object" && meta ? meta : null) as LineMetadataRecord | null;
    const metaLineMode =
      typeof metaRec?.lineMode === "string" &&
      (metaRec.lineMode === "custom" || metaRec.lineMode === "catalog" || metaRec.lineMode === "product" || metaRec.lineMode === "service")
        ? (metaRec.lineMode === "catalog" ? "product" : metaRec.lineMode as "custom" | "product" | "service")
        : metaRec?.customLine
          ? "custom"
          : undefined;
    nextForm.productId = initialLine.productId;
    nextForm.variantId = initialLine.productVariantId;
    nextForm.serviceId = initialLine.serviceId ?? null;
    nextForm.quantity = formatLocaleNumberInput(initialLine.quantity, locale);
    nextForm.quantityUnit = normalizeUnitCode(initialLine.quantityUnit) ?? null;
    const metaMode = metaRec?.priceMode;
    const resolvedPriceMode =
      metaMode === "net" || metaMode === "gross"
        ? metaMode
        : (initialLine.priceMode ?? "gross");
    const savedUnitPrice =
      resolvedPriceMode === "net"
        ? (initialLine.unitPriceNetExact ?? initialLine.unitPriceNet)
        : (initialLine.unitPriceGrossExact ?? initialLine.unitPriceGross);
    nextForm.unitPrice = formatLocaleDecimalInput(savedUnitPrice, locale);
    nextForm.priceMode = resolvedPriceMode;
    nextForm.taxRate = Number.isFinite(initialLine.taxRate)
      ? initialLine.taxRate
      : null;
    nextForm.name = initialLine.name ?? "";
    nextForm.catalogSnapshot = snapshot ?? null;
    nextForm.customFieldSetId = initialLine.customFieldSetId ?? null;
    nextForm.statusEntryId = initialLine.statusEntryId ?? null;
    nextForm.lineMode =
      metaLineMode ??
      (initialLine.serviceId ? "service" : undefined) ??
      (initialLine.productId || initialLine.productVariantId
        ? "product"
        : "custom");
    const metaTaxRateId =
      typeof metaRec?.taxRateId === "string"
        ? metaRec.taxRateId
        : null;
    const fallbackTaxRateId = findTaxRateIdByValue(nextForm.taxRate);
    const defaultTaxRateId =
      !Number.isFinite(nextForm.taxRate) && defaultTaxRateRef.current
        ? defaultTaxRateRef.current.id
        : null;
    nextForm.taxRateId = metaTaxRateId ?? fallbackTaxRateId ?? defaultTaxRateId;
    if (!Number.isFinite(nextForm.taxRate) && nextForm.taxRateId) {
      const matched = taxRatesRef.current.find(
        (rate) => rate.id === nextForm.taxRateId,
      );
      const numericRate = normalizeNumber(matched?.rate);
      if (Number.isFinite(numericRate)) {
        nextForm.taxRate = numericRate;
      }
    }
    let resolvedProductOption: ProductOption | null = null;
    let resolvedVariantOption: VariantOption | null = null;
    let resolvedServiceOption: ServiceOption | null = null;
    if (metaRec) {
      const metaRecord = metaRec;
      nextForm.priceId =
        typeof metaRecord.priceId === "string"
          ? metaRecord.priceId
          : null;
      const productTitle =
        typeof metaRecord.productTitle === "string"
          ? metaRecord.productTitle
          : initialLine.name;
      const productSku =
        typeof metaRecord.productSku === "string"
          ? metaRecord.productSku
          : null;
      const productThumbnail =
        typeof metaRecord.productThumbnail === "string"
          ? metaRecord.productThumbnail
          : null;
      if (productTitle && initialLine.productId) {
        const snapshotUom = snapshotProduct
          ? getUomProductFields(snapshotProduct)
          : { defaultUnit: null, defaultSalesUnit: null, defaultSalesUnitQuantity: Number.NaN };
        const option: ProductOption = {
          id: initialLine.productId,
          title: productTitle,
          sku: productSku,
          thumbnailUrl: productThumbnail,
          defaultUnit: snapshotUom.defaultUnit,
          defaultSalesUnit: snapshotUom.defaultSalesUnit,
          defaultSalesUnitQuantity: Number.isFinite(snapshotUom.defaultSalesUnitQuantity)
            ? snapshotUom.defaultSalesUnitQuantity
            : null,
        };
        productOptionsRef.current.set(initialLine.productId, option);
        resolvedProductOption = option;
      }
      const variantTitle =
        typeof metaRecord.variantTitle === "string"
          ? metaRecord.variantTitle
          : null;
      const variantSku =
        typeof metaRecord.variantSku === "string"
          ? metaRecord.variantSku
          : null;
      const variantThumb =
        typeof metaRecord.variantThumbnail === "string"
          ? metaRecord.variantThumbnail
          : productThumbnail;
      if (variantTitle && initialLine.productVariantId) {
        const option = {
          id: initialLine.productVariantId,
          title: variantTitle,
          sku: variantSku,
          thumbnailUrl: variantThumb ?? null,
        };
        variantOptionsRef.current.set(initialLine.productVariantId, option);
        resolvedVariantOption = option;
      }
      if (typeof metaRecord.serviceTitle === "string" && initialLine.serviceId) {
        const option: ServiceOption = {
          id: initialLine.serviceId,
          title: metaRecord.serviceTitle,
          description: snapshotService && typeof snapshotService.description === "string" ? snapshotService.description : null,
          scope: typeof metaRecord.serviceScope === "string"
            ? metaRecord.serviceScope
            : snapshotService && typeof snapshotService.scope === "string"
              ? snapshotService.scope
              : null,
          defaultPriceAmount: null,
          defaultPriceCurrencyCode: null,
          defaultMediaUrl: null,
          workRequirements: snapshotService && Array.isArray(snapshotService.workRequirements)
            ? snapshotService.workRequirements
            : [],
        };
        serviceOptionsRef.current.set(initialLine.serviceId, option);
        resolvedServiceOption = option;
      }
    }
    if (!resolvedProductOption && initialLine.productId && snapshotProduct) {
      const sp = snapshotProduct as SnapshotEntity;
      const snapshotTitle =
        typeof sp.title === "string" && sp.title.trim().length
          ? sp.title
          : (initialLine.name ?? initialLine.productId);
      const snapshotSku =
        typeof sp.sku === "string" && sp.sku.trim().length
          ? sp.sku
          : null;
      const snapshotThumb =
        typeof sp.thumbnailUrl === "string"
          ? sp.thumbnailUrl
          : typeof sp.thumbnail_url === "string"
            ? sp.thumbnail_url
            : null;
      const snapshotTaxRate = normalizeNumber(sp.taxRate, Number.NaN);
      const option: ProductOption = {
        id: initialLine.productId,
        title: snapshotTitle,
        sku: snapshotSku,
        thumbnailUrl: snapshotThumb,
        taxRateId: typeof sp.taxRateId === "string" ? sp.taxRateId : null,
        taxRate: Number.isFinite(snapshotTaxRate) ? snapshotTaxRate : null,
        defaultUnit: normalizeUnitCode(sp.defaultUnit ?? sp.default_unit),
        defaultSalesUnit: normalizeUnitCode(sp.defaultSalesUnit ?? sp.default_sales_unit),
        defaultSalesUnitQuantity: (() => {
          const raw = normalizeNumber(sp.defaultSalesUnitQuantity ?? sp.default_sales_unit_quantity, Number.NaN);
          return Number.isFinite(raw) ? raw : null;
        })(),
      };
      productOptionsRef.current.set(initialLine.productId, option);
      resolvedProductOption = option;
    }
    if (
      !resolvedVariantOption &&
      initialLine.productVariantId &&
      snapshotVariant
    ) {
      const sv = snapshotVariant as SnapshotEntity;
      const snapshotTitle =
        typeof sv.title === "string" && sv.title.trim().length
          ? sv.title
          : (initialLine.name ?? initialLine.productVariantId);
      const snapshotSku =
        typeof sv.sku === "string" && sv.sku.trim().length
          ? sv.sku
          : null;
      const snapshotThumb =
        typeof sv.thumbnailUrl === "string"
          ? sv.thumbnailUrl
          : typeof sv.thumbnail_url === "string"
            ? sv.thumbnail_url
            : (resolvedProductOption?.thumbnailUrl ??
              productOptionsRef.current.get(initialLine.productId ?? "")
                ?.thumbnailUrl ??
              null);
      const snapshotTaxRate = normalizeNumber(sv.taxRate, Number.NaN);
      const option: VariantOption = {
        id: initialLine.productVariantId,
        title: snapshotTitle,
        sku: snapshotSku,
        thumbnailUrl: snapshotThumb,
        taxRateId: typeof sv.taxRateId === "string" ? sv.taxRateId : null,
        taxRate: Number.isFinite(snapshotTaxRate) ? snapshotTaxRate : null,
      };
      variantOptionsRef.current.set(initialLine.productVariantId, option);
      resolvedVariantOption = option;
    }
    if (resolvedProductOption) {
      setProductOption(resolvedProductOption);
    } else {
      setProductOption(null);
    }
    if (resolvedVariantOption) {
      setVariantOption(resolvedVariantOption);
    } else {
      setVariantOption(null);
    }
    if (resolvedServiceOption) {
      setServiceOption(resolvedServiceOption);
    } else {
      setServiceOption(null);
    }
    const customValues = extractCustomFieldValues(
      initialLine as Record<string, unknown>,
    );
    const merged = { ...nextForm, ...customValues };
    const markDeletedCatalogReference = () => {
      if (cancelled) return;
      const nextMerged = { ...merged, lineMode: "custom" as const };
      setDeletedCatalogReference(true);
      setProductOption(null);
      setServiceOption(null);
      setVariantOption(null);
      setPriceOptions([]);
      setUnitOptions([]);
      setInitialValues(nextMerged);
      setLineMode("custom");
      setFormResetKey((prev) => prev + 1);
    };
    setInitialValues(merged);
    setLineMode(merged.lineMode);
    setFormResetKey((prev) => prev + 1);
    if (initialLine.serviceId) {
      void loadServiceOptionById(initialLine.serviceId)
        .then((currentService) => {
          if (cancelled || !currentService) return;
          if (merged.lineMode === "service") setServiceOption(currentService);
        })
        .catch((err) => {
          logger.error("sales.document.items.verifyServiceReference", { err });
        });
    }
    if (initialLine.productId && merged.lineMode === "product") {
      void (async () => {
        try {
          const currentProduct = await loadProductOptionById(
            initialLine.productId as string,
          );
          if (cancelled) return;
          if (!currentProduct) {
            markDeletedCatalogReference();
            return;
          }
          if (merged.lineMode !== "custom") {
            setProductOption(currentProduct);
          }
          if (initialLine.productVariantId) {
            await loadVariantOptions(
              initialLine.productId as string,
              currentProduct.thumbnailUrl,
            );
            if (cancelled) return;
            const currentVariant =
              variantOptionsRef.current.get(initialLine.productVariantId) ??
              null;
            if (!currentVariant) {
              markDeletedCatalogReference();
              return;
            }
            if (merged.lineMode !== "custom") {
              setVariantOption(currentVariant);
            }
          }
          setDeletedCatalogReference(false);
        } catch (err) {
          logger.error('sales.document.items.verifyCatalogReference', { err });
        }
      })();
      void loadProductUnits(initialLine.productId, resolvedProductOption).then(
        (options) => {
          if (cancelled) return;
          const requestedUnit = normalizeUnitCode(nextForm.quantityUnit);
          if (
            requestedUnit &&
            !options.some((entry) => entry.code === requestedUnit)
          ) {
            setUnitOptions((prev) => [
              ...prev,
              { code: requestedUnit, toBaseFactor: null, isBase: false },
            ]);
          }
        },
      );
      void loadPrices(
        initialLine.productId,
        initialLine.productVariantId,
        nextForm.quantity,
        nextForm.quantityUnit,
      );
    } else {
      setPriceOptions([]);
      setUnitOptions([]);
    }
    return () => {
      cancelled = true;
    };
  }, [
    currencyCode,
    findTaxRateIdByValue,
    initialLine,
    loadProductOptionById,
    loadServiceOptionById,
    loadPrices,
    loadProductUnits,
    loadVariantOptions,
    locale,
    open,
    resetForm,
  ]);

  const handleSubmitForm = React.useCallback(
    () => dialogContentRef.current?.querySelector("form")?.requestSubmit(),
    [],
  )
  const handleKeyDown = useDialogKeyHandler({
    onConfirm: handleSubmitForm,
    onCancel: closeDialog,
  })

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => (next ? onOpenChange(true) : closeDialog())}
    >
      <DialogContent
        className="sm:max-w-5xl"
        ref={dialogContentRef}
        onKeyDown={handleKeyDown}
        onSubmit={(event) => event.stopPropagation()}
      >
        <DialogHeader>
          <DialogTitle>
            {editingId
              ? t("sales.documents.items.editTitle", "Edit line")
              : t("sales.documents.items.addTitle", "Add line")}
          </DialogTitle>
        </DialogHeader>
        {isShippedOrderLine ? (
          <Alert status="information" style="lighter">
            <AlertDescription>
              {shipmentStateUnknown
                ? t(
                    "sales.documents.items.shippedLineLockPending",
                    "Pricing is locked until this order's shipments have been read. Reopen the order to try again — you can still edit the name and raise the quantity.",
                  )
                : t(
                    "sales.documents.items.shippedLineLocked",
                    "Pricing is locked on this line because it already has shipped items. You can still edit the name and quantity.",
                  )}
            </AlertDescription>
          </Alert>
        ) : null}
        <CrudForm<LineFormState>
          key={formResetKey}
          formId={`record-lock:sales.${kind}:${documentId ?? "pending"}`}
          resourceKind={`sales.${kind}`}
          resourceId={documentId ?? undefined}
          embedded
          fields={fields}
          groups={groups}
          entityId={customFieldEntityId}
          initialValues={initialValues}
          submitLabel={
            editingId
              ? t("sales.documents.items.save", "Save changes")
              : t("sales.documents.items.addLine", "Add item")
          }
          onSubmit={handleFormSubmit}
          onSubmitSuccess={async () => {
            if (onDraftSaved) return;
            if (onSaved) await onSaved();
            closeDialog();
          }}
          loadingMessage={t("sales.documents.items.loading", "Loading items…")}
        />
      </DialogContent>
    </Dialog>
  );
}
