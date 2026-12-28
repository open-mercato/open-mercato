"use client";

import * as React from "react";
import { extensionPoints } from "@open-mercato/core/modules/sales/extension-points";
import { apiCall, withScopedApiRequestHeaders } from "@open-mercato/ui/backend/utils/apiCall";
import { buildOptimisticLockHeader } from "@open-mercato/ui/backend/utils/optimisticLock";
import { deleteCrud } from "@open-mercato/ui/backend/utils/crud";
import { normalizeCrudServerError } from "@open-mercato/ui/backend/utils/serverErrors";
import { ErrorMessage, LoadingMessage, TabEmptyState } from "@open-mercato/ui/backend/detail";
import { IconButton } from "@open-mercato/ui/primitives/icon-button";
import { SimpleTooltip } from "@open-mercato/ui/primitives/tooltip";
import { flash } from "@open-mercato/ui/backend/FlashMessages";
import { Pencil, Trash2 } from "lucide-react";
import {
  DictionaryValue,
  type DictionaryMap,
  createDictionaryMap,
  normalizeDictionaryEntries,
} from "@open-mercato/core/modules/dictionaries/components/dictionaryAppearance";
import { cn } from "@open-mercato/shared/lib/utils";
import { useT, useLocale } from "@open-mercato/shared/lib/i18n/context";
import { useOrganizationScopeDetail } from "@open-mercato/shared/lib/frontend/useOrganizationScope";
import { useConfirmDialog } from "@open-mercato/ui/backend/confirm-dialog";
import { emitSalesDocumentTotalsRefresh } from "@open-mercato/core/modules/sales/lib/frontend/documentTotalsEvents";
import { isActiveShipmentStatus } from "@open-mercato/core/modules/sales/lib/shipments/status";
import { LineItemDialog } from "./LineItemDialog";
import { handleSectionMutationError, salesDocumentMutationVersion } from "./optimisticLock";
import { useSalesDocumentMutation } from "./useSalesDocumentMutation";
import type { SalesLineRecord } from "./lineItemTypes";
import {
  formatMoney,
  grossFromNet,
  netFromGross,
  normalizeNumber,
  resolveLineDiscountDisplay,
  toExactAmount,
} from "./lineItemUtils";
import { absDecimal, decimalToNumber, decimalToString, multiplyDecimals } from "@open-mercato/shared/lib/decimal";
import type { SectionAction } from "@open-mercato/ui/backend/detail";
import { extractCustomFieldValues } from "./customFieldHelpers";
import { canonicalizeUnitCode } from "@open-mercato/shared/lib/units/unitCodes";
import type { SalesLineUomSnapshot } from "../../lib/types";
import { useInjectionDataWidgets } from "@open-mercato/ui/backend/injection/useInjectionDataWidgets";
import type { InjectionColumnDefinition } from "@open-mercato/shared/modules/widgets/injection";
import { OrderItemsInjectionContext } from "../../widgets/injection/order-items-context";
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('sales')

function DisabledActionHint({
  label,
  reason,
  children,
}: {
  label: string
  reason?: string
  children: React.ReactNode
}) {
  const [open, setOpen] = React.useState(false)
  const touchOpenRef = React.useRef(false)
  if (!reason) return <>{children}</>
  return (
    <SimpleTooltip
      content={reason}
      open={open}
      onOpenChange={(nextOpen) => {
        if (nextOpen || !touchOpenRef.current) setOpen(nextOpen)
      }}
    >
      <span
        className="inline-flex rounded-md focus-visible:outline-none focus-visible:shadow-focus"
        tabIndex={0}
        aria-label={`${label}: ${reason}`}
        onClick={(event) => event.stopPropagation()}
        onPointerDown={(event) => {
          if (event.pointerType !== 'touch') return
          touchOpenRef.current = true
          setOpen(true)
          event.currentTarget.focus()
        }}
        onBlur={() => {
          touchOpenRef.current = false
          setOpen(false)
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return
          touchOpenRef.current = false
          setOpen(false)
        }}
      >
        {children}
      </span>
    </SimpleTooltip>
  )
}

