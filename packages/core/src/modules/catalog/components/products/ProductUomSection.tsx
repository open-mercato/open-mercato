"use client";

import * as React from "react";
import { useT, useLocale } from "@open-mercato/shared/lib/i18n/context";
import { parseLocaleNumber } from "@open-mercato/shared/lib/number";
import { apiCall } from "@open-mercato/ui/backend/utils/apiCall";
import { Button } from "@open-mercato/ui/primitives/button";
import { Checkbox } from "@open-mercato/ui/primitives/checkbox";
import { Input } from "@open-mercato/ui/primitives/input";
import { Label } from "@open-mercato/ui/primitives/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@open-mercato/ui/primitives/select";
import { Spinner } from "@open-mercato/ui/primitives/spinner";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import type {
  ProductFormValues,
  ProductUnitConversionDraft,
} from "./productForm";
import { createProductUnitConversionDraft } from "./productForm";
import { translateCatalogUnitLabel } from "../../lib/unitLabels";
import {
  canonicalizeUnitCode,
  REFERENCE_UNIT_CODES,
} from "@open-mercato/shared/lib/units/unitCodes";
import { toTrimmedOrNull } from "./productFormUtils";
import { useUnitPriceDisplayEnabled } from "./hooks/useUnitPriceDisplayEnabled";

type UnitDictionaryEntry = {
  id?: string;
  value?: string;
  label?: string;
};

type UnitDictionaryResponse = {
  entries?: UnitDictionaryEntry[];
};

type UnitOption = {
  value: string;
  label: string;
};

type ProductUomSectionProps = {
  values: ProductFormValues;
  errors: Record<string, string>;
  setValue: (id: string, value: unknown) => void;
  embedded?: boolean;
};

const REFERENCE_UNIT_DISPLAY: Record<string, string> = {
  kg: "1 kg", l: "1 l", m: "1 m", m2: "1 m\u00B2", m3: "1 m\u00B3", pc: "1 pc",
};
const BUILTIN_REFERENCE_UNIT_SET = new Set<string>(REFERENCE_UNIT_CODES);
const REFERENCE_UNIT_OPTIONS = REFERENCE_UNIT_CODES.map((code) => ({
  value: code,
  i18nKey: `catalog.products.unitPrice.options.${code}` as const,
  fallback: REFERENCE_UNIT_DISPLAY[code] ?? code,
}));

export function toPositiveNumber(value: unknown, locale?: string): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  if (typeof value !== "string") return null;
  const normalized = toTrimmedOrNull(value);
  if (!normalized) return null;
  const numeric = parseLocaleNumber(normalized, locale);
  return numeric !== null && numeric > 0 ? numeric : null;
}

function toSortValue(value: string): number {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : Number.MAX_SAFE_INTEGER;
}

function formatPreviewNumber(value: number, locale?: string): string {
  if (!Number.isFinite(value)) return "0";
  return new Intl.NumberFormat(locale, {
    maximumFractionDigits: 6,
    useGrouping: false,
  }).format(value);
}

function normalizeConversions(value: unknown): ProductUnitConversionDraft[] {
  if (!Array.isArray(value)) return [];
  const normalized = value
    .map((entry) => {
      if (!entry || typeof entry !== "object") return null;
      const row = entry as ProductUnitConversionDraft;
      return {
        id: toTrimmedOrNull(row.id) ?? null,
        unitCode: toTrimmedOrNull(row.unitCode) ?? "",
        // Stays raw while editing (issue #5828) — re-serializing on every render would drop
        // an in-progress decimal separator the instant it's typed.
        toBaseFactor: row.toBaseFactor ?? "",
        sortOrder: toTrimmedOrNull(row.sortOrder) ?? "",
        isActive: row.isActive !== false,
      } satisfies ProductUnitConversionDraft;
    })
    .filter((entry): entry is ProductUnitConversionDraft => Boolean(entry));
  normalized.sort((left, right) => {
    const leftOrder = toSortValue(left.sortOrder);
    const rightOrder = toSortValue(right.sortOrder);
    if (leftOrder === rightOrder) return left.unitCode.localeCompare(right.unitCode);
    return leftOrder - rightOrder;
  });
  return normalized.map((entry, index) => ({
    ...entry,
    sortOrder: String((index + 1) * 10),
  }));
}

