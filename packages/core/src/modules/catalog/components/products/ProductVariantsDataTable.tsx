"use client";

import * as React from "react";
import Link from "next/link";
import type { LegacyColumnDef as ColumnDef } from "@tanstack/react-table/legacy";
import { extensionPoints } from "@open-mercato/core/modules/catalog/extension-points";
import { DataTable } from "@open-mercato/ui/backend/DataTable";
import { RowActions, type RowActionItem } from "@open-mercato/ui/backend/RowActions";
import { useT } from "@open-mercato/shared/lib/i18n/context";

export type ProductVariantPriceSummary = {
  id: string;
  variantId: string;
  priceKindId: string | null;
  currencyCode: string | null;
  amount: string | null;
  displayMode: "including-tax" | "excluding-tax";
};

export type ProductVariantTableRow = {
  id: string;
  name: string;
  sku: string;
  isDefault: boolean;
  defaultMediaId: string | null;
  prices: ProductVariantPriceSummary[];
  optionValues: Record<string, string> | null;
  updatedAt: string | null;
};

export type ProductVariantsDataTableProps = {
  productId: string;
  variants: ProductVariantTableRow[];
  allowVariantActions: boolean;
  showPricesColumn?: boolean;
  deletingId: string | null;
  formatPriceLabel: (price: ProductVariantPriceSummary) => string;
  formatPriceAmount: (price: ProductVariantPriceSummary) => string;
  onDeleteVariant: (variant: ProductVariantTableRow) => void | Promise<void>;
};

export function ProductVariantsDataTable({
  productId,
  variants,
  allowVariantActions,
  showPricesColumn = true,
  deletingId,
  formatPriceLabel,
  formatPriceAmount,
  onDeleteVariant,
}: ProductVariantsDataTableProps) {
  const t = useT();

  const columns = React.useMemo<ColumnDef<ProductVariantTableRow>[]>(() => {
    const base: ColumnDef<ProductVariantTableRow>[] = [
      {
        id: "variant",
        accessorKey: "name",
        header: t("catalog.products.form.variants", "Variant"),
        cell: ({ row }) => {
          const variant = row.original;
          return (
            <Link
              href={`/backend/catalog/products/${productId}/variants/${variant.id}`}
              className="block truncate text-sm font-medium hover:underline"
              title={variant.name || variant.id}
            >
              {variant.name || variant.id}
            </Link>
          );
        },
      },
      {
        id: "sku",
        accessorKey: "sku",
        header: t("catalog.products.table.sku", "SKU"),
        cell: ({ row }) => {
          const sku = row.original.sku || "—";
          return (
            <span className="block truncate text-muted-foreground" title={sku}>
              {sku}
            </span>
          );
        },
      },
    ];
    if (showPricesColumn) {
      base.push({
        id: "prices",
        header: t("catalog.products.edit.variantList.pricesHeading", "Prices"),
        enableSorting: false,
        cell: ({ row }) => {
          const variant = row.original;
          if (!variant.prices.length) {
            return (
              <span className="text-xs text-muted-foreground">
                {t("catalog.products.edit.variantList.pricesEmpty", "No prices yet.")}
              </span>
            );
          }
          return (
            <ul className="space-y-1">
              {variant.prices.map((price) => (
                <li key={price.id} className="text-xs text-muted-foreground">
                  <span className="font-medium text-foreground">
                    {formatPriceLabel(price)}
                  </span>{" "}
                  <span>{formatPriceAmount(price)}</span>
                </li>
              ))}
            </ul>
          );
        },
      });
    }
    base.push({
      id: "isDefault",
      accessorKey: "isDefault",
      header: t("catalog.products.edit.variants.default", "Default"),
      cell: ({ row }) => (
        <span className="text-muted-foreground">
          {row.original.isDefault ? t("common.yes", "Yes") : "—"}
        </span>
      ),
    });
    return base;
  }, [formatPriceAmount, formatPriceLabel, productId, showPricesColumn, t]);

  const injectionContext = React.useMemo(
    () => ({
      productId,
      allowVariantActions,
      canViewPrices: showPricesColumn,
    }),
    [allowVariantActions, productId, showPricesColumn],
  );

  const renderRowActions = React.useCallback(
    (variant: ProductVariantTableRow) => {
      const items: RowActionItem[] = [
        {
          id: "edit",
          label: t("catalog.products.list.actions.edit", "Edit"),
          href: `/backend/catalog/products/${productId}/variants/${variant.id}`,
        },
      ];
      if (allowVariantActions) {
        items.push({
          id: "delete",
          label:
            deletingId === variant.id
              ? t("catalog.products.edit.variantList.deleting", "Deleting…")
              : t("catalog.products.list.actions.delete", "Delete"),
          destructive: true,
          disabled: deletingId === variant.id,
          onSelect: () => {
            void onDeleteVariant(variant);
          },
        });
      }
      return <RowActions items={items} />;
    },
    [allowVariantActions, deletingId, onDeleteVariant, productId, t],
  );

  return (
    <DataTable
      embedded
      columns={columns}
      data={variants}
      sortable={false}
      extensionTableId={extensionPoints.hosts.variantsTable.tableId}
      injectionContext={injectionContext}
      rowActions={renderRowActions}
      emptyState={t("catalog.products.edit.variants.empty", "No variants defined yet.")}
    />
  );
}

export default ProductVariantsDataTable;