type ResolvedUnitPriceReference = {
  grossPerReference: string;
  referenceUnitCode: string;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSalesLineUomSnapshot(
  value: unknown,
): value is SalesLineUomSnapshot {
  if (!isPlainObject(value)) return false;
  return (
    value.version === 1 &&
    typeof value.enteredQuantity === "string" &&
    typeof value.toBaseFactor === "string" &&
    typeof value.normalizedQuantity === "string"
  );
}

function extractUomSnapshot(
  item: Record<string, unknown>,
): SalesLineUomSnapshot | null {
  const raw = item.uom_snapshot ?? item.uomSnapshot;
  if (isSalesLineUomSnapshot(raw)) return raw;
  return null;
}

function resolveUnitPriceReference(
  snapshot: SalesLineUomSnapshot | Record<string, unknown> | null,
): ResolvedUnitPriceReference | null {
  if (!snapshot) return null;

  const ref = isSalesLineUomSnapshot(snapshot)
    ? snapshot.unitPriceReference
    : isPlainObject(snapshot)
      ? isPlainObject(snapshot.unitPriceReference)
        ? snapshot.unitPriceReference
        : isPlainObject(snapshot.unit_price_reference)
          ? snapshot.unit_price_reference
          : null
      : null;

  if (!ref || !isPlainObject(ref)) return null;

  const refRecord = ref as Record<string, unknown>;
  const grossPerReference = toExactAmount(
    refRecord.grossPerReference ?? refRecord.gross_per_reference,
  );
  if (grossPerReference === null) return null;

  const referenceUnitCode =
    typeof refRecord.referenceUnitCode === "string"
      ? refRecord.referenceUnitCode
      : typeof refRecord.reference_unit_code === "string"
        ? refRecord.reference_unit_code
        : typeof refRecord.referenceUnit === "string"
          ? refRecord.referenceUnit
          : null;
  if (!referenceUnitCode) return null;

  return { grossPerReference, referenceUnitCode };
}

function getUomFields(item: Record<string, unknown>) {
  const uomSnapshot = extractUomSnapshot(item);
  return {
    normalizedQuantity: (item.normalized_quantity ?? item.normalizedQuantity ?? null) as
      | number
      | string
      | null,
    normalizedUnit: (item.normalized_unit ?? item.normalizedUnit ?? null) as string | null,
    quantityUnit: (item.quantity_unit ?? item.quantityUnit ?? null) as string | null,
    uomSnapshot,
  };
}

function resolveInjectedColumnValue(
  row: Record<string, unknown>,
  accessorKey: string,
): unknown {
  const segments = accessorKey.split(".").filter(Boolean);
  let current: unknown = row;
  for (const segment of segments) {
    if (!current || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

const LINES_PAGE_SIZE = 100;
// Upper bound on line pages fetched for one document, so an API that ignores `page`
// cannot spin the loader forever.
const LINES_MAX_PAGES = 200;

const SHIPMENTS_PAGE_SIZE = 100;
// A single order beyond this many shipment pages is pathological; stopping there
// keeps the shipped state explicitly unresolved rather than silently partial.
const SHIPMENTS_MAX_PAGES = 50;

type SalesDocumentItemsSectionProps = {
  documentId: string;
  kind: "order" | "quote";
  currencyCode: string | null | undefined;
  documentUpdatedAt?: string | null;
  customerId?: string | null;
  channelId?: string | null;
  organizationId?: string | null;
  tenantId?: string | null;
  onActionChange?: (action: SectionAction | null) => void;
  onItemsChange?: (items: SalesLineRecord[]) => void;
  onDocumentChanged?: () => Promise<void>;
  /** Disables line writes: on an external order they would all be rejected. */
  amountsReadOnly?: boolean;
};

export function SalesDocumentItemsSection({
  documentId,
  kind,
  currencyCode,
  documentUpdatedAt,
  customerId,
  channelId,
  organizationId: orgFromProps,
  tenantId: tenantFromProps,
  onActionChange,
  onItemsChange,
  onDocumentChanged,
  amountsReadOnly = false,
}: SalesDocumentItemsSectionProps) {
  const t = useT();
  const runDocumentMutation = useSalesDocumentMutation(kind, documentId);
  const locale = useLocale();
  const { organizationId, tenantId } = useOrganizationScopeDetail();
  const { confirm, ConfirmDialogElement } = useConfirmDialog();
  const resolvedOrganizationId = orgFromProps ?? organizationId ?? null;
  const resolvedTenantId = tenantFromProps ?? tenantId ?? null;
  const [items, setItems] = React.useState<SalesLineRecord[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = React.useState(false);
  const [lineForEdit, setLineForEdit] = React.useState<SalesLineRecord | null>(
    null,
  );
  const [lineStatusMap, setLineStatusMap] = React.useState<DictionaryMap>({});
  const [shippedTotals, setShippedTotals] = React.useState<Map<string, number>>(
    new Map(),
  );
  // Quotes have no shipments at all, so their shipped state is known up front.
  // For orders it stays unknown until every shipment page has been read — an
  // empty map from a pending or failed load must never read as "nothing shipped".
  const [shippedTotalsResolved, setShippedTotalsResolved] = React.useState(
    kind !== "order",
  );

  const { widgets: allColumnWidgets, isLoading: injectedColumnsLoading, error: injectedColumnsError } = useInjectionDataWidgets(
    extensionPoints.hosts.orderItemColumns.spotId,
  );
  const columnWidgets = kind === "order" ? allColumnWidgets : [];
  const injectedColumns = React.useMemo<InjectionColumnDefinition[]>(() => {
    const cols: InjectionColumnDefinition[] = [];
    for (const widget of columnWidgets) {
      if (!("columns" in widget)) continue;
      for (const def of (widget as { columns?: InjectionColumnDefinition[] })
        .columns ?? []) {
        cols.push(def);
      }
    }
    return cols;
  }, [columnWidgets]);

  const resourcePath = React.useMemo(
    () => (kind === "order" ? "sales/order-lines" : "sales/quote-lines"),
    [kind],
  );
  const documentKey = kind === "order" ? "orderId" : "quoteId";
  const lineStatusesLoaded = React.useRef(false);
  const itemsLoadedForDocument = React.useRef<string | null>(null);
  const itemsLoadSeq = React.useRef(0);
  const shipmentsLoadedForDocument = React.useRef<string | null>(null);
  const loadLineStatuses = React.useCallback(async () => {
    try {
      const params = new URLSearchParams({ page: "1", pageSize: "100" });
      const response = await apiCall<{
        items?: Array<Record<string, unknown>>;
      }>(`/api/sales/order-line-statuses?${params.toString()}`, undefined, {
        fallback: { items: [] },
      });
      const entries = normalizeDictionaryEntries(response.result?.items ?? [], { sort: false });
      setLineStatusMap(createDictionaryMap(entries));
    } catch (err) {
      logger.error('sales.document.line-statuses.load', { err });
      setLineStatusMap({});
    }
  }, []);

  const loadItems = React.useCallback(async () => {
    const loadSeq = ++itemsLoadSeq.current;
    const isCurrentLoad = () => loadSeq === itemsLoadSeq.current;
    setLoading(true);
    setError(null);
    try {
      const collectedItems: Array<Record<string, unknown>> = [];
      const seenIds = new Set<string>();
      let loaded = false;
      let complete = false;
      let page = 1;
      while (page <= LINES_MAX_PAGES) {
        const params = new URLSearchParams({
          page: String(page),
          pageSize: String(LINES_PAGE_SIZE),
          [documentKey]: documentId,
        });
        const response = await apiCall<{
          items?: Array<Record<string, unknown>>;
          total?: unknown;
        }>(`/api/${resourcePath}?${params.toString()}`, undefined, {
          fallback: { items: [] },
        });
        if (!response.ok || !Array.isArray(response.result?.items)) {
          if (page > 1) throw new Error("[internal] sales line page failed to load");
          complete = true;
          break;
        }
        loaded = true;
        const pageItems = response.result.items;
        let added = 0;
        pageItems.forEach((item) => {
          const id = typeof item.id === "string" ? item.id : null;
          if (id && seenIds.has(id)) return;
          if (id) seenIds.add(id);
          collectedItems.push(item);
          added += 1;
        });
        const reportedTotal = normalizeNumber(response.result?.total, Number.NaN);
        const hasMore =
          added > 0 &&
          pageItems.length >= LINES_PAGE_SIZE &&
          (!Number.isFinite(reportedTotal) || collectedItems.length < reportedTotal);
        if (!hasMore) {
          complete = true;
          break;
        }
        page += 1;
      }
      if (!complete) throw new Error("[internal] sales line page limit reached");
      if (!isCurrentLoad()) return;
      if (loaded) {
        const mapped = collectedItems.flatMap<SalesLineRecord>(
          (item) => {
            const id = typeof item.id === "string" ? item.id : null;
            if (!id) return [];
            const taxRate = normalizeNumber(
              item.tax_rate ?? item.taxRate,
              0,
            );
            const customFields = extractCustomFieldValues(
              item as Record<string, unknown>,
            );
            const name =
              typeof item.name === "string"
                ? item.name
                : typeof item.catalog_snapshot === "object" &&
                    item.catalog_snapshot &&
                    typeof (item.catalog_snapshot as Record<string, unknown>).name === "string"
                  ? (item.catalog_snapshot as Record<string, unknown>).name as string
                  : null;
            const description =
              typeof item.description === "string" && item.description.trim()
                ? item.description
                : null;
            const quantity = normalizeNumber(item.quantity, 0);
            const uomFields = getUomFields(item);
            const quantityUnit = canonicalizeUnitCode(uomFields.quantityUnit);
            const normalizedQuantity = normalizeNumber(
              uomFields.normalizedQuantity,
              quantity,
            );
            const normalizedUnit =
              canonicalizeUnitCode(uomFields.normalizedUnit) ?? quantityUnit;
            const uomSnapshot = uomFields.uomSnapshot;
            const unitPriceNetRaw = toExactAmount(
              item.unit_price_net ?? item.unitPriceNet,
            );
            const unitPriceGrossRaw = toExactAmount(
              item.unit_price_gross ?? item.unitPriceGross,
            );
            const unitPriceNetExact =
              unitPriceNetRaw ??
              (unitPriceGrossRaw !== null
                ? netFromGross(unitPriceGrossRaw, taxRate)
                : "0");
            const unitPriceGrossExact =
              unitPriceGrossRaw ??
              (unitPriceNetRaw !== null
                ? grossFromNet(unitPriceNetRaw, taxRate)
                : "0");
            const totalNetExact =
              toExactAmount(item.total_net_amount ?? item.totalNetAmount) ??
              decimalToString(multiplyDecimals(unitPriceNetExact, quantity));
            const totalGrossExact =
              toExactAmount(item.total_gross_amount ?? item.totalGrossAmount) ??
              decimalToString(multiplyDecimals(unitPriceGrossExact, quantity));
            const discountAmountExact =
              toExactAmount(item.discount_amount ?? item.discountAmount) ?? "0";
            const priceModeRaw =
              item.metadata &&
              typeof item.metadata === "object"
                ? (item.metadata as Record<string, unknown>).priceMode
                : null;
            const priceMode = priceModeRaw === "net" ? "net" : "gross";
            const customFieldSetId =
              typeof item.custom_field_set_id === "string"
                ? item.custom_field_set_id
                : typeof item.customFieldSetId === "string"
                  ? item.customFieldSetId
                  : null;
            const statusEntryId =
              typeof item.status_entry_id === "string"
                ? item.status_entry_id
                : typeof item.statusEntryId === "string"
                  ? item.statusEntryId
                  : null;
            const status = typeof item.status === "string" ? item.status : null;
            const record: SalesLineRecord = {
              id,
              name,
              description,
              productId:
                typeof item.product_id === "string" ? item.product_id : null,
              productVariantId:
                typeof item.product_variant_id === "string"
                  ? item.product_variant_id
                  : null,
              serviceId:
                typeof item.service_id === "string" ? item.service_id : null,
              kind: typeof item.kind === "string" ? item.kind : null,
              quantity,
              quantityUnit,
              normalizedQuantity,
              normalizedUnit,
              currencyCode:
                typeof item.currency_code === "string"
                  ? item.currency_code
                  : typeof currencyCode === "string"
                    ? currencyCode
                    : null,
              unitPriceNet: decimalToNumber(unitPriceNetExact),
              unitPriceGross: decimalToNumber(unitPriceGrossExact),
              unitPriceNetExact,
              unitPriceGrossExact,
              discountAmount: decimalToNumber(discountAmountExact),
              discountAmountExact,
              discountPercent: normalizeNumber(
                item.discount_percent ?? item.discountPercent,
                0,
              ),
              taxRate,
              totalNet: decimalToNumber(totalNetExact),
              totalGross: decimalToNumber(totalGrossExact),
              totalNetExact,
              totalGrossExact,
              priceMode,
              uomSnapshot,
              metadata:
                (item.metadata as Record<string, unknown> | null | undefined) ??
                null,
              catalogSnapshot:
                (item.catalog_snapshot as
                  | Record<string, unknown>
                  | null
                  | undefined) ?? null,
              customFieldSetId,
              customFields: Object.keys(customFields).length
                ? customFields
                : null,
              status,
              statusEntryId,
            };
            return [record];
          },
        );
        setItems(mapped);
        if (onItemsChange) onItemsChange(mapped);
      } else {
        setItems([]);
        if (onItemsChange) onItemsChange([]);
      }
    } catch (err) {
      if (!isCurrentLoad()) return;
      logger.error('sales.document.items.load', { err });
      setError(t("sales.documents.items.errorLoad", "Failed to load items."));
      setItems([]);
      if (onItemsChange) onItemsChange([]);
    } finally {
      if (isCurrentLoad()) setLoading(false);
    }
  }, [currencyCode, documentId, documentKey, onItemsChange, resourcePath, t]);

  const loadShippedTotals = React.useCallback(async () => {
    if (kind !== "order") {
      setShippedTotals(new Map());
      setShippedTotalsResolved(true);
      return;
    }
    setShippedTotals(new Map());
    setShippedTotalsResolved(false);
    try {
      const totals = new Map<string, number>();
      let page = 1;
      let collected = 0;
      let complete = false;
      while (page <= SHIPMENTS_MAX_PAGES) {
        const params = new URLSearchParams({
          page: String(page),
          pageSize: String(SHIPMENTS_PAGE_SIZE),
          orderId: documentId,
        });
        const response = await apiCall<{
          items?: Array<Record<string, unknown>>;
          total?: unknown;
        }>(`/api/sales/shipments?${params.toString()}`, undefined, {
          fallback: { items: [] },
        });
        if (!response.ok || !Array.isArray(response.result?.items)) return;
        const shipments = response.result.items;
        shipments.forEach((shipment) => {
          if (!isActiveShipmentStatus(shipment.status)) return;
          const entries = Array.isArray(shipment.items)
            ? (shipment.items as Array<Record<string, unknown>>)
            : [];
          entries.forEach((entry) => {
            const lineId =
              typeof entry.orderLineId === "string"
                ? entry.orderLineId
                : typeof entry.order_line_id === "string"
                  ? entry.order_line_id
                  : null;
            if (!lineId) return;
            const quantity = normalizeNumber(entry.quantity, 0);
            if (!Number.isFinite(quantity) || quantity <= 0) return;
            const current = totals.get(lineId) ?? 0;
            totals.set(lineId, current + quantity);
          });
        });
        collected += shipments.length;
        const reportedTotal = normalizeNumber(response.result?.total, Number.NaN);
        const hasMore =
          shipments.length >= SHIPMENTS_PAGE_SIZE &&
          (!Number.isFinite(reportedTotal) || collected < reportedTotal);
        if (!hasMore) {
          complete = true;
          break;
        }
        page += 1;
      }
      if (!complete) return;
      setShippedTotals(totals);
      setShippedTotalsResolved(true);
    } catch (err) {
      logger.error('sales.document.shipments.load', { err });
    }
  }, [documentId, kind]);

  React.useEffect(() => {
    if (lineStatusesLoaded.current) return;
    lineStatusesLoaded.current = true;
    void loadLineStatuses();
  }, [loadLineStatuses]);

  React.useEffect(() => {
    if (!documentId) return;
    if (itemsLoadedForDocument.current === documentId) return;
    itemsLoadedForDocument.current = documentId;
    void loadItems();
  }, [documentId, loadItems]);

  React.useEffect(() => {
    if (kind !== "order") {
      shipmentsLoadedForDocument.current = null;
      setShippedTotals(new Map());
      setShippedTotalsResolved(true);
      return;
    }
    const key = `${kind}:${documentId}`;
    if (shipmentsLoadedForDocument.current === key) return;
    shipmentsLoadedForDocument.current = key;
    void loadShippedTotals();
  }, [documentId, kind, loadShippedTotals]);

  const openCreate = React.useCallback(() => {
    setLineForEdit(null);
    setDialogOpen(true);
  }, []);

  React.useEffect(() => {
    if (!onActionChange) return;
    onActionChange({
      label: t("sales.documents.items.add", "Add item"),
      onClick: openCreate,
      disabled: amountsReadOnly,
    });
    return () => onActionChange(null);
  }, [amountsReadOnly, onActionChange, openCreate, t]);

  const handleEdit = React.useCallback(
    (line: SalesLineRecord) => {
      if (amountsReadOnly) return;
      setLineForEdit(line);
      setDialogOpen(true);
    },
    [amountsReadOnly],
  );

  const resolveVariantInfo = React.useCallback((record: SalesLineRecord) => {
    const meta =
      (record.metadata as Record<string, unknown> | null | undefined) ?? null;
    const snapshot =
      (record.catalogSnapshot as Record<string, unknown> | null | undefined) ??
      null;
    const variantSnapshot =
      snapshot &&
      typeof snapshot.variant === "object" &&
      snapshot.variant
        ? (snapshot.variant as Record<string, unknown>)
        : null;
    const variantTitle =
      meta && typeof meta.variantTitle === "string"
        ? meta.variantTitle
        : variantSnapshot && typeof variantSnapshot.name === "string"
          ? variantSnapshot.name
          : null;
    const variantSku =
      meta && typeof meta.variantSku === "string"
        ? meta.variantSku
        : variantSnapshot && typeof variantSnapshot.sku === "string"
          ? variantSnapshot.sku
          : null;

    return { variantTitle, variantSku };
  }, []);

  const handleDelete = React.useCallback(
    async (line: SalesLineRecord) => {
      const confirmed = await confirm({
        title: t(
          "sales.documents.items.deleteConfirm",
          "Delete this line item?",
        ),
        variant: "destructive",
      });
      if (!confirmed) return;
      let deletedOk = false;
      try {
        await runDocumentMutation(
          async () => {
            const result = await withScopedApiRequestHeaders(
              buildOptimisticLockHeader(salesDocumentMutationVersion({ kind, id: documentId, updatedAt: documentUpdatedAt }, t)),
              () =>
                deleteCrud(resourcePath, {
                  body: {
                    id: line.id,
                    [documentKey]: documentId,
                    organizationId: resolvedOrganizationId ?? undefined,
                    tenantId: resolvedTenantId ?? undefined,
                  },
                  errorMessage: t(
                    "sales.documents.items.errorDelete",
                    "Failed to delete line.",
                  ),
                }),
            );
            deletedOk = Boolean(result.ok);
            return result;
          },
          { id: line.id, [documentKey]: documentId },
          {
            onSuccess: async () => {
              if (!deletedOk) return;
              flash(t("sales.documents.items.deleted", "Line removed."), "success");
              await loadItems();
              if (onDocumentChanged) await onDocumentChanged();
              emitSalesDocumentTotalsRefresh({ documentId, kind });
            },
          },
        );
      } catch (err) {
        if (handleSectionMutationError(err, t, () => {
          void loadItems();
          void onDocumentChanged?.();
        })) return;
        logger.error('sales.document.items.delete', { err });
        const normalized = normalizeCrudServerError(err);
        const fallback = t(
          "sales.documents.items.errorDelete",
          "Failed to delete line.",
        );
        flash(normalized.message || fallback, "error");
      }
    },
    [
      confirm,
      documentId,
      documentKey,
      documentUpdatedAt,
      kind,
      loadItems,
      onDocumentChanged,
      resolvedOrganizationId,
      resourcePath,
      t,
      resolvedTenantId,
      runDocumentMutation,
    ],
  );

  const renderStatus = React.useCallback(
    (line: SalesLineRecord) => {
      const value = line.status ?? null;
      if (!value) {
        return (
          <span className="text-xs text-muted-foreground">
            {t("sales.documents.items.table.statusEmpty", "No status")}
          </span>
        );
      }
      return (
        <DictionaryValue
          value={value}
          map={lineStatusMap}
          appearance="dot"
          fallback={<span className="text-xs font-medium">{value}</span>}
          className="text-xs font-medium"
          iconWrapperClassName="inline-flex h-6 w-6 items-center justify-center rounded bg-muted text-muted-foreground"
          iconClassName="h-3.5 w-3.5"
          colorClassName="h-4 w-4 rounded-full border border-border/70"
        />
      );
    },
    [lineStatusMap, t],
  );

  const showDiscountColumn = React.useMemo(
    () => items.some((item) => resolveLineDiscountDisplay(item) !== null),
    [items],
  );

  const renderImage = (record: SalesLineRecord) => {
    const meta =
      (record.metadata as Record<string, unknown> | null | undefined) ?? {};
    const snapshot =
      (record.catalogSnapshot as Record<string, unknown> | null | undefined) ??
      {};
    const productSnapshot: Record<string, unknown> =
      typeof snapshot === "object" && snapshot
        ? ((snapshot.product as Record<string, unknown>) ?? {})
        : {};
    const variantSnapshot: Record<string, unknown> =
      typeof snapshot === "object" && snapshot
        ? ((snapshot.variant as Record<string, unknown>) ?? {})
        : {};
    const productThumb =
      (meta &&
        typeof meta.productThumbnail === "string" &&
        meta.productThumbnail) ||
      (productSnapshot &&
        typeof productSnapshot.thumbnailUrl === "string" &&
        productSnapshot.thumbnailUrl) ||
      null;
    const variantThumb =
      (meta &&
        typeof meta.variantThumbnail === "string" &&
        meta.variantThumbnail) ||
      (variantSnapshot &&
        typeof variantSnapshot.thumbnailUrl === "string" &&
        variantSnapshot.thumbnailUrl) ||
      null;
    const thumbnail = variantThumb ?? productThumb;
    if (thumbnail) {
      return (
        <img
          src={thumbnail}
          alt={record.name ?? record.id}
          className="h-10 w-10 rounded border object-cover"
        />
      );
    }
    return (
      <div className="flex h-10 w-10 items-center justify-center rounded border bg-muted text-xs text-muted-foreground">
        N/A
      </div>
    );
  };

  return (
    <OrderItemsInjectionContext.Provider value={{ documentId, kind }}>
    <div className="space-y-4">
      {kind === "order" && injectedColumnsError ? (
        <ErrorMessage label={t('ui.dataTable.extensions.error', 'Some table extensions could not load. Reload the page to retry.')} />
      ) : null}
      {loading || (kind === "order" && injectedColumnsLoading) ? (
        <LoadingMessage
          label={t("sales.documents.items.loading", "Loading items…")}
          className="border-0 bg-transparent p-0 py-8 justify-center"
        />
      ) : error ? (
        <p className="text-sm text-destructive">{error}</p>
      ) : items.length === 0 ? (
        <TabEmptyState
          title={t("sales.documents.items.empty", "No items yet.")}
          description={t(
            "sales.documents.items.subtitle",
            "Add products and configure pricing for this document.",
          )}
          action={{
            label: t("sales.documents.items.add", "Add item"),
            onClick: openCreate,
            disabled: amountsReadOnly,
          }}
        />
      ) : (
        <div className="relative overflow-x-auto rounded border">
          <table className="w-full text-sm">
            <thead className="bg-muted">
              <tr className="text-left">
                <th className="px-3 py-2 font-medium">
                  {t("sales.documents.items.table.product", "Product")}
                </th>
                <th className="px-3 py-2 font-medium">
                  {t("sales.documents.items.table.status", "Status")}
                </th>
                <th className="px-3 py-2 font-medium">
                  {t("sales.documents.items.table.quantity", "Qty")}
                </th>
                <th className="px-3 py-2 font-medium">
                  {t("sales.documents.items.table.unit", "Unit price")}
                </th>
                {showDiscountColumn ? (
                  <th className="px-3 py-2 font-medium whitespace-nowrap">
                    {t("sales.documents.items.table.discount", "Discount")}
                  </th>
                ) : null}
                <th className="px-3 py-2 font-medium">
                  {t("sales.documents.items.table.total", "Total")}
                </th>
                {injectedColumns.map((col) => (
                  <th
                    key={col.id}
                    className="px-3 py-2 font-medium whitespace-nowrap"
                  >
                    {col.headerKey ? t(col.headerKey, col.header) : col.header}
                  </th>
                ))}
                <th className="px-3 py-2 font-medium sr-only">
                  {t("sales.documents.items.table.actions", "Actions")}
                </th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => {
                const meta =
                  (item.metadata as
                    | Record<string, unknown>
                    | null
                    | undefined) ?? null;
                const { variantTitle, variantSku } = resolveVariantInfo(item);
                const productSku =
                  meta && typeof meta.productSku === "string"
                    ? meta.productSku
                    : null;
                const variantLabel = variantTitle ?? variantSku;
                const variantSuffix =
                  variantSku && variantLabel && variantSku !== variantLabel
                    ? ` • ${variantSku}`
                    : "";
                const showProductSku =
                  productSku && productSku !== variantSku ? productSku : null;
                const shippedQuantity = Math.max(
                  0,
                  shippedTotals.get(item.id) ?? 0,
                );
                const quantityLabel = item.quantityUnit
                  ? `${item.quantity} ${item.quantityUnit}`
                  : String(item.quantity);
                const showNormalized =
                  Number.isFinite(item.normalizedQuantity) &&
                  item.normalizedQuantity > 0 &&
                  (item.normalizedUnit ?? null) &&
                  (Math.abs(item.normalizedQuantity - item.quantity) >
                    0.000001 ||
                    (item.normalizedUnit ?? null) !==
                      (item.quantityUnit ?? null));
                const unitPriceReference = resolveUnitPriceReference(
                  item.uomSnapshot,
                );
                const discount = resolveLineDiscountDisplay(item);

                return (
                  <tr
                    key={item.id}
                    className={cn(
                      "border-t transition-colors",
                      amountsReadOnly ? "" : "cursor-pointer hover:bg-muted/50",
                    )}
                    onClick={() => handleEdit(item)}
                  >
                    <td className="px-3 py-3">
                      <div className="flex items-center gap-3">
                        {renderImage(item)}
                        <div className="min-w-0">
                          <div className="truncate font-medium">
                            {item.name ??
                              t("sales.documents.items.untitled", "Untitled")}
                          </div>
                          {variantLabel ? (
                            <div className="text-xs text-muted-foreground truncate">
                              {variantLabel}
                              {variantSuffix}
                            </div>
                          ) : null}
                          {showProductSku ? (
                            <div className="text-xs text-muted-foreground truncate">
                              {showProductSku}
                            </div>
                          ) : null}
                          {item.description ? (
                            <div
                              className="text-xs text-muted-foreground line-clamp-2"
                              title={item.description}
                            >
                              {item.description}
                            </div>
                          ) : null}
                        </div>
                      </div>
                    </td>
                    <td className="px-3 py-3">
                      <div className="flex items-center">
                        {renderStatus(item)}
                      </div>
                    </td>
                    <td className="px-3 py-3">
                      <div className="flex flex-col gap-0.5">
                        <span className="font-medium">{quantityLabel}</span>
                        {showNormalized ? (
                          <span className="text-xs text-muted-foreground">
                            {item.normalizedQuantity} {item.normalizedUnit}
                          </span>
                        ) : null}
                        {shippedQuantity > 0 ? (
                          <span className="text-xs text-muted-foreground">
                            {t(
                              "sales.documents.items.table.shipped",
                              "{{shipped}} / {{total}} shipped",
                              {
                                shipped: shippedQuantity,
                                total: item.quantity,
                              },
                            )}
                          </span>
                        ) : null}
                      </div>
                    </td>
                    <td className="px-3 py-3">
                      <div className="flex flex-col gap-0.5">
                        <span className="font-mono text-sm">
                          {formatMoney(
                            item.unitPriceGrossExact ?? item.unitPriceGross,
                            item.currencyCode ?? currencyCode ?? undefined,
                            locale,
                          )}{" "}
                          <span className="text-xs text-muted-foreground">
                            {t("sales.documents.items.table.gross", "gross")}
                          </span>
                        </span>
                        <span className="font-mono text-xs text-muted-foreground">
                          {formatMoney(
                            item.unitPriceNetExact ?? item.unitPriceNet,
                            item.currencyCode ?? currencyCode ?? undefined,
                            locale,
                          )}{" "}
                          {t("sales.documents.items.table.net", "net")}
                        </span>
                        {unitPriceReference ? (
                          <span className="text-xs text-muted-foreground">
                            {t(
                              "sales.documents.items.table.unitPriceReference",
                              "{{value}} per 1 {{unit}}",
                              {
                                value: formatMoney(
                                  unitPriceReference.grossPerReference,
                                  item.currencyCode ??
                                    currencyCode ??
                                    undefined,
                                  locale,
                                ),
                                unit: unitPriceReference.referenceUnitCode,
                              },
                            )}
                          </span>
                        ) : null}
                      </div>
                    </td>
                    {showDiscountColumn ? (
                      <td className="px-3 py-3">
                        {discount ? (
                          <div className="flex flex-col gap-0.5">
                            {discount.amount !== null ? (
                              <span className="font-mono text-sm">
                                {t(
                                  discount.amount < 0
                                    ? "sales.documents.items.table.markupAmount"
                                    : "sales.documents.items.table.discountAmount",
                                  discount.amount < 0 ? "+{{value}}" : "−{{value}}",
                                  {
                                    value: formatMoney(
                                      item.discountAmountExact
                                        ? decimalToString(absDecimal(item.discountAmountExact))
                                        : Math.abs(discount.amount),
                                      item.currencyCode ??
                                        currencyCode ??
                                        undefined,
                                      locale,
                                    ),
                                  },
                                )}
                              </span>
                            ) : null}
                            {discount.percent !== null ? (
                              <span
                                className={
                                  discount.amount !== null
                                    ? "font-mono text-xs text-muted-foreground"
                                    : "font-mono text-sm"
                                }
                              >
                                {t(
                                  "sales.documents.items.table.discountPercent",
                                  "{{value}}%",
                                  { value: discount.percent },
                                )}
                              </span>
                            ) : null}
                          </div>
                        ) : null}
                      </td>
                    ) : null}
                    <td className="px-3 py-3 font-semibold">
                      <div className="flex flex-col gap-0.5">
                        <span>
                          {formatMoney(
                            item.totalGrossExact ?? item.totalGross,
                            item.currencyCode ?? currencyCode ?? undefined,
                            locale,
                          )}{" "}
                          <span className="text-xs font-normal text-muted-foreground">
                            {t("sales.documents.items.table.gross", "gross")}
                          </span>
                        </span>
                        <span className="text-xs font-medium text-muted-foreground">
                          {formatMoney(
                            item.totalNetExact ?? item.totalNet,
                            item.currencyCode ?? currencyCode ?? undefined,
                            locale,
                          )}{" "}
                          {t("sales.documents.items.table.net", "net")}
                        </span>
                      </div>
                    </td>
                    {injectedColumns.map((col) => {
                      const colValue = resolveInjectedColumnValue(
                        item as unknown as Record<string, unknown>,
                        col.accessorKey,
                      );
                      const Cell = col.cell;
                      return (
                        <td
                          key={col.id}
                          className="px-3 py-3"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {Cell ? <Cell getValue={() => colValue} /> : null}
                        </td>
                      );
                    })}
                    <td className="px-3 py-3">
                      <div className="flex items-center gap-2 justify-end">
                        <DisabledActionHint
                          label={t('ui.actions.edit', 'Edit')}
                          reason={amountsReadOnly
                            ? t('sales.documents.amountsExternalHint', 'Totals on this document come from an external system and are stored as supplied.')
                            : undefined}
                        >
                          <IconButton
                            type="button"
                            size="default"
                            variant="ghost"
                            aria-label={t('ui.actions.edit', 'Edit')}
                            disabled={amountsReadOnly}
                            onClick={(event) => {
                              event.stopPropagation();
                              handleEdit(item);
                            }}
                          >
                            <Pencil className="h-4 w-4" />
                          </IconButton>
                        </DisabledActionHint>
                        <DisabledActionHint
                          label={t('ui.actions.delete', 'Delete')}
                          reason={amountsReadOnly
                            ? t('sales.documents.amountsExternalHint', 'Totals on this document come from an external system and are stored as supplied.')
                            : kind === 'order' && items.length === 1
                              ? t('sales.documents.items.errorDeleteLast', 'An order must contain at least one line item.')
                              : undefined}
                        >
                          <IconButton
                            type="button"
                            size="default"
                            variant="ghost"
                            className="text-destructive"
                            aria-label={t('ui.actions.delete', 'Delete')}
                            disabled={amountsReadOnly || (kind === 'order' && items.length === 1)}
                            onClick={(event) => {
                              event.stopPropagation();
                              void handleDelete(item);
                            }}
                          >
                            <Trash2 className="h-4 w-4" />
                          </IconButton>
                        </DisabledActionHint>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <LineItemDialog
        open={dialogOpen}
        onOpenChange={(next) => {
          setDialogOpen(next);
          if (!next) setLineForEdit(null);
        }}
        kind={kind}
        documentId={documentId}
        currencyCode={currencyCode}
        documentUpdatedAt={documentUpdatedAt}
        customerId={customerId}
        channelId={channelId}
        organizationId={resolvedOrganizationId}
        tenantId={resolvedTenantId}
        initialLine={lineForEdit}
        shippedQuantity={
          lineForEdit
            ? Math.max(0, shippedTotals.get(lineForEdit.id) ?? 0)
            : 0
        }
        shippedQuantityResolved={shippedTotalsResolved}
        onSaved={async () => {
          await loadItems();
          if (onDocumentChanged) await onDocumentChanged();
          emitSalesDocumentTotalsRefresh({ documentId, kind });
        }}
      />
      {ConfirmDialogElement}
    </div>
    </OrderItemsInjectionContext.Provider>
  );
}