function buildUnitOptions(
  entries: UnitDictionaryEntry[],
  t: ReturnType<typeof useT>,
  locale: string,
): UnitOption[] {
  const list = Array.isArray(entries) ? entries : [];
  const options = list
    .map((entry) => {
      const value = toTrimmedOrNull(entry.value);
      if (!value) return null;
      return {
        value,
        label: translateCatalogUnitLabel(value, toTrimmedOrNull(entry.label) ?? value, t),
      } satisfies UnitOption;
    })
    .filter((entry): entry is UnitOption => Boolean(entry));
  return options.sort((left, right) => left.label.localeCompare(right.label, locale));
}

export function ProductUomSection({
  values,
  errors,
  setValue,
  embedded = false,
}: ProductUomSectionProps) {
  const t = useT();
  const locale = useLocale();
  const { enabled: unitPriceDisplayEnabled } = useUnitPriceDisplayEnabled();
  const [unitEntries, setUnitEntries] = React.useState<UnitDictionaryEntry[]>([]);
  const unitOptions = React.useMemo(
    () => buildUnitOptions(unitEntries, t, locale),
    [unitEntries, t, locale],
  );
  const [loadingUnits, setLoadingUnits] = React.useState(false);
  const [errorLoadingUnits, setErrorLoadingUnits] = React.useState(false);
  const conversions = React.useMemo(
    () => normalizeConversions(values.unitConversions),
    [values.unitConversions],
  );

  React.useEffect(() => {
    let cancelled = false;
    async function loadUnits() {
      setLoadingUnits(true);
      setErrorLoadingUnits(false);
      try {
        const response = await apiCall<UnitDictionaryResponse>(
          "/api/catalog/dictionaries/unit",
          undefined,
          { fallback: { entries: [] } },
        );
        if (cancelled) return;
        setUnitEntries(response.result?.entries ?? []);
      } catch {
        if (!cancelled) {
          setUnitEntries([]);
          setErrorLoadingUnits(true);
        }
      } finally {
        if (!cancelled) setLoadingUnits(false);
      }
    }
    void loadUnits();
    return () => {
      cancelled = true;
    };
  }, []);

  const findUnitLabel = React.useCallback(
    (value: string | null | undefined) => {
      const code = toTrimmedOrNull(value);
      if (!code) return null;
      const option = unitOptions.find((entry) => entry.value === code);
      return option?.label ?? code;
    },
    [unitOptions],
  );

  const setConversions = React.useCallback(
    (next: ProductUnitConversionDraft[]) => {
      const normalized = next.map((entry, index) => ({
        ...entry,
        sortOrder: String((index + 1) * 10),
      }));
      setValue("unitConversions", normalized);
    },
    [setValue],
  );

  const addConversion = React.useCallback(() => {
    const next = [
      ...conversions,
      createProductUnitConversionDraft({
        sortOrder: String((conversions.length + 1) * 10),
      }),
    ];
    setConversions(next);
  }, [conversions, setConversions]);

  const updateConversion = React.useCallback(
    (index: number, patch: Partial<ProductUnitConversionDraft>) => {
      const next = conversions.map((entry, rowIndex) =>
        rowIndex === index ? { ...entry, ...patch } : entry,
      );
      setConversions(next);
    },
    [conversions, setConversions],
  );

  const removeConversion = React.useCallback(
    (index: number) => {
      const next = conversions.filter((_entry, rowIndex) => rowIndex !== index);
      setConversions(next);
    },
    [conversions, setConversions],
  );

  const moveConversion = React.useCallback(
    (index: number, direction: "up" | "down") => {
      const targetIndex = direction === "up" ? index - 1 : index + 1;
      if (targetIndex < 0 || targetIndex >= conversions.length) return;
      const next = [...conversions];
      const source = next[index];
      next[index] = next[targetIndex];
      next[targetIndex] = source;
      setConversions(next);
    },
    [conversions, setConversions],
  );

  const defaultUnit = toTrimmedOrNull(values.defaultUnit) ?? "";
  const defaultSalesUnit = toTrimmedOrNull(values.defaultSalesUnit) ?? "";
  const defaultSalesQuantity =
    values.defaultSalesUnitQuantity ?? "1";
  const unitPriceEnabled = Boolean(values.unitPriceEnabled);
  const unitPriceReferenceUnit =
    toTrimmedOrNull(values.unitPriceReferenceUnit) ?? "";
  const unitPriceBaseQuantity =
    values.unitPriceBaseQuantity ?? "";

  const referenceUnitOptions = React.useMemo(() => {
    const builtIns: UnitOption[] = REFERENCE_UNIT_OPTIONS.map((option) => ({
      value: option.value,
      label: t(option.i18nKey, option.fallback),
    }));
    const seen = new Set<string>(BUILTIN_REFERENCE_UNIT_SET);
    const extras: UnitOption[] = [];
    for (const option of unitOptions) {
      const canonical = canonicalizeUnitCode(option.value);
      if (!canonical || seen.has(canonical)) continue;
      seen.add(canonical);
      extras.push({
        value: canonical,
        label: t("catalog.products.unitPrice.options.custom", "1 {{unit}}", {
          unit: option.label,
        }),
      });
    }
    const currentCanonical = canonicalizeUnitCode(unitPriceReferenceUnit);
    if (currentCanonical && !seen.has(currentCanonical)) {
      seen.add(currentCanonical);
      extras.push({
        value: currentCanonical,
        label: t("catalog.products.unitPrice.options.custom", "1 {{unit}}", {
          unit: currentCanonical,
        }),
      });
    }
    return [...builtIns, ...extras];
  }, [t, unitOptions, unitPriceReferenceUnit]);

  const baseUnitLabel = findUnitLabel(defaultUnit) ?? defaultUnit;
  const salesUnitLabel =
    findUnitLabel(defaultSalesUnit || defaultUnit) ??
    defaultSalesUnit ??
    defaultUnit;

  const defaultSalesFactor = React.useMemo(() => {
    const defaultUnitKey = defaultUnit.toLowerCase();
    const defaultSalesKey = (defaultSalesUnit || defaultUnit).toLowerCase();
    if (!defaultUnitKey || !defaultSalesKey) return null;
    if (defaultSalesKey === defaultUnitKey) return 1;
    const row = conversions.find(
      (entry) =>
        entry.isActive &&
        entry.unitCode.toLowerCase() === defaultSalesKey &&
        toPositiveNumber(entry.toBaseFactor, locale) !== null,
    );
    return row ? toPositiveNumber(row.toBaseFactor, locale) : null;
  }, [conversions, defaultSalesUnit, defaultUnit, locale]);

  const defaultSalesQuantityNumber = toPositiveNumber(defaultSalesQuantity, locale);
  const defaultSalesQuantityNormalized =
    defaultSalesQuantityNumber && defaultSalesFactor
      ? defaultSalesQuantityNumber * defaultSalesFactor
      : null;
  const unitPriceBaseQuantityNumber = toPositiveNumber(unitPriceBaseQuantity, locale);

  return (
    <div
      className={
        embedded ? "space-y-5" : "space-y-5 rounded-lg border bg-card p-4"
      }
    >
      <div className="space-y-1">
        <h3 className="text-sm font-semibold">
          {t("catalog.products.uom.title", "Units of measure")}
        </h3>
        <p className="text-xs text-muted-foreground">
          {t(
            "catalog.products.uom.description",
            "Set base unit, sales unit, and packaging conversions.",
          )}
        </p>
      </div>

      {loadingUnits ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Spinner className="h-3 w-3" />
          {t("catalog.products.uom.loadingUnits", "Loading units...")}
        </div>
      ) : null}

      {errorLoadingUnits ? (
        <p className="text-xs text-destructive">
          {t(
            "catalog.products.uom.errors.loadUnits",
            "Failed to load units. Please try refreshing the page.",
          )}
        </p>
      ) : null}

      <div className="grid gap-4 md:grid-cols-2">
        <div className="space-y-2">
          <Label htmlFor="catalog-product-uom-base-unit">{t("catalog.products.uom.baseUnit", "Base unit")}</Label>
          <Select
            value={defaultUnit || undefined}
            onValueChange={(value) => setValue("defaultUnit", value || null)}
            disabled={loadingUnits}
          >
            <SelectTrigger id="catalog-product-uom-base-unit">
              <SelectValue placeholder={t("catalog.products.uom.selectUnit", "Select unit")} />
            </SelectTrigger>
            <SelectContent>
              {unitOptions.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {errors.defaultUnit ? (
            <p className="text-xs text-destructive">{errors.defaultUnit}</p>
          ) : null}
        </div>

        <div className="space-y-2">
          <Label htmlFor="catalog-product-uom-sales-unit">
            {t("catalog.products.uom.defaultSalesUnit", "Default sales unit")}
          </Label>
          <Select
            value={defaultSalesUnit || undefined}
            onValueChange={(value) => setValue("defaultSalesUnit", value || null)}
            disabled={loadingUnits}
          >
            <SelectTrigger id="catalog-product-uom-sales-unit">
              <SelectValue placeholder={t("catalog.products.uom.selectUnit", "Select unit")} />
            </SelectTrigger>
            <SelectContent>
              {unitOptions.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {errors.defaultSalesUnit ? (
            <p className="text-xs text-destructive">{errors.defaultSalesUnit}</p>
          ) : null}
        </div>

        <div className="space-y-2 md:col-span-2">
          <Label htmlFor="catalog-product-uom-default-sales-quantity">
            {t(
              "catalog.products.uom.defaultSalesQuantityLabel",
              "Default line quantity (in sales unit)",
            )}
          </Label>
          <Input
            id="catalog-product-uom-default-sales-quantity"
            type="text"
            inputMode="decimal"
            value={defaultSalesQuantity}
            onChange={(event) =>
              setValue("defaultSalesUnitQuantity", event.target.value)
            }
            placeholder="1"
          />
          <p className="text-xs text-muted-foreground">
            {t(
              "catalog.products.uom.defaultSalesQuantityHint",
              "Used to prefill quantity in quote/order lines. Value is interpreted in Default sales unit.",
            )}
          </p>
          {defaultSalesQuantityNumber && salesUnitLabel ? (
            <p className="text-xs text-muted-foreground">
              {defaultSalesQuantityNormalized && baseUnitLabel
                ? t(
                    "catalog.products.uom.defaultSalesQuantityPreviewWithNormalization",
                    "Default line: {{quantity}} {{salesUnit}} (= {{normalized}} {{baseUnit}}).",
                    {
                      quantity: formatPreviewNumber(defaultSalesQuantityNumber, locale),
                      salesUnit: salesUnitLabel,
                      normalized: formatPreviewNumber(
                        defaultSalesQuantityNormalized,
                        locale,
                      ),
                      baseUnit: baseUnitLabel,
                    },
                  )
                : t(
                    "catalog.products.uom.defaultSalesQuantityPreview",
                    "Default line: {{quantity}} {{salesUnit}}.",
                    {
                      quantity: formatPreviewNumber(defaultSalesQuantityNumber, locale),
                      salesUnit: salesUnitLabel,
                    },
                  )}
            </p>
          ) : null}
          {errors.defaultSalesUnitQuantity ? (
            <p className="text-xs text-destructive">
              {errors.defaultSalesUnitQuantity}
            </p>
          ) : null}
        </div>
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <div className="space-y-2">
          <Label htmlFor="catalog-product-uom-rounding-mode">
            {t("catalog.products.uom.roundingMode", "Rounding mode")}
          </Label>
          <Select
            value={values.uomRoundingMode ?? "half_up"}
            onValueChange={(value) => setValue("uomRoundingMode", value)}
          >
            <SelectTrigger id="catalog-product-uom-rounding-mode">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="half_up">
                {t("catalog.products.uom.roundingModeHalfUp", "Half up (default)")}
              </SelectItem>
              <SelectItem value="down">
                {t("catalog.products.uom.roundingModeDown", "Round down")}
              </SelectItem>
              <SelectItem value="up">
                {t("catalog.products.uom.roundingModeUp", "Round up")}
              </SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-2">
          <Label htmlFor="catalog-product-uom-rounding-scale">
            {t("catalog.products.uom.roundingScale", "Rounding scale (decimal places)")}
          </Label>
          <Input
            id="catalog-product-uom-rounding-scale"
            type="number"
            min={0}
            max={6}
            value={values.uomRoundingScale ?? 4}
            onChange={(event) => {
              const parsed = Number.parseInt(event.target.value, 10);
              setValue("uomRoundingScale", Number.isFinite(parsed) ? Math.max(0, Math.min(6, parsed)) : 4);
            }}
          />
        </div>
      </div>

      {unitPriceDisplayEnabled ? (
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <Checkbox
            id="catalog-product-unit-price-enabled"
            checked={unitPriceEnabled}
            onCheckedChange={(checked) =>
              setValue("unitPriceEnabled", checked === true)
            }
          />
          <Label
            htmlFor="catalog-product-unit-price-enabled"
            className="text-sm"
          >
            {t(
              "catalog.products.unitPrice.enable",
              "Enable EU unit price display",
            )}
          </Label>
        </div>

        {unitPriceEnabled ? (
          <div className="grid gap-3 md:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="catalog-product-uom-reference-unit">
                {t(
                  "catalog.products.unitPrice.referenceUnit",
                  "Reference unit",
                )}
              </Label>
              <Select
                value={unitPriceReferenceUnit || undefined}
                onValueChange={(value) => setValue("unitPriceReferenceUnit", value || null)}
              >
                <SelectTrigger id="catalog-product-uom-reference-unit">
                  <SelectValue
                    placeholder={t(
                      "catalog.products.unitPrice.selectReferenceUnit",
                      "Select reference unit",
                    )}
                  />
                </SelectTrigger>
                <SelectContent>
                  {referenceUnitOptions.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="catalog-product-uom-unit-price-base-quantity">
                {t(
                  "catalog.products.unitPrice.baseQuantity",
                  "Reference quantity (in base unit)",
                )}
              </Label>
              <Input
                id="catalog-product-uom-unit-price-base-quantity"
                type="text"
                inputMode="decimal"
                value={unitPriceBaseQuantity}
                onChange={(event) =>
                  setValue("unitPriceBaseQuantity", event.target.value)
                }
                placeholder="1"
              />
            </div>
          </div>
        ) : null}
        {unitPriceEnabled ? (
          <p className="text-xs text-muted-foreground">
            {unitPriceReferenceUnit && unitPriceBaseQuantityNumber
              ? t(
                  "catalog.products.unitPrice.hintWithPreview",
                  "Show calculated price per {{quantity}} {{unit}}. For most products use 1 (for example: 1 kg, 1 l, 1 m²).",
                  {
                    quantity: formatPreviewNumber(unitPriceBaseQuantityNumber, locale),
                    unit: unitPriceReferenceUnit,
                  },
                )
              : t(
                  "catalog.products.unitPrice.hint",
                  "Show calculated price per selected reference unit. In most cases set quantity to 1.",
                )}
          </p>
        ) : null}
      </div>
      ) : null}

      <div className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <Label className="text-sm">
            {t("catalog.products.uom.conversions", "Product conversions")}
          </Label>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={addConversion}
          >
            <Plus className="mr-1.5 h-4 w-4" />
            {t("catalog.products.uom.addConversion", "Add conversion")}
          </Button>
        </div>

        {conversions.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {t(
              "catalog.products.uom.emptyConversions",
              "No conversions configured yet.",
            )}
          </p>
        ) : (
          <div className="space-y-2">
            {conversions.map((entry, index) => {
              const conversionFactor = toPositiveNumber(entry.toBaseFactor, locale);
              const conversionPreviewText =
                entry.unitCode && conversionFactor !== null
                  ? t(
                      "catalog.products.uom.conversionPreview",
                      "1 {{fromUnit}} = {{factor}} {{baseUnit}}",
                      {
                        fromUnit: findUnitLabel(entry.unitCode) ?? entry.unitCode,
                        factor: formatPreviewNumber(conversionFactor, locale),
                        baseUnit:
                          findUnitLabel(defaultUnit) ??
                          defaultUnit ??
                          t("catalog.products.uom.baseUnit", "base unit"),
                      },
                    )
                  : null;

              return (
              <div
                key={entry.id ?? `uom-conversion-${index}`}
                className="grid gap-3 rounded-md border p-3 md:grid-cols-12"
              >
                <div className="space-y-1 md:col-span-4">
                  <Label htmlFor={`catalog-product-uom-conversion-unit-${index}`} className="text-xs text-muted-foreground">
                    {t("catalog.products.uom.conversionUnit", "Sales unit")}
                  </Label>
                  <Select
                    value={entry.unitCode || undefined}
                    onValueChange={(value) => updateConversion(index, { unitCode: value ?? '' })}
                    disabled={loadingUnits}
                  >
                    <SelectTrigger id={`catalog-product-uom-conversion-unit-${index}`}>
                      <SelectValue placeholder={t("catalog.products.uom.selectUnit", "Select unit")} />
                    </SelectTrigger>
                    <SelectContent>
                      {unitOptions.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-1 md:col-span-3">
                  <Label htmlFor={`catalog-product-uom-conversion-factor-${index}`} className="text-xs text-muted-foreground">
                    {t(
                      "catalog.products.uom.toBaseFactor",
                      "Base units per 1 sales unit",
                    )}
                  </Label>
                  <Input
                    id={`catalog-product-uom-conversion-factor-${index}`}
                    type="text"
                    inputMode="decimal"
                    value={entry.toBaseFactor}
                    onChange={(event) =>
                      updateConversion(index, {
                        toBaseFactor: event.target.value,
                      })
                    }
                    placeholder="1"
                  />
                </div>

                <div className="flex items-end gap-2 md:col-span-3">
                  <div className="inline-flex h-9 rounded-md border">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-9 w-9 rounded-none border-r"
                      onClick={() => moveConversion(index, "up")}
                      disabled={index === 0}
                      aria-label={t(
                        "catalog.products.uom.moveUp",
                        "Move conversion up",
                      )}
                    >
                      <ArrowUp className="h-4 w-4" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-9 w-9 rounded-none"
                      onClick={() => moveConversion(index, "down")}
                      disabled={index === conversions.length - 1}
                      aria-label={t(
                        "catalog.products.uom.moveDown",
                        "Move conversion down",
                      )}
                    >
                      <ArrowDown className="h-4 w-4" />
                    </Button>
                  </div>
                  <label
                    htmlFor={`catalog-product-uom-conversion-active-${index}`}
                    className="flex items-center gap-2 px-1 text-xs text-muted-foreground"
                  >
                    <Checkbox
                      id={`catalog-product-uom-conversion-active-${index}`}
                      checked={entry.isActive}
                      onCheckedChange={(checked) =>
                        updateConversion(index, { isActive: checked === true })
                      }
                    />
                    {t("catalog.products.uom.active", "Active")}
                  </label>
                </div>

                <div className="flex items-end justify-end md:col-span-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="text-destructive"
                    onClick={() => removeConversion(index)}
                    aria-label={t(
                      "catalog.products.uom.removeConversion",
                      "Remove conversion",
                    )}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>

                {conversionPreviewText && (
                  <p className="text-xs text-muted-foreground md:col-span-12">
                    {conversionPreviewText}
                  </p>
                )}
              </div>
              );
            })}
          </div>
        )}

        {conversions.length > 1 ? (
          <p className="text-xs text-muted-foreground">
            {t(
              "catalog.products.uom.conversionOrderHint",
              "Use arrows to reorder conversion priority.",
            )}
          </p>
        ) : null}
      </div>
    </div>
  );
}
