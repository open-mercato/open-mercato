import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { createLogger } from "@open-mercato/shared/lib/logger";
import { getTelemetryRuntime } from "@open-mercato/shared/lib/telemetry/runtime";
import { registerCommand } from "@open-mercato/shared/lib/commands";
import type {
  CommandHandler,
  CommandRuntimeContext,
  CommandUndoLogEntry,
} from "@open-mercato/shared/lib/commands";
import {
  buildChanges,
  requireId,
  parseWithCustomFields,
  setCustomFieldsIfAny,
  emitCrudSideEffects,
  emitCrudUndoSideEffects,
} from "@open-mercato/shared/lib/commands/helpers";
import type { EntityManager, FilterQuery } from "@mikro-orm/postgresql";
import { LockMode, UniqueConstraintViolationException } from "@mikro-orm/core";
import { resolveTranslations } from "@open-mercato/shared/lib/i18n/server";
import { CrudHttpError } from "@open-mercato/shared/lib/crud/errors";
import {
  enforceCommandOptimisticLockWithGuards,
  enforceRecordGoneIsConflict,
} from "@open-mercato/shared/lib/crud/optimistic-lock-command";
import type {
  CrudEventAction,
  CrudEventsConfig,
  CrudIndexerConfig,
} from "@open-mercato/shared/lib/crud/types";
import type { DataEngine } from "@open-mercato/shared/lib/data/engine";
import {
  loadCustomFieldSnapshot,
  buildCustomFieldResetMap,
} from "@open-mercato/shared/lib/commands/customFieldSnapshots";
import { withAtomicFlush } from "@open-mercato/shared/lib/commands/flush";
import { resolveRedoSnapshot, restoreCreatedRow } from "@open-mercato/shared/lib/commands/redo";
import { E } from "#generated/entities.ids.generated";
import { slugifyTagLabel } from "@open-mercato/shared/lib/utils";
import { parseObjectLike } from "@open-mercato/shared/lib/json/parseObjectLike";
import {
  CatalogOffer,
  CatalogProduct,
  CatalogProductVariant,
  CatalogProductPrice,
  CatalogProductUnitConversion,
  CatalogOptionSchemaTemplate,
  CatalogProductCategory,
  CatalogProductCategoryAssignment,
  CatalogProductTag,
  CatalogProductTagAssignment,
} from "../data/entities";
import { SalesTaxRate } from "@open-mercato/core/modules/sales/data/entities";
import {
  productCreateSchema,
  productUpdateSchema,
  type OfferInput,
  type ProductCreateInput,
  type ProductOfferChanges,
  type ProductUpdateInput,
} from "../data/validators";
import {
  offerChangesHeader,
  offerChangesProtocol,
  offerChangesResultSchema,
  offerProtocolMismatch,
  type OfferChangesSnapshot,
} from "../lib/offerChangesProtocol";
import type {
  CatalogExciseCategory,
  CatalogHazmatPackingGroup,
  CatalogProductOptionSchema,
  CatalogProductType,
} from "../data/types";
import {
  cloneJson,
  commandScopeWhere,
  ensureOrganizationScope,
  ensureSameScope,
  ensureTenantScope,
  extractUndoPayload,
  requireOptionSchemaTemplate,
  resolveOptionSchemaCode,
  emitCatalogQueryIndexEvent,
  randomSuffix,
  toNumericString,
  getErrorConstraint,
  getErrorMessage,
} from "./shared";
import {
  findWithDecryption,
  findOneWithDecryption,
} from "@open-mercato/shared/lib/encryption/find";
import {
  buildProductDeleteChildrenRestorePhases,
  captureProductDeleteChildren,
  emitProductDeleteChildrenRestoreSideEffects,
  isProductOwnedOptionSchemaTemplate,
  planProductDeleteChildrenRestore,
  restoreProductOptionSchemaTemplate,
  type ProductDeleteChildrenSnapshot,
  type ProductDeleteOwner,
} from "./productDeleteChildren";
import { canonicalizeUnitCode } from "../lib/unitCodes";
import {
  capturePriceHistoryEntries,
  priceHistoryInputFromRecord,
  type PriceHistoryPriceInput,
} from "../lib/omnibus";
import { resolveOmnibusCache } from "../lib/omnibusCache";
import {
  applyOfferChanges,
  commitOfferEffects,
  duplicateOfferChannel,
  isDuplicateOfferChannel,
  offerProductScope,
  planOfferChanges,
  snapshotOfferCustomFields,
  snapshotVersionedOffer,
  type OfferChangeEffect,
  type OfferChangePlan,
} from "./offerChanges";
import { nextCatalogVersion } from "../lib/recordVersion";
import {
  resolveCanonicalUnitCode,
} from "../lib/unitResolution";

const logger = createLogger("catalog");

type ProductSnapshot = {
  id: string;
  organizationId: string;
  tenantId: string;
  title: string;
  subtitle: string | null;
  description: string | null;
  sku: string | null;
  handle: string | null;
  taxRateId: string | null;
  taxRate: string | null;
  productType: CatalogProductType;
  statusEntryId: string | null;
  primaryCurrencyCode: string | null;
  defaultUnit: string | null;
  defaultSalesUnit: string | null;
  defaultSalesUnitQuantity: string;
  uomRoundingScale: number;
  uomRoundingMode: "half_up" | "down" | "up";
  unitPriceEnabled: boolean;
  unitPriceReferenceUnit: "kg" | "l" | "m2" | "m3" | "pc" | null;
  unitPriceBaseQuantity: string | null;
  defaultMediaId: string | null;
  defaultMediaUrl: string | null;
  weightValue: string | null;
  weightUnit: string | null;
  dimensions: Record<string, unknown> | null;
  countryOfOriginCode: string | null;
  pkwiuCode: string | null;
  cnCode: string | null;
  hsCode: string | null;
  taxClassificationCode: string | null;
  gtuCodes: string[] | null;
  ageMin: number | null;
  isExciseGood: boolean;
  exciseCategory: CatalogExciseCategory | null;
  requiresPrescription: boolean;
  hazmatClass: string | null;
  unNumber: string | null;
  hazmatPackingGroup: CatalogHazmatPackingGroup | null;
  containsLithiumBattery: boolean;
  launchAt: string | null;
  endOfLifeAt: string | null;
  availableFrom: string | null;
  availableUntil: string | null;
  minOrderQty: number | null;
  maxOrderQty: number | null;
  orderQtyIncrement: number | null;
  requiresShipping: boolean;
  isQuoteOnly: boolean;
  seoTitle: string | null;
  seoDescription: string | null;
  canonicalUrl: string | null;
  optionSchemaId: string | null;
  customFieldsetCode: string | null;
  metadata: Record<string, unknown> | null;
  isConfigurable: boolean;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
  offers: OfferSnapshot[];
  tags: string[];
  categoryIds: string[];
  custom: Record<string, unknown> | null;
};

async function resolveProductUnitDefaults(
  em: EntityManager,
  params: {
    organizationId: string;
    tenantId: string;
    defaultUnit: string | null | undefined;
    defaultSalesUnit: string | null | undefined;
  },
): Promise<{ defaultUnit: string | null; defaultSalesUnit: string | null }> {
  const defaultUnitInput = canonicalizeUnitCode(params.defaultUnit);
  const defaultSalesUnitInput = canonicalizeUnitCode(params.defaultSalesUnit);
  if (!defaultUnitInput && defaultSalesUnitInput) {
    throw new CrudHttpError(400, { error: "uom.default_unit_missing" });
  }
  const defaultUnit = defaultUnitInput
    ? await resolveCanonicalUnitCode(em, {
        organizationId: params.organizationId,
        tenantId: params.tenantId,
        unitCode: defaultUnitInput,
      })
    : null;
  const defaultSalesUnit = defaultSalesUnitInput
    ? await resolveCanonicalUnitCode(em, {
        organizationId: params.organizationId,
        tenantId: params.tenantId,
        unitCode: defaultSalesUnitInput,
      })
    : null;
  return { defaultUnit, defaultSalesUnit };
}

async function ensureBaseUnitCanBeRemoved(
  em: EntityManager,
  params: {
    productId: string;
    organizationId: string;
    tenantId: string;
    defaultUnit: string | null;
    defaultSalesUnit: string | null;
  },
): Promise<void> {
  if (params.defaultUnit) return;
  if (params.defaultSalesUnit) {
    throw new CrudHttpError(400, { error: "uom.default_unit_missing" });
  }
  const activeConversionCount = await em.count(CatalogProductUnitConversion, {
    product: params.productId,
    organizationId: params.organizationId,
    tenantId: params.tenantId,
    deletedAt: null,
    isActive: true,
  });
  if (activeConversionCount > 0) {
    throw new CrudHttpError(400, { error: "uom.default_unit_missing" });
  }
}

/**
 * Resolves unit-price configuration from product input.
 * Supports two input paths:
 *   - Nested: `unitPrice.enabled`, `unitPrice.referenceUnit`, `unitPrice.baseQuantity` (preferred)
 *   - Flat: `unitPriceEnabled`, `unitPriceReferenceUnit`, `unitPriceBaseQuantity` (legacy compat)
 * Nested values take precedence when both are provided.
 */
function resolveUnitPriceInput(
  parsed: ProductCreateInput | ProductUpdateInput,
): {
  enabled?: boolean;
  referenceUnit?: "kg" | "l" | "m2" | "m3" | "pc" | null;
  baseQuantity?: string | null;
  enabledProvided: boolean;
  referenceProvided: boolean;
  baseProvided: boolean;
} {
  const enabledFromNested = parsed.unitPrice?.enabled;
  const enabledFromFlat = parsed.unitPriceEnabled;
  const referenceFromNested = parsed.unitPrice?.referenceUnit;
  const referenceFromFlat = parsed.unitPriceReferenceUnit;
  const baseFromNested = parsed.unitPrice?.baseQuantity;
  const baseFromFlat = parsed.unitPriceBaseQuantity;
  const enabledProvided =
    enabledFromNested !== undefined || enabledFromFlat !== undefined;
  const referenceProvided =
    referenceFromNested !== undefined || referenceFromFlat !== undefined;
  const baseProvided =
    baseFromNested !== undefined || baseFromFlat !== undefined;
  const enabled = enabledFromNested ?? enabledFromFlat;
  const referenceUnit = canonicalizeUnitCode(
    referenceFromNested ?? referenceFromFlat ?? null,
  ) as "kg" | "l" | "m2" | "m3" | "pc" | null | undefined;
  const baseQuantitySource = baseFromNested ?? baseFromFlat;
  const baseQuantity =
    baseQuantitySource === undefined
      ? undefined
      : (toNumericString(baseQuantitySource) ?? null);
  return {
    enabled,
    referenceUnit,
    baseQuantity,
    enabledProvided,
    referenceProvided,
    baseProvided,
  };
}

type ProductUndoPayload = {
  before?: ProductSnapshot | null;
  after?: ProductSnapshot | null;
  children?: ProductDeleteChildrenSnapshot | null;
};

type ProductDeleteSnapshots = {
  before?: ProductSnapshot;
  children?: ProductDeleteChildrenSnapshot;
};

const PRODUCT_DELETE_CACHE_ALIASES: readonly string[] = [
  "catalog.product",
  "catalog.offer",
  "catalog.variant",
  "catalog.price",
  "catalog.product.unit.conversion",
  "catalog.optionschema",
];

// Shared by create, update, and delete/undo: all three write catalog_product_offers
// rows (syncOffers / restoreOffersFromSnapshot), so each must also invalidate the
// offers list cache alongside the product cache alias (issue #7721).
const PRODUCT_OFFER_CACHE_ALIASES: readonly string[] = [
  "catalog.product",
  "catalog.offer",
];

const productCrudEvents: CrudEventsConfig<CatalogProduct> = {
  module: "catalog",
  entity: "product",
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    tenantId: ctx.identifiers.tenantId,
    organizationId: ctx.identifiers.organizationId,
    productType: ctx.entity.productType,
    statusEntryId: ctx.entity.statusEntryId ?? null,
    isActive: ctx.entity.isActive,
  }),
};

const productCrudIndexer: CrudIndexerConfig<CatalogProduct> = {
  entityType: E.catalog.catalog_product,
  buildUpsertPayload: (ctx) => ({
    entityType: E.catalog.catalog_product,
    recordId: ctx.identifiers.id,
    tenantId: ctx.identifiers.tenantId,
    organizationId: ctx.identifiers.organizationId,
  }),
  buildDeletePayload: (ctx) => ({
    entityType: E.catalog.catalog_product,
    recordId: ctx.identifiers.id,
    tenantId: ctx.identifiers.tenantId,
    organizationId: ctx.identifiers.organizationId,
  }),
};

function buildProductCrudIdentifiers(product: CatalogProduct) {
  return {
    id: product.id,
    organizationId: product.organizationId,
    tenantId: product.tenantId,
  };
}

async function emitProductCrudChange(opts: {
  dataEngine: DataEngine;
  action: CrudEventAction;
  product: CatalogProduct;
}) {
  const { dataEngine, action, product } = opts;
  await emitCrudSideEffects({
    dataEngine,
    action,
    entity: product,
    identifiers: buildProductCrudIdentifiers(product),
    events: productCrudEvents,
    indexer: productCrudIndexer,
  });
}

async function emitProductCrudUndoChange(opts: {
  dataEngine: DataEngine;
  action: CrudEventAction;
  product: CatalogProduct;
}) {
  const { dataEngine, action, product } = opts;
  await emitCrudUndoSideEffects({
    dataEngine,
    action,
    entity: product,
    identifiers: buildProductCrudIdentifiers(product),
    events: productCrudEvents,
    indexer: productCrudIndexer,
  });
}

type OfferSnapshot = {
  id: string;
  channelId: string;
  title: string;
  description: string | null;
  defaultMediaId: string | null;
  defaultMediaUrl: string | null;
  metadata: Record<string, unknown> | null;
  isActive: boolean;
  updatedAt?: string;
  custom?: Record<string, unknown>;
  translations?: DeletedTranslationSnapshot[];
};

async function resolveScopedTaxRate(
  em: EntityManager,
  taxRateId: string | null | undefined,
  taxRateInput: number | string | null | undefined,
  organizationId: string,
  tenantId: string,
): Promise<{ taxRateId: string | null; taxRate: string | null }> {
  const normalizedRate =
    taxRateInput === null || taxRateInput === undefined
      ? null
      : (() => {
          const numeric =
            typeof taxRateInput === "string"
              ? Number(taxRateInput)
              : taxRateInput;
          return Number.isFinite(numeric) ? toNumericString(numeric) : null;
        })();
  if (!taxRateId) {
    return { taxRateId: null, taxRate: normalizedRate };
  }
  const record = em.getMetadata().has(SalesTaxRate)
    ? await findOneWithDecryption(em, SalesTaxRate, {
        id: taxRateId,
        organizationId,
        tenantId,
        deletedAt: null,
      })
    : null;
  if (!record) {
    const { translate } = await resolveTranslations();
    throw new CrudHttpError(400, {
      error: translate(
        "catalog.products.errors.taxClassNotFound",
        "Tax class not found",
      ),
    });
  }
  return { taxRateId, taxRate: record.rate ?? normalizedRate };
}

function slugifyCode(input: string): string {
  return input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\-]+/g, "-")
    .replace(/(?:^-+|-+$)/g, "");
}

function normalizeCatalogOptionSchema(
  input?: CatalogProductOptionSchema | null,
): CatalogProductOptionSchema | null {
  if (!input || !Array.isArray(input.options) || !input.options.length)
    return null;
  const options = input.options
    .map((option) => {
      if (!option) return null;
      const label =
        typeof option.label === "string" && option.label.trim().length
          ? option.label.trim()
          : null;
      const codeSource =
        typeof option.code === "string" && option.code.trim().length
          ? option.code.trim()
          : label;
      const code = slugifyCode(codeSource ?? "");
      if (!label && !code) return null;
      const choices = Array.isArray(option.choices)
        ? option.choices
            .map((choice) => {
              if (!choice) return null;
              const choiceLabel =
                typeof choice.label === "string" && choice.label.trim().length
                  ? choice.label.trim()
                  : null;
              const choiceCodeSource =
                typeof choice.code === "string" && choice.code.trim().length
                  ? choice.code.trim()
                  : choiceLabel;
              const choiceCode = slugifyCode(choiceCodeSource ?? "");
              if (!choiceLabel && !choiceCode) return null;
              return {
                code: choiceCode || `choice-${randomSuffix()}`,
                label:
                  choiceLabel ?? (choiceCode || `Choice ${randomSuffix()}`),
              };
            })
            .filter(
              (entry): entry is { code: string; label: string } =>
                !!entry &&
                entry.code.trim().length > 0 &&
                entry.label.trim().length > 0,
            )
        : [];
      return {
        code: code || `option-${randomSuffix()}`,
        label: label ?? (code || `Option ${randomSuffix()}`),
        description:
          typeof option.description === "string" &&
          option.description.trim().length
            ? option.description.trim()
            : null,
        inputType:
          option.inputType === "text" ||
          option.inputType === "textarea" ||
          option.inputType === "number"
            ? option.inputType
            : "select",
        isRequired: option.isRequired ?? false,
        isMultiple: option.isMultiple ?? false,
        choices,
      };
    })
    .filter((entry) => !!entry && entry.code.trim().length > 0) as Array<
    CatalogProductOptionSchema["options"][number]
  >;
  if (!options.length) return null;
  return {
    version:
      typeof input.version === "number" && input.version > 0
        ? input.version
        : 1,
    name:
      typeof input.name === "string" && input.name.trim().length
        ? input.name.trim()
        : undefined,
    description:
      typeof input.description === "string" && input.description.trim().length
        ? input.description.trim()
        : undefined,
    options,
  };
}

function convertLegacyOptionSchema(
  raw: unknown,
): CatalogProductOptionSchema | null {
  if (!Array.isArray(raw)) return null;
  const options = raw
    .map((entry) => {
      if (!entry || typeof entry !== "object") return null;
      const source = entry as Record<string, unknown>;
      const title =
        typeof source["title"] === "string" &&
        (source["title"] as string).trim().length
          ? (source["title"] as string).trim()
          : null;
      if (!title) return null;
      const values = Array.isArray(source["values"])
        ? (source["values"] as unknown[])
            .map((value: unknown) => {
              if (!value || typeof value !== "object") return null;
              const choice = value as Record<string, unknown>;
              const label =
                typeof choice.label === "string" && (choice.label as string).trim().length
                  ? (choice.label as string).trim()
                  : null;
              if (!label) return null;
              return { code: slugifyCode(label), label };
            })
            .filter(
              (choice): choice is { code: string; label: string } => !!choice,
            )
        : [];
      return {
        code: slugifyCode(title),
        label: title,
        inputType: "select" as const,
        choices: values,
      };
    })
    .filter((option) => !!option) as CatalogProductOptionSchema["options"];
  if (!options.length) return null;
  return {
    version: 1,
    options,
  };
}

function extractOptionSchemaInput(source: {
  metadata?: Record<string, unknown> | null | undefined;
  optionSchema?: CatalogProductOptionSchema | null | undefined;
}): {
  schema: CatalogProductOptionSchema | null;
  metadata: Record<string, unknown> | null;
} {
  const metadata =
    source.metadata && typeof source.metadata === "object"
      ? { ...(source.metadata as Record<string, unknown>) }
      : null;
  let schema = normalizeCatalogOptionSchema(source.optionSchema);
  if (!schema && metadata) {
    const legacy = convertLegacyOptionSchema(
      (metadata as Record<string, unknown>)["optionSchema"] ??
        (metadata as Record<string, unknown>)["option_schema"],
    );
    schema = normalizeCatalogOptionSchema(legacy);
  }
  if (metadata) {
    delete (metadata as Record<string, unknown>)["optionSchema"];
    delete (metadata as Record<string, unknown>)["option_schema"];
    delete (metadata as Record<string, unknown>)["dimensions"];
    delete (metadata as Record<string, unknown>)["weight"];
  }
  return {
    schema,
    metadata: metadata && Object.keys(metadata).length ? metadata : null,
  };
}

function parseNumeric(value: unknown): number | null {
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) return null;
  return numeric;
}

function normalizeDimensionsInput(raw: unknown): {
  width?: number;
  height?: number;
  depth?: number;
  unit?: string;
} | null {
  const source = parseObjectLike(raw);
  if (!source) return null;
  const clean: Record<string, unknown> = {};
  const width = parseNumeric(source.width);
  const height = parseNumeric(source.height);
  const depth = parseNumeric(source.depth);
  const unit =
    typeof source.unit === "string" && source.unit.trim().length
      ? source.unit.trim()
      : null;
  if (width !== null) clean.width = width;
  if (height !== null) clean.height = height;
  if (depth !== null) clean.depth = depth;
  if (unit) clean.unit = unit;
  return Object.keys(clean).length
    ? (clean as {
        width?: number;
        height?: number;
        depth?: number;
        unit?: string;
      })
    : null;
}

function normalizeWeightInput(
  raw: unknown,
): { value?: number; unit?: string } | null {
  const source = parseObjectLike(raw);
  if (!source) return null;
  const value = parseNumeric(source.value);
  const unit =
    typeof source.unit === "string" && source.unit.trim().length
      ? source.unit.trim()
      : null;
  if (value === null && !unit) return null;
  const clean: { value?: number; unit?: string } = {};
  if (value !== null) clean.value = value;
  if (unit) clean.unit = unit;
  return clean;
}

function extractMeasurementsFromMetadata(
  metadata: Record<string, unknown> | null | undefined,
): {
  metadata: Record<string, unknown> | null;
  dimensions: {
    width?: number;
    height?: number;
    depth?: number;
    unit?: string;
  } | null;
  weightValue: number | null;
  weightUnit: string | null;
} {
  if (!metadata || typeof metadata !== "object") {
    return {
      metadata: null,
      dimensions: null,
      weightValue: null,
      weightUnit: null,
    };
  }
  const clone = { ...(metadata as Record<string, unknown>) };
  const dimensions = normalizeDimensionsInput(clone.dimensions);
  const weight = normalizeWeightInput(clone.weight);
  delete clone.dimensions;
  delete clone.weight;
  const cleanedMetadata = Object.keys(clone).length ? clone : null;
  return {
    metadata: cleanedMetadata,
    dimensions,
    weightValue: weight?.value ?? null,
    weightUnit: weight?.unit ?? null,
  };
}

function ensureSchemaName(
  name?: string | null,
  fallback?: string | null,
): string {
  if (name && name.trim().length) return name.trim();
  if (fallback && fallback.trim().length) return fallback.trim();
  return "Product option schema";
}

async function assignOptionSchemaTemplate(
  em: EntityManager,
  lookupEm: EntityManager,
  product: CatalogProduct,
  schema: CatalogProductOptionSchema,
  preferredName?: string | null,
): Promise<CatalogOptionSchemaTemplate> {
  const resolvedName = ensureSchemaName(
    schema.name,
    preferredName ?? product.title,
  );
  const templateCode = resolveOptionSchemaCode({
    name: schema.name ?? resolvedName,
    fallback: `${resolvedName}-${product.id}`,
    uniqueHint: product.id?.slice(0, 8),
  });
  let template = product.optionSchemaTemplate ?? null;
  if (!template) {
    template = await lookupEm.findOne(CatalogOptionSchemaTemplate, {
      organizationId: product.organizationId,
      tenantId: product.tenantId,
      code: templateCode,
      deletedAt: null,
    });
  }
  if (!template) {
    template = em.create(CatalogOptionSchemaTemplate, {
      organizationId: product.organizationId,
      tenantId: product.tenantId,
      name: resolvedName,
      code: templateCode,
      description: schema.description ?? null,
      schema: cloneJson(schema),
      metadata: { source: "product" },
      isActive: true,
    });
    em.persist(template);
  } else {
    template.code = templateCode;
    template.name = resolvedName;
    template.description = schema.description ?? template.description ?? null;
    template.schema = cloneJson(schema);
  }
  product.optionSchemaTemplate = template;
  return template;
}

function serializeOffer(record: CatalogOffer): OfferSnapshot {
  return {
    id: record.id,
    channelId: record.channelId,
    title: record.title,
    description: record.description ?? null,
    defaultMediaId: record.defaultMediaId ?? null,
    defaultMediaUrl: record.defaultMediaUrl ?? null,
    metadata: record.metadata ? cloneJson(record.metadata) : null,
    isActive: record.isActive,
  };
}

async function loadOfferSnapshots(
  em: EntityManager,
  product: CatalogProduct,
): Promise<OfferSnapshot[]> {
  const scope = offerProductScope(product);
  const offerRecords = await findWithDecryption(
    em,
    CatalogOffer,
    scope,
    { orderBy: { createdAt: "asc" } },
    scope,
  );
  return offerRecords.map((offer) => serializeOffer(offer));
}

function normalizeOfferSnapshot(snap: OfferSnapshot): OfferSnapshot {
  return {
    id: snap.id,
    channelId: snap.channelId,
    title: snap.title,
    description: snap.description ?? null,
    defaultMediaId: snap.defaultMediaId ?? null,
    defaultMediaUrl: snap.defaultMediaUrl ?? null,
    metadata: snap.metadata ?? null,
    isActive: snap.isActive,
  };
}

function offerSnapshotsEqual(left: OfferSnapshot, right: OfferSnapshot): boolean {
  return isDeepStrictEqual(
    normalizeOfferSnapshot(left),
    normalizeOfferSnapshot(right),
  ) && isDeepStrictEqual(left.custom, right.custom);
}

type OfferReplaySnapshots = { before: OfferSnapshot[]; after: OfferSnapshot[] };
<<<<<<< HEAD
type OfferReplay = OfferReplaySnapshots & {
  rewrite?: { original: OfferInput[]; effective: OfferInput[] };
};
const originalRedoOfferInputs = new WeakMap<CommandUndoLogEntry, { offers: unknown }>();
=======
const originalRedoOfferInputs = new WeakMap<CommandUndoLogEntry, { offers: unknown; offerChanges: unknown }>();
>>>>>>> 45c5a3df3c (fix(core,enterprise,wms): group 12 reworked security, concurrency, data-sync, catalog, and MFA fixes (#12786))

function readStoredRedoInput(logEntry: CommandUndoLogEntry) {
  return parseObjectLike(parseObjectLike(logEntry.commandPayload)?.__redoInput);
}

async function restoreOffersFromSnapshot(
  em: EntityManager,
  product: CatalogProduct,
  snapshot: OfferSnapshot[] | null | undefined,
  baseline: OfferSnapshot[] | null | undefined,
  captureReplay?: (snapshots: OfferReplaySnapshots) => void,
  effects?: OfferChangeEffect[],
): Promise<void> {
  const scope = {
    tenantId: product.tenantId,
    organizationId: product.organizationId,
  };
  const existing = await em.find(
    CatalogOffer,
    { product, ...scope },
    {
      lockMode: LockMode.PESSIMISTIC_WRITE,
      refresh: true,
      orderBy: { id: "asc" },
    },
  );
  const list = Array.isArray(snapshot) ? snapshot : [];
  const hasBaseline = Array.isArray(baseline);
  const versionedIds = new Set(
    [...list, ...(baseline ?? [])].filter((entry) => entry.custom !== undefined).map((entry) => entry.id),
  );
  const customFields = await snapshotOfferCustomFields(
    em, existing.filter((offer) => versionedIds.has(offer.id)).map((offer) => offer.id), scope,
  );
  const current = new Map(existing.map((offer) => {
    const snapshot = versionedIds.has(offer.id)
      ? { ...snapshotVersionedOffer(offer), custom: customFields.get(offer.id) ?? {} }
      : serializeOffer(offer);
    return [offer.id, snapshot] as const;
  }));
  const beforeReplay = captureReplay && [...current.values()];
  const baselineById = new Map(
    (hasBaseline ? baseline : []).map((snap) => [snap.id, snap]),
  );
  const listIds = new Set(list.map((snap) => snap.id));
  const isUnchangedSince = (
    offer: CatalogOffer | undefined,
    expected: OfferSnapshot,
<<<<<<< HEAD
  ) => !!offer && offerSnapshotsEqual(serializeOffer(offer), expected);
  const removalCandidates = existing.filter((offer) => {
    const expected = baselineById.get(offer.id);
    return expected && !listIds.has(offer.id) && isUnchangedSince(offer, expected);
  });
  const attachedPrices = removalCandidates.length
    ? await findWithDecryption(
        em,
        CatalogProductPrice,
        { ...scope, offer: { $in: removalCandidates.map((offer) => offer.id) } },
        { fields: ["offer", "organizationId", "tenantId"], refresh: true },
        scope,
      )
    : [];
  const pricedOfferIds = new Set(attachedPrices.map(({ offer }) =>
    typeof offer === "string" ? offer : offer?.id,
  ));
  const removedIds = new Set<string>();
  for (const offer of removalCandidates) {
    if (pricedOfferIds.has(offer.id)) continue;
    em.remove(offer);
    removedIds.add(offer.id);
=======
  ) => {
    const observed = offer && current.get(offer.id);
    return !!observed && offerSnapshotsEqual(observed, expected);
  };
  const recordReplayEffect = (
    id: string,
    action: OfferChangeEffect["action"],
    next?: OfferSnapshot,
  ) => {
    if (!versionedIds.has(id)) return;
    effects?.push({
      id,
      action,
      custom: buildCustomFieldResetMap(next?.custom, current.get(id)?.custom),
      translationsHandled: action === "deleted" && wereDeletedTranslationsCaptured(em),
    });
  };
  const remaining: CatalogOffer[] = [];
  for (const offer of existing) {
    const expected = baselineById.get(offer.id);
    if (expected && !listIds.has(offer.id) && isUnchangedSince(offer, expected)) {
      if (versionedIds.has(offer.id)) {
        const translations = await captureDeletedTranslations(em, scope, [{ entityType: E.catalog.catalog_offer, entityId: offer.id }]);
        const currentSnapshot = current.get(offer.id);
        if (currentSnapshot && translations.length) currentSnapshot.translations = translations;
      }
      em.remove(offer);
      recordReplayEffect(offer.id, "deleted");
    } else {
      remaining.push(offer);
    }
>>>>>>> 45c5a3df3c (fix(core,enterprise,wms): group 12 reworked security, concurrency, data-sync, catalog, and MFA fixes (#12786))
  }
  if (removedIds.size) await em.flush();
  const remaining = existing.filter((offer) => !removedIds.has(offer.id));
  const findRemaining = (id: string) =>
    remaining.find((entry) => entry.id === id);
  const restorable = list.filter((snap) => {
    const expected = baselineById.get(snap.id);
    if (!expected) return !hasBaseline || !findRemaining(snap.id);
    if (offerSnapshotsEqual(snap, expected)) return false;
    return isUnchangedSince(findRemaining(snap.id), expected);
  });
  const channelTaken = (snap: OfferSnapshot, target?: CatalogOffer) =>
    remaining.some(
      (entry) => entry !== target && entry.channelId === snap.channelId,
    );
  const applySnapshot = (target: CatalogOffer, snap: OfferSnapshot) => {
    target.channelId = snap.channelId;
    target.title = snap.title;
    target.description = snap.description ?? null;
    target.defaultMediaId = snap.defaultMediaId ?? null;
    target.defaultMediaUrl = snap.defaultMediaUrl ?? null;
    target.metadata = snap.metadata ? cloneJson(snap.metadata) : null;
    target.isActive = snap.isActive;
    if (versionedIds.has(target.id)) target.updatedAt = nextCatalogVersion(target.updatedAt);
  };
  const missing = restorable.filter((snap) => !findRemaining(snap.id));
  const presentElsewhere = missing.length
    ? await findWithDecryption(
        em,
        CatalogOffer,
        { ...scope, id: { $in: missing.map((snap) => snap.id) } },
        {},
        scope,
      )
    : [];
  const presentIds = new Set(presentElsewhere.map((offer) => offer.id));
  const toCreate = missing.filter((snap) => !presentIds.has(snap.id));
  let pending = restorable.filter((snap) => !!findRemaining(snap.id));
  let progressed = true;
  while (pending.length && progressed) {
    progressed = false;
    const blocked: OfferSnapshot[] = [];
    for (const snap of pending) {
      const target = findRemaining(snap.id);
      if (!target) continue;
      if (channelTaken(snap, target)) {
        blocked.push(snap);
        continue;
      }
      const moved = target.channelId !== snap.channelId;
      applySnapshot(target, snap);
      recordReplayEffect(target.id, "updated", snap);
      if (moved) await em.flush();
      progressed = true;
    }
    pending = blocked;
  }
  if (versionedIds.size && pending.length) {
    const owners = new Map(remaining.map((offer) => [offer.channelId, offer.id]));
    let cycle = pending;
    for (;;) {
      const movingIds = new Set(cycle.map((entry) => entry.id));
      const possible = cycle.filter((entry) => movingIds.has(owners.get(entry.channelId) ?? ""));
      if (possible.length === cycle.length) break;
      cycle = possible;
    }
    for (const snap of cycle) {
      await em.nativeUpdate(CatalogOffer, { ...offerProductScope(product), id: snap.id }, { channelId: randomUUID() });
    }
    for (const snap of cycle) {
      const target = findRemaining(snap.id);
      if (target) applySnapshot(target, snap);
      recordReplayEffect(snap.id, "updated", snap);
    }
    if (cycle.length) await em.flush();
  }
  for (const snap of toCreate) {
    if (channelTaken(snap)) continue;
    const target = em.create(CatalogOffer, {
      id: snap.id,
      product,
      organizationId: product.organizationId,
      tenantId: product.tenantId,
      channelId: snap.channelId,
      title: snap.title,
      isActive: snap.isActive,
    });
    applySnapshot(target, snap);
    em.persist(target);
    remaining.push(target);
    recordReplayEffect(target.id, "created", snap);
    if (snap.translations?.length) {
      await em.flush();
      await restoreDeletedTranslations(em, scope, snap.translations);
    }
  }
  if (captureReplay && beforeReplay) {
    const applied = new Map(effects?.map((effect) => [effect.id, effect]) ?? []);
    const desired = new Map(list.map((entry) => [entry.id, entry]));
    captureReplay({
      before: versionedIds.size ? beforeReplay.filter((entry) => applied.has(entry.id)) : beforeReplay,
      after: remaining
        .filter((entry) => !versionedIds.size || applied.has(entry.id))
        .map((entry) => versionedIds.has(entry.id)
          ? { ...snapshotVersionedOffer(entry), custom: desired.get(entry.id)?.custom }
          : serializeOffer(entry)),
    });
  }
}

function resolveOfferReplay(
  logEntry: CommandUndoLogEntry,
  product: CatalogProduct,
  offers: OfferInput[] | undefined,
<<<<<<< HEAD
): OfferReplay | null {
  if (offers === undefined) return null;
=======
  offerChanges: ProductOfferChanges | undefined,
): OfferReplaySnapshots | null {
  const sourceInput = originalRedoOfferInputs.get(logEntry) ?? readStoredRedoInput(logEntry);
  if (sourceInput) {
    const originalOffers = productUpdateSchema.shape.offers.parse(sourceInput.offers);
    if (!isDeepStrictEqual(cloneJson(offers), cloneJson(originalOffers))) {
      throw new Error("[internal] offer input was modified during product update redo");
    }
    const originalChanges = productUpdateSchema.shape.offerChanges.parse(sourceInput.offerChanges);
    if (!isDeepStrictEqual(offerChanges, originalChanges)) {
      throw new Error("[internal] offer changes were modified during product update redo");
    }
  }
  if (offers === undefined && offerChanges === undefined) return null;
>>>>>>> 45c5a3df3c (fix(core,enterprise,wms): group 12 reworked security, concurrency, data-sync, catalog, and MFA fixes (#12786))

  const payload = extractUndoPayload<ProductUndoPayload>(logEntry);
  const before = payload?.before ?? (logEntry.snapshotBefore as ProductSnapshot | null);
  const after = payload?.after ?? (logEntry.snapshotAfter as ProductSnapshot | null);
  if (
    before?.id !== product.id ||
    after?.id !== product.id ||
    !Array.isArray(before.offers) ||
    !Array.isArray(after.offers)
  ) {
    throw new Error("[internal] offer snapshots unavailable for product update redo");
  }
  ensureSameScope(before, product.organizationId, product.tenantId);
  ensureSameScope(after, product.organizationId, product.tenantId);
  const replay: OfferReplay = { before: before.offers, after: after.offers };
  const sourceInput = originalRedoOfferInputs.get(logEntry) ?? readStoredRedoInput(logEntry);
  if (sourceInput) {
    const original = productUpdateSchema.shape.offers.safeParse(sourceInput.offers).data;
    if (!isDeepStrictEqual(cloneJson(offers), cloneJson(original))) {
      replay.rewrite = { original: original ?? [], effective: offers };
    }
  }
  return replay;
}

function normalizeOfferInput(product: CatalogProduct, input: OfferInput): Omit<OfferSnapshot, "id"> {
  return {
    channelId: input.channelId,
    title: input.title?.trim().length ? input.title.trim() : product.title,
    description:
      input.description != null && input.description.trim().length
        ? input.description.trim()
        : (product.description ?? null),
    defaultMediaId:
      typeof input.defaultMediaId === "string" &&
      input.defaultMediaId.trim().length
        ? input.defaultMediaId.trim()
        : null,
    defaultMediaUrl:
      typeof input.defaultMediaUrl === "string" &&
      input.defaultMediaUrl.trim().length
        ? input.defaultMediaUrl.trim()
        : null,
    metadata: input.metadata ? cloneJson(input.metadata) : null,
    isActive: input.isActive !== false,
<<<<<<< HEAD
  };
}

function resolveRewrittenOfferSnapshots(product: CatalogProduct, replay: OfferReplay): OfferSnapshot[] {
  if (!replay.rewrite) return replay.after;

  const originalInputs = new Map(replay.rewrite.original.map((offer) => [offer.channelId, offer]));
  const effectiveInputs = new Map(replay.rewrite.effective.map((offer) => [offer.channelId, offer]));
  const beforeById = new Map(replay.before.map((offer) => [offer.id, offer]));
  const afterIds = new Set(replay.after.map((offer) => offer.id));
  const afterChannels = new Set(replay.after.map((offer) => offer.channelId));
  const removed = replay.before.filter((offer) => !afterIds.has(offer.id) && !afterChannels.has(offer.channelId));

  return [...replay.after, ...removed].flatMap((offer) => {
    const before = beforeById.get(offer.id);
    const keptByOriginal = afterIds.has(offer.id);
    if (keptByOriginal && before && offerSnapshotsEqual(offer, before)) return [offer];

    const effective = effectiveInputs.get(offer.channelId);
    if (!effective) return [];
    if (isDeepStrictEqual(effective, originalInputs.get(offer.channelId))) {
      return keptByOriginal ? [offer] : [];
    }
    return [{ id: offer.id, ...normalizeOfferInput(product, effective) }];
  });
}

async function syncOffers(
  em: EntityManager,
  product: CatalogProduct,
  inputs: OfferInput[] | undefined,
): Promise<void> {
  if (!inputs) return;
  const normalized = inputs.map((input) => ({ id: input.id, ...normalizeOfferInput(product, input) }));
  const existing = await em.find(CatalogOffer, { product });
=======
  }));
  const scope = offerProductScope(product);
  const existing = await findWithDecryption(em, CatalogOffer, scope, {}, scope);
>>>>>>> 45c5a3df3c (fix(core,enterprise,wms): group 12 reworked security, concurrency, data-sync, catalog, and MFA fixes (#12786))
  const claimed = new Set<string>();
  const channelMap = new Map<string, CatalogOffer>();
  for (const offer of existing) {
    channelMap.set(offer.channelId, offer);
  }
  const updates: CatalogOffer[] = [];
  for (const input of normalized) {
    if (!input.channelId) continue;
    let target: CatalogOffer | undefined;
    if (input.id) {
      target = existing.find((item) => item.id === input.id);
    }
    if (!target) {
      const existingByChannel = channelMap.get(input.channelId);
      if (existingByChannel && !claimed.has(existingByChannel.id)) {
        target = existingByChannel;
      }
    }
    if (!target) {
      target = em.create(CatalogOffer, {
        product,
        organizationId: product.organizationId,
        tenantId: product.tenantId,
        channelId: input.channelId,
        title: input.title || product.title,
        isActive: input.isActive !== false,
      });
      em.persist(target);
      existing.push(target);
      channelMap.set(input.channelId, target);
    }
    target.channelId = input.channelId;
    target.title = input.title || product.title;
    target.description = input.description ?? null;
    target.defaultMediaId = input.defaultMediaId ?? null;
    target.defaultMediaUrl = input.defaultMediaUrl ?? null;
    target.metadata = input.metadata ? cloneJson(input.metadata) : null;
    target.isActive = input.isActive !== false;
    claimed.add(target.id);
    updates.push(target);
  }
  const toRemove = existing.filter((offer) => !claimed.has(offer.id));
  for (const offer of toRemove) {
    em.remove(offer);
  }
}

async function syncCategoryAssignments(
  em: EntityManager,
  product: CatalogProduct,
  categoryIds: string[] | undefined,
): Promise<void> {
  if (categoryIds === undefined) return;
  const normalized = Array.from(
    new Set(
      (Array.isArray(categoryIds) ? categoryIds : [])
        .map((id) => (typeof id === "string" ? id.trim() : ""))
        .filter((id) => id.length),
    ),
  );
  const existing = await em.find(CatalogProductCategoryAssignment, { product });
  if (!normalized.length) {
    if (existing.length) {
      for (const assignment of existing) {
        em.remove(assignment);
      }
    }
    return;
  }
  const categories = await em.find(CatalogProductCategory, {
    id: { $in: normalized },
    organizationId: product.organizationId,
    tenantId: product.tenantId,
  });
  const categoryMap = new Map(
    categories.map((category) => [category.id, category]),
  );
  const claimed = new Set<string>();
  normalized.forEach((categoryId, index) => {
    const category = categoryMap.get(categoryId);
    if (!category) return;
    let assignment = existing.find((item) => {
      const value =
        typeof item.category === "string" ? item.category : item.category?.id;
      return value === categoryId;
    });
    if (!assignment) {
      assignment = em.create(CatalogProductCategoryAssignment, {
        product,
        category,
        organizationId: product.organizationId,
        tenantId: product.tenantId,
        position: index,
      });
      em.persist(assignment);
      existing.push(assignment);
    }
    assignment.position = index;
    claimed.add(assignment.id);
  });
  for (const assignment of existing) {
    if (!claimed.has(assignment.id)) {
      em.remove(assignment);
    }
  }
}

async function syncProductTags(
  em: EntityManager,
  product: CatalogProduct,
  tags: string[] | undefined,
): Promise<void> {
  if (tags === undefined) return;
  const labelMap = new Map<string, string>();
  if (Array.isArray(tags)) {
    tags.forEach((raw) => {
      const label = typeof raw === "string" ? raw.trim() : "";
      if (!label) return;
      const slug = slugifyTagLabel(label);
      if (!labelMap.has(slug)) {
        labelMap.set(slug, label);
      }
    });
  }
  const slugs = Array.from(labelMap.keys());
  const existingAssignments = await findWithDecryption(
    em,
    CatalogProductTagAssignment,
    { product },
    { populate: ["tag"] },
    { tenantId: product.tenantId, organizationId: product.organizationId },
  );
  if (!slugs.length) {
    if (existingAssignments.length) {
      for (const assignment of existingAssignments) {
        em.remove(assignment);
      }
    }
    return;
  }
  const existingTags = await em.find(CatalogProductTag, {
    organizationId: product.organizationId,
    tenantId: product.tenantId,
    slug: { $in: slugs },
  });
  const tagsBySlug = new Map(existingTags.map((tag) => [tag.slug, tag]));
  for (const slug of slugs) {
    if (tagsBySlug.has(slug)) continue;
    const label = labelMap.get(slug) ?? slug;
    const tag = em.create(CatalogProductTag, {
      organizationId: product.organizationId,
      tenantId: product.tenantId,
      slug,
      label,
    });
    em.persist(tag);
    tagsBySlug.set(slug, tag);
  }
  const assignmentByTagId = new Map(
    existingAssignments.map((assignment) => [
      typeof assignment.tag === "string" ? assignment.tag : assignment.tag.id,
      assignment,
    ]),
  );
  const keepIds = new Set<string>();
  for (const slug of slugs) {
    const tag = tagsBySlug.get(slug);
    if (!tag) continue;
    const tagId = tag.id;
    let assignment = assignmentByTagId.get(tagId);
    if (!assignment) {
      assignment = em.create(CatalogProductTagAssignment, {
        product,
        tag,
        organizationId: product.organizationId,
        tenantId: product.tenantId,
      });
      em.persist(assignment);
    }
    keepIds.add(assignment.id);
  }
  for (const assignment of existingAssignments) {
    if (!keepIds.has(assignment.id)) {
      em.remove(assignment);
    }
  }
}

type VariantCleanupSnapshot = {
  id: string;
  organizationId: string;
  tenantId: string;
  custom: Record<string, unknown> | null;
};

async function collectProductVariantCleanup(
  em: EntityManager,
  product: CatalogProduct,
): Promise<{
  variants: CatalogProductVariant[];
  cleanupEntries: VariantCleanupSnapshot[];
}> {
  const variants = await em.find(CatalogProductVariant, { product });
  if (!variants.length) return { variants: [], cleanupEntries: [] };
  const cleanupEntries: VariantCleanupSnapshot[] = await Promise.all(
    variants.map(async (variant) => {
      const custom = await loadCustomFieldSnapshot(em, {
        entityId: E.catalog.catalog_product_variant,
        recordId: variant.id,
        organizationId: variant.organizationId,
        tenantId: variant.tenantId,
      });
      return {
        id: variant.id,
        organizationId: variant.organizationId,
        tenantId: variant.tenantId,
        custom: Object.keys(custom).length ? custom : null,
      };
    }),
  );
  return { variants, cleanupEntries };
}

async function removeProductVariants(
  em: EntityManager,
  variants: CatalogProductVariant[],
): Promise<void> {
  if (!variants.length) return;
  const variantIds = variants.map((variant) => variant.id);
  if (variantIds.length) {
    await em.nativeDelete(CatalogProductPrice, {
      variant: { $in: variantIds },
    });
  }
  for (const variant of variants) {
    em.remove(variant);
  }
}

async function loadProductPricesForHistory(
  em: EntityManager,
  product: CatalogProduct,
  variants: CatalogProductVariant[],
): Promise<PriceHistoryPriceInput[]> {
  const scope = {
    tenantId: product.tenantId,
    organizationId: product.organizationId,
  };
  const variantIds = variants.map((variant) => variant.id);
  const ownership: FilterQuery<CatalogProductPrice>[] = [{ product: product.id }];
  if (variantIds.length) ownership.push({ variant: { $in: variantIds } });
  const prices = await findWithDecryption(
    em.fork(),
    CatalogProductPrice,
    { ...scope, $or: ownership },
    { populate: ["priceKind", "variant"] },
    scope,
  );
  return prices.map((price) => priceHistoryInputFromRecord(price));
}

async function loadRestoredPricesForHistory(
  em: EntityManager,
  owner: ProductDeleteOwner,
  priceIds: string[],
): Promise<PriceHistoryPriceInput[]> {
  if (!priceIds.length) return [];
  const scope = {
    tenantId: owner.tenantId,
    organizationId: owner.organizationId,
  };
  try {
    const prices = await findWithDecryption(
      em.fork(),
      CatalogProductPrice,
      { ...scope, id: { $in: priceIds } },
      { populate: ["priceKind", "variant"] },
      scope,
    );
    return prices.map((price) => priceHistoryInputFromRecord(price));
  } catch (err) {
    logger.error("[internal] catalog restored price lookup for history failed", {
      priceIds,
      ...scope,
      err,
    });
    getTelemetryRuntime()?.reportError(err, {
      module: "catalog",
      code: "catalog.price_history_restore_lookup_failed",
      attributes: { priceCount: priceIds.length },
    });
    return [];
  }
}

async function emitProductVariantCleanupSideEffects(opts: {
  dataEngine: DataEngine;
  ctx: CommandRuntimeContext;
  cleanupEntries: VariantCleanupSnapshot[];
}): Promise<void> {
  const { dataEngine, ctx, cleanupEntries } = opts;
  for (const cleanup of cleanupEntries) {
    if (!cleanup.custom) continue;
    const resetValues = buildCustomFieldResetMap(cleanup.custom, undefined);
    if (!Object.keys(resetValues).length) continue;
    await setCustomFieldsIfAny({
      dataEngine,
      entityId: E.catalog.catalog_product_variant,
      recordId: cleanup.id,
      organizationId: cleanup.organizationId,
      tenantId: cleanup.tenantId,
      values: resetValues,
    });
  }
  for (const cleanup of cleanupEntries) {
    await emitCatalogQueryIndexEvent(ctx, {
      entityType: E.catalog.catalog_product_variant,
      recordId: cleanup.id,
      organizationId: cleanup.organizationId,
      tenantId: cleanup.tenantId,
      action: "deleted",
    });
  }
}

async function resolveOptionSchemaTemplateForRemoval(
  em: EntityManager,
  product: CatalogProduct,
): Promise<CatalogOptionSchemaTemplate | null> {
  const template = product.optionSchemaTemplate;
  if (!isProductOwnedOptionSchemaTemplate(template)) {
    return null;
  }
  const otherUsage = await em.count(CatalogProduct, {
    optionSchemaTemplate: template,
    id: { $ne: product.id },
    deletedAt: null,
  });
  if (otherUsage > 0) return null;
  return template;
}

async function loadProductSnapshot(
  em: EntityManager,
  id: string,
  scopeWhere: Record<string, unknown> = {},
): Promise<ProductSnapshot | null> {
  const record = await findOneWithDecryption(
    em,
    CatalogProduct,
    { id, deletedAt: null, ...scopeWhere },
    { populate: ["optionSchemaTemplate"] },
  );
  if (!record) return null;
  const [offers, tagAssignments, categoryAssignments] = await Promise.all([
    loadOfferSnapshots(em, record),
    findWithDecryption(
      em,
      CatalogProductTagAssignment,
      { product: record.id },
      { populate: ["tag"] },
      { tenantId: record.tenantId, organizationId: record.organizationId },
    ),
    findWithDecryption(
      em,
      CatalogProductCategoryAssignment,
      { product: record.id },
      { populate: ["category"] },
      { tenantId: record.tenantId, organizationId: record.organizationId },
    ),
  ]);
  const tags = tagAssignments
    .map((assignment) => {
      const tag =
        typeof assignment.tag === "string" ? null : (assignment.tag ?? null);
      const label = tag?.label ?? null;
      return typeof label === "string" && label.trim().length ? label : null;
    })
    .filter((label): label is string => !!label)
    .sort((a, b) => a.localeCompare(b));
  const categoryIds = categoryAssignments
    .slice()
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .map((assignment) => {
      if (typeof assignment.category === "string") return assignment.category;
      return assignment.category?.id ?? null;
    })
    .filter((value): value is string => !!value);
  const custom = await loadCustomFieldSnapshot(em, {
    entityId: E.catalog.catalog_product,
    recordId: record.id,
    tenantId: record.tenantId,
    organizationId: record.organizationId,
  });
  const optionSchemaTemplate = record.optionSchemaTemplate;
  const optionTemplateId =
    typeof optionSchemaTemplate === "string"
      ? optionSchemaTemplate
      : (optionSchemaTemplate?.id ?? null);
  const measurements = extractMeasurementsFromMetadata(
    record.metadata ? cloneJson(record.metadata) : null,
  );
  const dimensions =
    record.dimensions && Object.keys(record.dimensions).length
      ? cloneJson(record.dimensions)
      : measurements.dimensions
        ? cloneJson(measurements.dimensions)
        : null;
  const weightValue =
    record.weightValue ??
    (measurements.weightValue !== null
      ? toNumericString(measurements.weightValue)
      : null);
  const weightUnit = record.weightUnit ?? measurements.weightUnit ?? null;
  const metadata = measurements.metadata
    ? cloneJson(measurements.metadata)
    : null;
  return {
    id: record.id,
    organizationId: record.organizationId,
    tenantId: record.tenantId,
    title: record.title,
    subtitle: record.subtitle ?? null,
    description: record.description ?? null,
    sku: record.sku ?? null,
    handle: record.handle ?? null,
    taxRateId: record.taxRateId ?? null,
    taxRate: record.taxRate ?? null,
    productType: record.productType,
    statusEntryId: record.statusEntryId ?? null,
    primaryCurrencyCode: record.primaryCurrencyCode ?? null,
    defaultUnit: record.defaultUnit ?? null,
    defaultSalesUnit: record.defaultSalesUnit ?? null,
    defaultSalesUnitQuantity: record.defaultSalesUnitQuantity ?? "1",
    uomRoundingScale: record.uomRoundingScale ?? 4,
    uomRoundingMode: record.uomRoundingMode ?? "half_up",
    unitPriceEnabled: record.unitPriceEnabled ?? false,
    unitPriceReferenceUnit: record.unitPriceReferenceUnit ?? null,
    unitPriceBaseQuantity: record.unitPriceBaseQuantity ?? null,
    defaultMediaId: record.defaultMediaId ?? null,
    defaultMediaUrl: record.defaultMediaUrl ?? null,
    weightValue,
    weightUnit,
    dimensions,
    countryOfOriginCode: record.countryOfOriginCode ?? null,
    pkwiuCode: record.pkwiuCode ?? null,
    cnCode: record.cnCode ?? null,
    hsCode: record.hsCode ?? null,
    taxClassificationCode: record.taxClassificationCode ?? null,
    gtuCodes: record.gtuCodes?.length ? [...record.gtuCodes] : null,
    ageMin: record.ageMin ?? null,
    isExciseGood: record.isExciseGood ?? false,
    exciseCategory: record.exciseCategory ?? null,
    requiresPrescription: record.requiresPrescription ?? false,
    hazmatClass: record.hazmatClass ?? null,
    unNumber: record.unNumber ?? null,
    hazmatPackingGroup: record.hazmatPackingGroup ?? null,
    containsLithiumBattery: record.containsLithiumBattery ?? false,
    launchAt: record.launchAt ? record.launchAt.toISOString() : null,
    endOfLifeAt: record.endOfLifeAt ? record.endOfLifeAt.toISOString() : null,
    availableFrom: record.availableFrom
      ? record.availableFrom.toISOString()
      : null,
    availableUntil: record.availableUntil
      ? record.availableUntil.toISOString()
      : null,
    minOrderQty: record.minOrderQty ?? null,
    maxOrderQty: record.maxOrderQty ?? null,
    orderQtyIncrement: record.orderQtyIncrement ?? null,
    requiresShipping: record.requiresShipping ?? true,
    isQuoteOnly: record.isQuoteOnly ?? false,
    seoTitle: record.seoTitle ?? null,
    seoDescription: record.seoDescription ?? null,
    canonicalUrl: record.canonicalUrl ?? null,
    customFieldsetCode: record.customFieldsetCode ?? null,
    metadata,
    isConfigurable: record.isConfigurable,
    isActive: record.isActive,
    optionSchemaId: optionTemplateId,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
    offers,
    tags,
    categoryIds,
    custom: Object.keys(custom).length ? custom : null,
  };
}

function productSeedFromSnapshot(
  snapshot: ProductSnapshot,
): Record<string, unknown> {
  return {
    id: snapshot.id,
    organizationId: snapshot.organizationId,
    tenantId: snapshot.tenantId,
    title: snapshot.title,
    subtitle: snapshot.subtitle ?? null,
    description: snapshot.description ?? null,
    sku: snapshot.sku ?? null,
    handle: snapshot.handle ?? null,
    taxRateId: snapshot.taxRateId ?? null,
    taxRate: snapshot.taxRate ?? null,
    productType: snapshot.productType ?? "simple",
    statusEntryId: snapshot.statusEntryId ?? null,
    primaryCurrencyCode: snapshot.primaryCurrencyCode ?? null,
    defaultUnit: snapshot.defaultUnit ?? null,
    defaultSalesUnit: snapshot.defaultSalesUnit ?? null,
    defaultSalesUnitQuantity: snapshot.defaultSalesUnitQuantity ?? "1",
    uomRoundingScale: snapshot.uomRoundingScale,
    uomRoundingMode: snapshot.uomRoundingMode,
    unitPriceEnabled: snapshot.unitPriceEnabled,
    unitPriceReferenceUnit: snapshot.unitPriceReferenceUnit ?? null,
    unitPriceBaseQuantity: snapshot.unitPriceBaseQuantity ?? null,
    defaultMediaId: snapshot.defaultMediaId ?? null,
    defaultMediaUrl: snapshot.defaultMediaUrl ?? null,
    weightValue: snapshot.weightValue ?? null,
    weightUnit: snapshot.weightUnit ?? null,
    dimensions: snapshot.dimensions ? cloneJson(snapshot.dimensions) : null,
    countryOfOriginCode: snapshot.countryOfOriginCode ?? null,
    pkwiuCode: snapshot.pkwiuCode ?? null,
    cnCode: snapshot.cnCode ?? null,
    hsCode: snapshot.hsCode ?? null,
    taxClassificationCode: snapshot.taxClassificationCode ?? null,
    gtuCodes: snapshot.gtuCodes ? [...snapshot.gtuCodes] : null,
    ageMin: snapshot.ageMin ?? null,
    isExciseGood: snapshot.isExciseGood ?? false,
    exciseCategory: snapshot.exciseCategory ?? null,
    requiresPrescription: snapshot.requiresPrescription ?? false,
    hazmatClass: snapshot.hazmatClass ?? null,
    unNumber: snapshot.unNumber ?? null,
    hazmatPackingGroup: snapshot.hazmatPackingGroup ?? null,
    containsLithiumBattery: snapshot.containsLithiumBattery ?? false,
    launchAt: snapshot.launchAt ? new Date(snapshot.launchAt) : null,
    endOfLifeAt: snapshot.endOfLifeAt ? new Date(snapshot.endOfLifeAt) : null,
    availableFrom: snapshot.availableFrom
      ? new Date(snapshot.availableFrom)
      : null,
    availableUntil: snapshot.availableUntil
      ? new Date(snapshot.availableUntil)
      : null,
    minOrderQty: snapshot.minOrderQty ?? null,
    maxOrderQty: snapshot.maxOrderQty ?? null,
    orderQtyIncrement: snapshot.orderQtyIncrement ?? null,
    requiresShipping: snapshot.requiresShipping ?? true,
    isQuoteOnly: snapshot.isQuoteOnly ?? false,
    seoTitle: snapshot.seoTitle ?? null,
    seoDescription: snapshot.seoDescription ?? null,
    canonicalUrl: snapshot.canonicalUrl ?? null,
    metadata: snapshot.metadata ? cloneJson(snapshot.metadata) : null,
    customFieldsetCode: snapshot.customFieldsetCode ?? null,
    isConfigurable: snapshot.isConfigurable,
    isActive: snapshot.isActive,
    createdAt: new Date(snapshot.createdAt),
    updatedAt: new Date(snapshot.updatedAt),
  };
}

function applyProductSnapshot(
  em: EntityManager,
  record: CatalogProduct,
  snapshot: ProductSnapshot,
): void {
  record.organizationId = snapshot.organizationId;
  record.tenantId = snapshot.tenantId;
  record.title = snapshot.title;
  record.subtitle = snapshot.subtitle ?? null;
  record.description = snapshot.description ?? null;
  record.sku = snapshot.sku ?? null;
  record.handle = snapshot.handle ?? null;
  record.taxRateId = snapshot.taxRateId ?? null;
  record.taxRate = snapshot.taxRate ?? null;
  record.productType = snapshot.productType;
  record.statusEntryId = snapshot.statusEntryId ?? null;
  record.primaryCurrencyCode = snapshot.primaryCurrencyCode ?? null;
  record.defaultUnit = snapshot.defaultUnit ?? null;
  record.defaultSalesUnit = snapshot.defaultSalesUnit ?? null;
  record.defaultSalesUnitQuantity = snapshot.defaultSalesUnitQuantity ?? "1";
  record.uomRoundingScale = snapshot.uomRoundingScale;
  record.uomRoundingMode = snapshot.uomRoundingMode;
  record.unitPriceEnabled = snapshot.unitPriceEnabled;
  record.unitPriceReferenceUnit = snapshot.unitPriceReferenceUnit ?? null;
  record.unitPriceBaseQuantity = snapshot.unitPriceBaseQuantity ?? null;
  record.defaultMediaId = snapshot.defaultMediaId ?? null;
  record.defaultMediaUrl = snapshot.defaultMediaUrl ?? null;
  record.weightValue = snapshot.weightValue ?? null;
  record.weightUnit = snapshot.weightUnit ?? null;
  record.dimensions = snapshot.dimensions
    ? cloneJson(snapshot.dimensions)
    : null;
  record.countryOfOriginCode = snapshot.countryOfOriginCode ?? null;
  record.pkwiuCode = snapshot.pkwiuCode ?? null;
  record.cnCode = snapshot.cnCode ?? null;
  record.hsCode = snapshot.hsCode ?? null;
  record.taxClassificationCode = snapshot.taxClassificationCode ?? null;
  record.gtuCodes = snapshot.gtuCodes ? [...snapshot.gtuCodes] : null;
  record.ageMin = snapshot.ageMin ?? null;
  record.isExciseGood = snapshot.isExciseGood ?? false;
  record.exciseCategory = snapshot.exciseCategory ?? null;
  record.requiresPrescription = snapshot.requiresPrescription ?? false;
  record.hazmatClass = snapshot.hazmatClass ?? null;
  record.unNumber = snapshot.unNumber ?? null;
  record.hazmatPackingGroup = snapshot.hazmatPackingGroup ?? null;
  record.containsLithiumBattery = snapshot.containsLithiumBattery ?? false;
  record.launchAt = snapshot.launchAt ? new Date(snapshot.launchAt) : null;
  record.endOfLifeAt = snapshot.endOfLifeAt
    ? new Date(snapshot.endOfLifeAt)
    : null;
  record.availableFrom = snapshot.availableFrom
    ? new Date(snapshot.availableFrom)
    : null;
  record.availableUntil = snapshot.availableUntil
    ? new Date(snapshot.availableUntil)
    : null;
  record.minOrderQty = snapshot.minOrderQty ?? null;
  record.maxOrderQty = snapshot.maxOrderQty ?? null;
  record.orderQtyIncrement = snapshot.orderQtyIncrement ?? null;
  record.requiresShipping = snapshot.requiresShipping ?? true;
  record.isQuoteOnly = snapshot.isQuoteOnly ?? false;
  record.seoTitle = snapshot.seoTitle ?? null;
  record.seoDescription = snapshot.seoDescription ?? null;
  record.canonicalUrl = snapshot.canonicalUrl ?? null;
  record.metadata = snapshot.metadata ? cloneJson(snapshot.metadata) : null;
  record.customFieldsetCode = snapshot.customFieldsetCode ?? null;
  record.optionSchemaTemplate = snapshot.optionSchemaId
    ? em.getReference(CatalogOptionSchemaTemplate, snapshot.optionSchemaId)
    : null;
  record.isConfigurable = snapshot.isConfigurable;
  record.isActive = snapshot.isActive;
  record.createdAt = new Date(snapshot.createdAt);
  record.updatedAt = new Date(snapshot.updatedAt);
}

/**
 * Output contracts for the product commands, consumed by the workflows context
 * ledger through `commandRegistry.outputSchemaOf`. Create and delete return the
 * product id and nothing else — create from `record.id`, delete from the
 * resolved input id. Update also returns the persisted `updatedAt`, so callers
 * can carry the optimistic-lock version forward without re-fetching the product.
 */
const productIdOutputSchema = z.object({ productId: z.string().uuid() });
const productUpdateOutputSchema = productIdOutputSchema.extend({
  updatedAt: z.string(),
  offers: offerChangesResultSchema.shape.offers.optional(),
  offerChangesProtocol: offerChangesResultSchema.shape.offerChangesProtocol.optional(),
});

const createProductCommand: CommandHandler<
  ProductCreateInput,
  { productId: string }
> = {
  id: "catalog.products.create",
  outputSchema: productIdOutputSchema,
  async execute(rawInput, ctx) {
    const { parsed, custom } = parseWithCustomFields(
      productCreateSchema,
      rawInput,
    );
    ensureTenantScope(ctx, parsed.tenantId);
    ensureOrganizationScope(ctx, parsed.organizationId);
    const em = (ctx.container.resolve("em") as EntityManager).fork();
    const { translate } = await resolveTranslations();
    const now = new Date();
    const { taxRateId, taxRate } = await resolveScopedTaxRate(
      em,
      parsed.taxRateId ?? null,
      parsed.taxRate,
      parsed.organizationId,
      parsed.tenantId,
    );
    const { schema: optionSchemaDefinition, metadata: sanitizedMetadata } =
      extractOptionSchemaInput(parsed);
    const measurements = extractMeasurementsFromMetadata(sanitizedMetadata);
    const dimensions =
      normalizeDimensionsInput(parsed.dimensions) ?? measurements.dimensions;
    const weightValue =
      parsed.weightValue !== undefined
        ? toNumericString(parsed.weightValue)
        : measurements.weightValue !== null
          ? toNumericString(measurements.weightValue)
          : null;
    const weightUnit =
      parsed.weightUnit !== undefined
        ? (parsed.weightUnit ?? null)
        : (measurements.weightUnit ?? null);
    const metadata = measurements.metadata
      ? cloneJson(measurements.metadata)
      : null;
    const unitPriceInput = resolveUnitPriceInput(parsed);
    const unitPriceEnabled = unitPriceInput.enabled ?? false;
    const resolvedUnits = await resolveProductUnitDefaults(em, {
      organizationId: parsed.organizationId,
      tenantId: parsed.tenantId,
      defaultUnit: parsed.defaultUnit ?? null,
      defaultSalesUnit: parsed.defaultSalesUnit ?? parsed.defaultUnit ?? null,
    });
    const productId = randomUUID();
    const record = em.create(CatalogProduct, {
      id: productId,
      organizationId: parsed.organizationId,
      tenantId: parsed.tenantId,
      title: parsed.title,
      subtitle: parsed.subtitle ?? null,
      description: parsed.description ?? null,
      sku: parsed.sku ?? null,
      handle: parsed.handle ?? null,
      taxRateId,
      taxRate,
      productType: parsed.productType ?? "simple",
      statusEntryId: parsed.statusEntryId ?? null,
      primaryCurrencyCode: parsed.primaryCurrencyCode ?? null,
      defaultUnit: resolvedUnits.defaultUnit,
      defaultSalesUnit:
        resolvedUnits.defaultSalesUnit ?? resolvedUnits.defaultUnit,
      defaultSalesUnitQuantity:
        toNumericString(parsed.defaultSalesUnitQuantity ?? 1) ?? "1",
      uomRoundingScale: parsed.uomRoundingScale ?? 4,
      uomRoundingMode: parsed.uomRoundingMode ?? "half_up",
      unitPriceEnabled,
      unitPriceReferenceUnit: unitPriceEnabled
        ? (unitPriceInput.referenceUnit ?? null)
        : null,
      unitPriceBaseQuantity: unitPriceEnabled
        ? (unitPriceInput.baseQuantity ?? null)
        : null,
      defaultMediaId: parsed.defaultMediaId ?? null,
      defaultMediaUrl: parsed.defaultMediaUrl ?? null,
      weightValue,
      weightUnit,
      dimensions,
      countryOfOriginCode: parsed.countryOfOriginCode ?? null,
      pkwiuCode: parsed.pkwiuCode ?? null,
      cnCode: parsed.cnCode ?? null,
      hsCode: parsed.hsCode ?? null,
      taxClassificationCode: parsed.taxClassificationCode ?? null,
      gtuCodes: parsed.gtuCodes ?? null,
      ageMin: parsed.ageMin ?? null,
      isExciseGood: parsed.isExciseGood ?? false,
      exciseCategory: parsed.exciseCategory ?? null,
      requiresPrescription: parsed.requiresPrescription ?? false,
      hazmatClass: parsed.hazmatClass ?? null,
      unNumber: parsed.unNumber ?? null,
      hazmatPackingGroup: parsed.hazmatPackingGroup ?? null,
      containsLithiumBattery: parsed.containsLithiumBattery ?? false,
      launchAt: parsed.launchAt ?? null,
      endOfLifeAt: parsed.endOfLifeAt ?? null,
      availableFrom: parsed.availableFrom ?? null,
      availableUntil: parsed.availableUntil ?? null,
      minOrderQty: parsed.minOrderQty ?? null,
      maxOrderQty: parsed.maxOrderQty ?? null,
      orderQtyIncrement: parsed.orderQtyIncrement ?? null,
      requiresShipping: parsed.requiresShipping ?? true,
      isQuoteOnly: parsed.isQuoteOnly ?? false,
      seoTitle: parsed.seoTitle ?? null,
      seoDescription: parsed.seoDescription ?? null,
      canonicalUrl: parsed.canonicalUrl ?? null,
      metadata,
      customFieldsetCode: parsed.customFieldsetCode ?? null,
      isConfigurable: parsed.isConfigurable ?? false,
      isActive: parsed.isActive ?? true,
      createdAt: now,
      updatedAt: now,
    });
    let optionSchemaTemplate: CatalogOptionSchemaTemplate | null = null;
    if (parsed.optionSchemaId) {
      optionSchemaTemplate = await requireOptionSchemaTemplate(
        em,
        parsed.optionSchemaId,
        { tenantId: parsed.tenantId, organizationId: parsed.organizationId },
        translate("catalog.errors.optionSchemaNotFound", "Option schema not found"),
      );
      ensureSameScope(
        optionSchemaTemplate,
        parsed.organizationId,
        parsed.tenantId,
      );
      record.optionSchemaTemplate = optionSchemaTemplate;
    } else if (optionSchemaDefinition) {
      optionSchemaTemplate = await assignOptionSchemaTemplate(
        em,
        em,
        record,
        optionSchemaDefinition,
        optionSchemaDefinition.name ?? parsed.title,
      );
    }
    em.persist(record);
    try {
      await withAtomicFlush(
        em,
        [
          () => em.flush(),
          () => syncOffers(em, record, parsed.offers),
          () => syncCategoryAssignments(em, record, parsed.categoryIds),
          () => syncProductTags(em, record, parsed.tags),
        ],
        { transaction: true },
      );
    } catch (error) {
      await rethrowProductUniqueConstraint(error);
    }
    const dataEngine = ctx.container.resolve("dataEngine") as DataEngine;
    await setCustomFieldsIfAny({
      dataEngine,
      entityId: E.catalog.catalog_product,
      recordId: record.id,
      organizationId: record.organizationId,
      tenantId: record.tenantId,
      values: custom,
    });
    await emitProductCrudChange({
      dataEngine,
      action: "created",
      product: record,
    });
    return { productId: record.id };
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve("em") as EntityManager).fork();
    return loadProductSnapshot(em, result.productId);
  },
  buildLog: async ({ result, snapshots }) => {
    const after = snapshots.after as ProductSnapshot | undefined;
    if (!after) return null;
    const { translate } = await resolveTranslations();
    return {
      actionLabel: translate(
        "catalog.audit.products.create",
        "Create catalog product",
      ),
      resourceKind: "catalog.product",
      resourceId: result.productId,
      tenantId: after.tenantId,
      organizationId: after.organizationId,
      snapshotAfter: after,
      payload: {
        undo: {
          after,
        } satisfies ProductUndoPayload,
      },
      context: { cacheAliases: [...PRODUCT_OFFER_CACHE_ALIASES] },
    };
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<ProductUndoPayload>(logEntry);
    const after = payload?.after;
    if (!after) return;
    const em = (ctx.container.resolve("em") as EntityManager).fork();
    const record = await findOneWithDecryption(em, CatalogProduct, { id: after.id });
    if (!record) return;
    ensureTenantScope(ctx, record.tenantId);
    ensureOrganizationScope(ctx, record.organizationId);
    em.remove(record);
    await em.flush();
    const dataEngine = ctx.container.resolve("dataEngine") as DataEngine;
    const resetValues = buildCustomFieldResetMap(
      undefined,
      after.custom ?? undefined,
    );
    if (Object.keys(resetValues).length) {
      await setCustomFieldsIfAny({
        dataEngine,
        entityId: E.catalog.catalog_product,
        recordId: after.id,
        organizationId: after.organizationId,
        tenantId: after.tenantId,
        values: resetValues,
      });
    }
    await emitProductCrudUndoChange({
      dataEngine,
      action: "deleted",
      product: record,
    });
  },
  redo: async ({ ctx, logEntry }) => {
    const after = resolveRedoSnapshot<ProductSnapshot>(logEntry);
    if (!after) {
      throw new CrudHttpError(400, {
        error: "[internal] redo snapshot unavailable for product create",
      });
    }
    const em = (ctx.container.resolve("em") as EntityManager).fork();
    const record = await restoreCreatedRow(
      em,
      CatalogProduct,
      after.id,
      () => productSeedFromSnapshot(after),
    );
    applyProductSnapshot(em, record, after);
    try {
      await withAtomicFlush(
        em,
        [
          () => em.flush(),
          () => restoreOffersFromSnapshot(em, record, after.offers, []),
          () => syncCategoryAssignments(em, record, after.categoryIds),
          () => syncProductTags(em, record, after.tags),
        ],
        { transaction: true },
      );
    } catch (error) {
      await rethrowProductUniqueConstraint(error);
    }
    const dataEngine = ctx.container.resolve("dataEngine") as DataEngine;
    if (after.custom && Object.keys(after.custom).length) {
      await setCustomFieldsIfAny({
        dataEngine,
        entityId: E.catalog.catalog_product,
        recordId: record.id,
        organizationId: record.organizationId,
        tenantId: record.tenantId,
        values: after.custom,
      });
    }
    await emitProductCrudChange({
      dataEngine,
      action: "created",
      product: record,
    });
    return { productId: record.id };
  },
};

type ProductUpdateResult = z.infer<typeof productUpdateOutputSchema>;

const replayedProductOffers = new WeakMap<ProductUpdateResult, OfferReplaySnapshots>();

const updateProductCommand = {
  id: "catalog.products.update",
  outputSchema: productUpdateOutputSchema,
  prepareSnapshotInsideTransaction: true,
  authorizeReplay({ operation, input, logEntry }) {
    if (operation === "redo") {
      const sourceInput = readStoredRedoInput(logEntry) ?? input;
      originalRedoOfferInputs.set(logEntry, {
        offers: cloneJson(sourceInput?.offers),
        offerChanges: cloneJson(sourceInput?.offerChanges),
      });
    }
  },
  async prepare(input, ctx) {
    const id = requireId(input, "Product id is required");
    const em = ctx.transactionalEm ?? ctx.container.resolve<EntityManager>("em");
    const snapshot = await loadProductSnapshot(em, id, commandScopeWhere(ctx));
    if (snapshot) {
      ensureTenantScope(ctx, snapshot.tenantId);
      ensureOrganizationScope(ctx, snapshot.organizationId);
    }
    return snapshot ? { before: snapshot } : {};
  },
  async execute(rawInput, ctx, redoLogEntry?: CommandUndoLogEntry) {
    const { parsed, custom } = parseWithCustomFields(
      productUpdateSchema,
      rawInput,
    );
    if (ctx.request?.method === "PUT") {
      const marker = ctx.request.headers.get(offerChangesHeader);
      if (marker !== (parsed.offerChanges === undefined ? null : offerChangesProtocol)) {
        throw new CrudHttpError(409, offerProtocolMismatch);
      }
    }
    const rawPayload =
      rawInput && typeof rawInput === "object"
        ? (rawInput as Record<string, unknown>)
        : null;
    const hasDefaultUnit = Boolean(
      rawPayload &&
      Object.prototype.hasOwnProperty.call(rawPayload, "defaultUnit"),
    );
    const hasDefaultSalesUnit = Boolean(
      rawPayload &&
      Object.prototype.hasOwnProperty.call(rawPayload, "defaultSalesUnit"),
    );
    const requestedDefaultUnit = hasDefaultUnit
      ? rawPayload?.defaultUnit
      : parsed.defaultUnit;
    const requestedDefaultSalesUnit = hasDefaultSalesUnit
      ? rawPayload?.defaultSalesUnit
      : parsed.defaultSalesUnit;
    const em = (ctx.container.resolve("em") as EntityManager).fork();
    const dataEngine = ctx.container.resolve<DataEngine>("dataEngine");
    const { translate } = await resolveTranslations();
<<<<<<< HEAD
    const record = await findOneWithDecryption(em, CatalogProduct, {
      id: parsed.id,
      deletedAt: null,
      ...commandScopeWhere(ctx),
    });
    if (!record)
      throw new CrudHttpError(404, {
        error: translate("catalog.errors.productNotFound", "Catalog product not found"),
      });
    const organizationId = parsed.organizationId ?? record.organizationId;
    const tenantId = parsed.tenantId ?? record.tenantId;
    ensureTenantScope(ctx, tenantId);
    ensureOrganizationScope(ctx, organizationId);
    ensureSameScope(record, organizationId, tenantId);
    const offerReplay = redoLogEntry
      ? resolveOfferReplay(redoLogEntry, record, parsed.offers)
      : null;
    // Re-validate range constraints against the merged record state: a partial
    // update may carry only one half of a (min, max) or (from, until) pair
    // while the other half is stored — payload-level zod cannot see it.
    const mergedRangeViolation = (() => {
      const minOrderQty =
        parsed.minOrderQty !== undefined
          ? (parsed.minOrderQty ?? null)
          : (record.minOrderQty ?? null);
      const maxOrderQty =
        parsed.maxOrderQty !== undefined
          ? (parsed.maxOrderQty ?? null)
          : (record.maxOrderQty ?? null);
      if (minOrderQty != null && maxOrderQty != null && maxOrderQty < minOrderQty) {
        return {
          field: "maxOrderQty",
          key: "catalog.products.validation.orderQtyRange",
          fallback: "Maximum order quantity cannot be lower than the minimum.",
        };
      }
      const launchAt =
        parsed.launchAt !== undefined
          ? (parsed.launchAt ?? null)
          : (record.launchAt ?? null);
      const endOfLifeAt =
        parsed.endOfLifeAt !== undefined
          ? (parsed.endOfLifeAt ?? null)
          : (record.endOfLifeAt ?? null);
      if (launchAt && endOfLifeAt && endOfLifeAt < launchAt) {
        return {
          field: "endOfLifeAt",
          key: "catalog.products.validation.lifecycleDateRange",
          fallback: "End of life cannot be before the launch date.",
        };
      }
      const availableFrom =
        parsed.availableFrom !== undefined
          ? (parsed.availableFrom ?? null)
          : (record.availableFrom ?? null);
      const availableUntil =
        parsed.availableUntil !== undefined
          ? (parsed.availableUntil ?? null)
          : (record.availableUntil ?? null);
      if (availableFrom && availableUntil && availableUntil < availableFrom) {
        return {
          field: "availableUntil",
          key: "catalog.products.validation.availabilityDateRange",
          fallback: "Available until cannot be before available from.",
        };
      }
      return null;
    })();
    if (mergedRangeViolation) {
      const message = translate(
        mergedRangeViolation.key,
        mergedRangeViolation.fallback,
      );
      throw new CrudHttpError(400, {
        error: message,
        fieldErrors: { [mergedRangeViolation.field]: message },
        details: [
          {
            path: [mergedRangeViolation.field],
            message,
            code: "invalid",
            origin: "validation",
          },
        ],
      });
    }
    const dataEngine = ctx.container.resolve("dataEngine") as DataEngine;
    const lookupEm = em.fork();
    const taxRateProvided =
      parsed.taxRateId !== undefined || parsed.taxRate !== undefined;
    const resolvedTaxRate = taxRateProvided
      ? await resolveScopedTaxRate(
          lookupEm,
          parsed.taxRateId ?? null,
          parsed.taxRate,
          organizationId,
          tenantId,
        )
      : null;
    record.organizationId = organizationId;
    record.tenantId = tenantId;

    if (parsed.title !== undefined) record.title = parsed.title;
    if (parsed.subtitle !== undefined)
      record.subtitle = parsed.subtitle ?? null;
    if (parsed.description !== undefined)
      record.description = parsed.description ?? null;
    if (parsed.sku !== undefined) record.sku = parsed.sku ?? null;
    if (parsed.handle !== undefined) record.handle = parsed.handle ?? null;
    if (taxRateProvided) {
      record.taxRateId = resolvedTaxRate?.taxRateId ?? null;
      record.taxRate = resolvedTaxRate?.taxRate ?? null;
    }
    if (parsed.productType !== undefined)
      record.productType = parsed.productType;
    if (parsed.statusEntryId !== undefined)
      record.statusEntryId = parsed.statusEntryId ?? null;
    if (parsed.primaryCurrencyCode !== undefined) {
      record.primaryCurrencyCode = parsed.primaryCurrencyCode ?? null;
    }
    const uomDefaultsTouched =
      hasDefaultUnit ||
      hasDefaultSalesUnit ||
      parsed.defaultUnit !== undefined ||
      parsed.defaultSalesUnit !== undefined ||
      parsed.organizationId !== undefined ||
      parsed.tenantId !== undefined;
    if (uomDefaultsTouched) {
      const resolvedUnits = await resolveProductUnitDefaults(lookupEm, {
        organizationId,
        tenantId,
        defaultUnit: hasDefaultUnit
          ? (requestedDefaultUnit as string | null | undefined)
          : parsed.defaultUnit !== undefined
            ? parsed.defaultUnit
            : record.defaultUnit,
        defaultSalesUnit: hasDefaultSalesUnit
          ? (requestedDefaultSalesUnit as string | null | undefined)
          : parsed.defaultSalesUnit !== undefined
            ? parsed.defaultSalesUnit
            : record.defaultSalesUnit,
      });
      await ensureBaseUnitCanBeRemoved(lookupEm, {
        productId: record.id,
        organizationId,
        tenantId,
        defaultUnit: resolvedUnits.defaultUnit,
        defaultSalesUnit: resolvedUnits.defaultSalesUnit,
      });
      record.defaultUnit = resolvedUnits.defaultUnit;
      record.defaultSalesUnit = resolvedUnits.defaultSalesUnit;
    }
    if (parsed.defaultSalesUnitQuantity !== undefined) {
      record.defaultSalesUnitQuantity =
        toNumericString(parsed.defaultSalesUnitQuantity) ?? "1";
    }
    if (parsed.uomRoundingScale !== undefined) {
      record.uomRoundingScale = parsed.uomRoundingScale;
    }
    if (parsed.uomRoundingMode !== undefined) {
      record.uomRoundingMode = parsed.uomRoundingMode;
    }
    const unitPriceInput = resolveUnitPriceInput(parsed);
    if (unitPriceInput.enabledProvided) {
      record.unitPriceEnabled = unitPriceInput.enabled ?? false;
      if (!record.unitPriceEnabled) {
        record.unitPriceReferenceUnit = null;
        record.unitPriceBaseQuantity = null;
      }
    }
    if (unitPriceInput.referenceProvided && record.unitPriceEnabled) {
      record.unitPriceReferenceUnit = unitPriceInput.referenceUnit ?? null;
    }
    if (unitPriceInput.baseProvided && record.unitPriceEnabled) {
      record.unitPriceBaseQuantity = unitPriceInput.baseQuantity ?? null;
    }
    if (parsed.defaultMediaId !== undefined) {
      record.defaultMediaId = parsed.defaultMediaId ?? null;
    }
    if (parsed.defaultMediaUrl !== undefined) {
      record.defaultMediaUrl = parsed.defaultMediaUrl ?? null;
    }
    const metadataProvided =
      rawInput &&
      typeof rawInput === "object" &&
      Object.prototype.hasOwnProperty.call(rawInput, "metadata");
    const { schema: optionSchemaDefinition, metadata: sanitizedMetadata } =
      extractOptionSchemaInput(parsed);
    const measurements = extractMeasurementsFromMetadata(sanitizedMetadata);
    const normalizedDimensions =
      parsed.dimensions !== undefined
        ? normalizeDimensionsInput(parsed.dimensions)
        : measurements.dimensions;
    const weightValueFromInput =
      parsed.weightValue === null
        ? null
        : parsed.weightValue !== undefined
          ? toNumericString(parsed.weightValue)
          : measurements.weightValue !== null
            ? toNumericString(measurements.weightValue)
            : null;
    const weightUnitFromInput =
      parsed.weightUnit !== undefined
        ? (parsed.weightUnit ?? null)
        : (measurements.weightUnit ?? null);
    const weightProvided =
      parsed.weightValue !== undefined ||
      parsed.weightUnit !== undefined ||
      measurements.weightValue !== null ||
      measurements.weightUnit !== null;
    if (normalizedDimensions !== null || parsed.dimensions !== undefined) {
      record.dimensions = normalizedDimensions
        ? cloneJson(normalizedDimensions)
        : null;
    }
    if (weightProvided) {
      record.weightValue = weightValueFromInput;
      record.weightUnit = weightUnitFromInput;
    }
    if (metadataProvided) {
      record.metadata = measurements.metadata
        ? cloneJson(measurements.metadata)
        : null;
    }
    if (parsed.optionSchemaId !== undefined) {
      if (!parsed.optionSchemaId) {
        record.optionSchemaTemplate = null;
      } else {
        const optionTemplate = await requireOptionSchemaTemplate(
          lookupEm,
          parsed.optionSchemaId,
          { tenantId, organizationId },
          translate("catalog.errors.optionSchemaNotFound", "Option schema not found"),
        );
        ensureSameScope(optionTemplate, organizationId, tenantId);
        record.optionSchemaTemplate = optionTemplate;
      }
    }
    if (optionSchemaDefinition) {
      await assignOptionSchemaTemplate(
        em,
        lookupEm,
        record,
        optionSchemaDefinition,
        optionSchemaDefinition.name ?? parsed.title ?? record.title,
      );
    }
    if (parsed.customFieldsetCode !== undefined) {
      record.customFieldsetCode = parsed.customFieldsetCode ?? null;
    }
    if (parsed.isConfigurable !== undefined)
      record.isConfigurable = parsed.isConfigurable;
    if (parsed.isActive !== undefined) record.isActive = parsed.isActive;
    if (parsed.countryOfOriginCode !== undefined)
      record.countryOfOriginCode = parsed.countryOfOriginCode ?? null;
    if (parsed.pkwiuCode !== undefined)
      record.pkwiuCode = parsed.pkwiuCode ?? null;
    if (parsed.cnCode !== undefined) record.cnCode = parsed.cnCode ?? null;
    if (parsed.hsCode !== undefined) record.hsCode = parsed.hsCode ?? null;
    if (parsed.taxClassificationCode !== undefined)
      record.taxClassificationCode = parsed.taxClassificationCode ?? null;
    if (parsed.gtuCodes !== undefined)
      record.gtuCodes = parsed.gtuCodes ?? null;
    if (parsed.ageMin !== undefined) record.ageMin = parsed.ageMin ?? null;
    if (parsed.isExciseGood !== undefined)
      record.isExciseGood = parsed.isExciseGood;
    if (parsed.exciseCategory !== undefined)
      record.exciseCategory = parsed.exciseCategory ?? null;
    if (parsed.requiresPrescription !== undefined)
      record.requiresPrescription = parsed.requiresPrescription;
    if (parsed.hazmatClass !== undefined)
      record.hazmatClass = parsed.hazmatClass ?? null;
    if (parsed.unNumber !== undefined)
      record.unNumber = parsed.unNumber ?? null;
    if (parsed.hazmatPackingGroup !== undefined)
      record.hazmatPackingGroup = parsed.hazmatPackingGroup ?? null;
    if (parsed.containsLithiumBattery !== undefined)
      record.containsLithiumBattery = parsed.containsLithiumBattery;
    if (parsed.launchAt !== undefined)
      record.launchAt = parsed.launchAt ?? null;
    if (parsed.endOfLifeAt !== undefined)
      record.endOfLifeAt = parsed.endOfLifeAt ?? null;
    if (parsed.availableFrom !== undefined)
      record.availableFrom = parsed.availableFrom ?? null;
    if (parsed.availableUntil !== undefined)
      record.availableUntil = parsed.availableUntil ?? null;
    if (parsed.minOrderQty !== undefined)
      record.minOrderQty = parsed.minOrderQty ?? null;
    if (parsed.maxOrderQty !== undefined)
      record.maxOrderQty = parsed.maxOrderQty ?? null;
    if (parsed.orderQtyIncrement !== undefined)
      record.orderQtyIncrement = parsed.orderQtyIncrement ?? null;
    if (parsed.requiresShipping !== undefined)
      record.requiresShipping = parsed.requiresShipping;
    if (parsed.isQuoteOnly !== undefined)
      record.isQuoteOnly = parsed.isQuoteOnly;
    if (parsed.seoTitle !== undefined)
      record.seoTitle = parsed.seoTitle ?? null;
    if (parsed.seoDescription !== undefined)
      record.seoDescription = parsed.seoDescription ?? null;
    if (parsed.canonicalUrl !== undefined)
      record.canonicalUrl = parsed.canonicalUrl ?? null;
    let replayedOffers: OfferReplaySnapshots | undefined;
    try {
      await withAtomicFlush(
        em,
        [
          () => em.flush(),
          () => {
            if (!offerReplay) return syncOffers(em, record, parsed.offers);
            return restoreOffersFromSnapshot(
              em,
              record,
              resolveRewrittenOfferSnapshots(record, offerReplay),
              offerReplay.before,
              (snapshots) => {
                replayedOffers = snapshots;
=======
    let record!: CatalogProduct;
    let offerPlan: OfferChangePlan | undefined;
    let offerReplay: OfferReplaySnapshots | null = null;
    let replayedOffers: OfferReplaySnapshots | undefined;
    let offerSnapshots: OfferChangesSnapshot[] | undefined;
    let offerTranslationsHandled = false;
    const offerEffects: OfferChangeEffect[] = [];
    await withAtomicFlush(em, [
      async () => {
        const locked = await findOneWithDecryption(em, CatalogProduct, {
          id: parsed.id,
          deletedAt: null,
          ...commandScopeWhere(ctx),
        }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true });
        const version = { resourceKind: "catalog.product", resourceId: parsed.id, request: ctx.request };
        if (!locked) {
          enforceRecordGoneIsConflict(version);
          throw new CrudHttpError(404, {
            error: translate("catalog.errors.productNotFound", "Catalog product not found"),
          });
        }
        record = locked;
        const organizationId = parsed.organizationId ?? record.organizationId;
        const tenantId = parsed.tenantId ?? record.tenantId;
        ensureTenantScope(ctx, tenantId);
        ensureOrganizationScope(ctx, organizationId);
        ensureSameScope(record, organizationId, tenantId);
        await enforceCommandOptimisticLockWithGuards(ctx.container, { ...version, current: record.updatedAt });
        offerReplay = redoLogEntry
          ? resolveOfferReplay(redoLogEntry, record, parsed.offers, parsed.offerChanges)
          : null;
        if (parsed.offerChanges && !offerReplay) {
          offerPlan = await planOfferChanges(em, record, parsed.offerChanges, ctx);
        }
        await ctx.beforeTransactionalWrite?.(em, rawInput);
        // Re-validate range constraints against the merged record state: a partial
        // update may carry only one half of a (min, max) or (from, until) pair
        // while the other half is stored — payload-level zod cannot see it.
        const mergedRangeViolation = (() => {
          const minOrderQty =
            parsed.minOrderQty !== undefined
              ? (parsed.minOrderQty ?? null)
              : (record.minOrderQty ?? null);
          const maxOrderQty =
            parsed.maxOrderQty !== undefined
              ? (parsed.maxOrderQty ?? null)
              : (record.maxOrderQty ?? null);
          if (minOrderQty != null && maxOrderQty != null && maxOrderQty < minOrderQty) {
            return {
              field: "maxOrderQty",
              key: "catalog.products.validation.orderQtyRange",
              fallback: "Maximum order quantity cannot be lower than the minimum.",
            };
          }
          const launchAt =
            parsed.launchAt !== undefined
              ? (parsed.launchAt ?? null)
              : (record.launchAt ?? null);
          const endOfLifeAt =
            parsed.endOfLifeAt !== undefined
              ? (parsed.endOfLifeAt ?? null)
              : (record.endOfLifeAt ?? null);
          if (launchAt && endOfLifeAt && endOfLifeAt < launchAt) {
            return {
              field: "endOfLifeAt",
              key: "catalog.products.validation.lifecycleDateRange",
              fallback: "End of life cannot be before the launch date.",
            };
          }
          const availableFrom =
            parsed.availableFrom !== undefined
              ? (parsed.availableFrom ?? null)
              : (record.availableFrom ?? null);
          const availableUntil =
            parsed.availableUntil !== undefined
              ? (parsed.availableUntil ?? null)
              : (record.availableUntil ?? null);
          if (availableFrom && availableUntil && availableUntil < availableFrom) {
            return {
              field: "availableUntil",
              key: "catalog.products.validation.availabilityDateRange",
              fallback: "Available until cannot be before available from.",
            };
          }
          return null;
        })();
        if (mergedRangeViolation) {
          const message = translate(
            mergedRangeViolation.key,
            mergedRangeViolation.fallback,
          );
          throw new CrudHttpError(400, {
            error: message,
            fieldErrors: { [mergedRangeViolation.field]: message },
            details: [
              {
                path: [mergedRangeViolation.field],
                message,
                code: "invalid",
                origin: "validation",
>>>>>>> 45c5a3df3c (fix(core,enterprise,wms): group 12 reworked security, concurrency, data-sync, catalog, and MFA fixes (#12786))
              },
            ],
          });
        }
        const lookupEm = em.fork();
        const taxRateProvided =
          parsed.taxRateId !== undefined || parsed.taxRate !== undefined;
        const resolvedTaxRate = taxRateProvided
          ? await resolveScopedTaxRate(
              lookupEm,
              resolveCatalogCommerceLookup(ctx.container),
              parsed.taxRateId ?? null,
              parsed.taxRate,
              organizationId,
              tenantId,
            )
          : null;
        record.organizationId = organizationId;
        record.tenantId = tenantId;

        if (parsed.title !== undefined) record.title = parsed.title;
        if (parsed.subtitle !== undefined)
          record.subtitle = parsed.subtitle ?? null;
        if (parsed.description !== undefined)
          record.description = parsed.description ?? null;
        if (parsed.sku !== undefined) record.sku = parsed.sku ?? null;
        if (parsed.handle !== undefined) record.handle = parsed.handle ?? null;
        if (taxRateProvided) {
          record.taxRateId = resolvedTaxRate?.taxRateId ?? null;
          record.taxRate = resolvedTaxRate?.taxRate ?? null;
        }
        if (parsed.productType !== undefined)
          record.productType = parsed.productType;
        if (parsed.statusEntryId !== undefined)
          record.statusEntryId = parsed.statusEntryId ?? null;
        if (parsed.primaryCurrencyCode !== undefined) {
          record.primaryCurrencyCode = parsed.primaryCurrencyCode ?? null;
        }
        const uomDefaultsTouched =
          hasDefaultUnit ||
          hasDefaultSalesUnit ||
          parsed.defaultUnit !== undefined ||
          parsed.defaultSalesUnit !== undefined ||
          parsed.organizationId !== undefined ||
          parsed.tenantId !== undefined;
        if (uomDefaultsTouched) {
          const resolvedUnits = await resolveProductUnitDefaults(lookupEm, {
            organizationId,
            tenantId,
            defaultUnit: hasDefaultUnit
              ? (requestedDefaultUnit as string | null | undefined)
              : parsed.defaultUnit !== undefined
                ? parsed.defaultUnit
                : record.defaultUnit,
            defaultSalesUnit: hasDefaultSalesUnit
              ? (requestedDefaultSalesUnit as string | null | undefined)
              : parsed.defaultSalesUnit !== undefined
                ? parsed.defaultSalesUnit
                : record.defaultSalesUnit,
          });
          await ensureBaseUnitCanBeRemoved(lookupEm, {
            productId: record.id,
            organizationId,
            tenantId,
            defaultUnit: resolvedUnits.defaultUnit,
            defaultSalesUnit: resolvedUnits.defaultSalesUnit,
          });
          record.defaultUnit = resolvedUnits.defaultUnit;
          record.defaultSalesUnit = resolvedUnits.defaultSalesUnit;
        }
        if (parsed.defaultSalesUnitQuantity !== undefined) {
          record.defaultSalesUnitQuantity =
            toNumericString(parsed.defaultSalesUnitQuantity) ?? "1";
        }
        if (parsed.uomRoundingScale !== undefined) {
          record.uomRoundingScale = parsed.uomRoundingScale;
        }
        if (parsed.uomRoundingMode !== undefined) {
          record.uomRoundingMode = parsed.uomRoundingMode;
        }
        const unitPriceInput = resolveUnitPriceInput(parsed);
        if (unitPriceInput.enabledProvided) {
          record.unitPriceEnabled = unitPriceInput.enabled ?? false;
          if (!record.unitPriceEnabled) {
            record.unitPriceReferenceUnit = null;
            record.unitPriceBaseQuantity = null;
          }
        }
        if (unitPriceInput.referenceProvided && record.unitPriceEnabled) {
          record.unitPriceReferenceUnit = unitPriceInput.referenceUnit ?? null;
        }
        if (unitPriceInput.baseProvided && record.unitPriceEnabled) {
          record.unitPriceBaseQuantity = unitPriceInput.baseQuantity ?? null;
        }
        if (parsed.defaultMediaId !== undefined) {
          record.defaultMediaId = parsed.defaultMediaId ?? null;
        }
        if (parsed.defaultMediaUrl !== undefined) {
          record.defaultMediaUrl = parsed.defaultMediaUrl ?? null;
        }
        const metadataProvided =
          rawInput &&
          typeof rawInput === "object" &&
          Object.prototype.hasOwnProperty.call(rawInput, "metadata");
        const { schema: optionSchemaDefinition, metadata: sanitizedMetadata } =
          extractOptionSchemaInput(parsed);
        const measurements = extractMeasurementsFromMetadata(sanitizedMetadata);
        const normalizedDimensions =
          parsed.dimensions !== undefined
            ? normalizeDimensionsInput(parsed.dimensions)
            : measurements.dimensions;
        const weightValueFromInput =
          parsed.weightValue === null
            ? null
            : parsed.weightValue !== undefined
              ? toNumericString(parsed.weightValue)
              : measurements.weightValue !== null
                ? toNumericString(measurements.weightValue)
                : null;
        const weightUnitFromInput =
          parsed.weightUnit !== undefined
            ? (parsed.weightUnit ?? null)
            : (measurements.weightUnit ?? null);
        const weightProvided =
          parsed.weightValue !== undefined ||
          parsed.weightUnit !== undefined ||
          measurements.weightValue !== null ||
          measurements.weightUnit !== null;
        if (normalizedDimensions !== null || parsed.dimensions !== undefined) {
          record.dimensions = normalizedDimensions
            ? cloneJson(normalizedDimensions)
            : null;
        }
        if (weightProvided) {
          record.weightValue = weightValueFromInput;
          record.weightUnit = weightUnitFromInput;
        }
        if (metadataProvided) {
          record.metadata = measurements.metadata
            ? cloneJson(measurements.metadata)
            : null;
        }
        if (parsed.optionSchemaId !== undefined) {
          if (!parsed.optionSchemaId) {
            record.optionSchemaTemplate = null;
          } else {
            const optionTemplate = await requireOptionSchemaTemplate(
              lookupEm,
              parsed.optionSchemaId,
              { tenantId, organizationId },
              translate("catalog.errors.optionSchemaNotFound", "Option schema not found"),
            );
<<<<<<< HEAD
          },
          () => syncCategoryAssignments(em, record, parsed.categoryIds),
          () => syncProductTags(em, record, parsed.tags),
        ],
        { transaction: true },
      );
    } catch (error) {
=======
            ensureSameScope(optionTemplate, organizationId, tenantId);
            record.optionSchemaTemplate = optionTemplate;
          }
        }
        if (optionSchemaDefinition) {
          await assignOptionSchemaTemplate(
            em,
            lookupEm,
            record,
            optionSchemaDefinition,
            optionSchemaDefinition.name ?? parsed.title ?? record.title,
          );
        }
        if (parsed.customFieldsetCode !== undefined) {
          record.customFieldsetCode = parsed.customFieldsetCode ?? null;
        }
        if (parsed.isConfigurable !== undefined)
          record.isConfigurable = parsed.isConfigurable;
        if (parsed.isActive !== undefined) record.isActive = parsed.isActive;
        if (parsed.countryOfOriginCode !== undefined)
          record.countryOfOriginCode = parsed.countryOfOriginCode ?? null;
        if (parsed.pkwiuCode !== undefined)
          record.pkwiuCode = parsed.pkwiuCode ?? null;
        if (parsed.cnCode !== undefined) record.cnCode = parsed.cnCode ?? null;
        if (parsed.hsCode !== undefined) record.hsCode = parsed.hsCode ?? null;
        if (parsed.taxClassificationCode !== undefined)
          record.taxClassificationCode = parsed.taxClassificationCode ?? null;
        if (parsed.gtuCodes !== undefined)
          record.gtuCodes = parsed.gtuCodes ?? null;
        if (parsed.ageMin !== undefined) record.ageMin = parsed.ageMin ?? null;
        if (parsed.isExciseGood !== undefined)
          record.isExciseGood = parsed.isExciseGood;
        if (parsed.exciseCategory !== undefined)
          record.exciseCategory = parsed.exciseCategory ?? null;
        if (parsed.requiresPrescription !== undefined)
          record.requiresPrescription = parsed.requiresPrescription;
        if (parsed.hazmatClass !== undefined)
          record.hazmatClass = parsed.hazmatClass ?? null;
        if (parsed.unNumber !== undefined)
          record.unNumber = parsed.unNumber ?? null;
        if (parsed.hazmatPackingGroup !== undefined)
          record.hazmatPackingGroup = parsed.hazmatPackingGroup ?? null;
        if (parsed.containsLithiumBattery !== undefined)
          record.containsLithiumBattery = parsed.containsLithiumBattery;
        if (parsed.launchAt !== undefined)
          record.launchAt = parsed.launchAt ?? null;
        if (parsed.endOfLifeAt !== undefined)
          record.endOfLifeAt = parsed.endOfLifeAt ?? null;
        if (parsed.availableFrom !== undefined)
          record.availableFrom = parsed.availableFrom ?? null;
        if (parsed.availableUntil !== undefined)
          record.availableUntil = parsed.availableUntil ?? null;
        if (parsed.minOrderQty !== undefined)
          record.minOrderQty = parsed.minOrderQty ?? null;
        if (parsed.maxOrderQty !== undefined)
          record.maxOrderQty = parsed.maxOrderQty ?? null;
        if (parsed.orderQtyIncrement !== undefined)
          record.orderQtyIncrement = parsed.orderQtyIncrement ?? null;
        if (parsed.requiresShipping !== undefined)
          record.requiresShipping = parsed.requiresShipping;
        if (parsed.isQuoteOnly !== undefined)
          record.isQuoteOnly = parsed.isQuoteOnly;
        if (parsed.omnibusExempt !== undefined)
          record.omnibusExempt = parsed.omnibusExempt ?? false;
        if (parsed.firstListedAt !== undefined)
          record.firstListedAt = parsed.firstListedAt ?? null;
        if (parsed.seoTitle !== undefined)
          record.seoTitle = parsed.seoTitle ?? null;
        if (parsed.seoDescription !== undefined)
          record.seoDescription = parsed.seoDescription ?? null;
        if (parsed.canonicalUrl !== undefined)
          record.canonicalUrl = parsed.canonicalUrl ?? null;
        if (parsed.offerChanges) record.updatedAt = nextCatalogVersion(record.updatedAt);
      },
      () => em.flush(),
      async () => {
        if (offerReplay) {
          await restoreOffersFromSnapshot(em, record, offerReplay.after, offerReplay.before, (snapshots) => {
            replayedOffers = snapshots;
          }, offerEffects);
        } else if (offerPlan) {
          offerTranslationsHandled = await applyOfferChanges(em, record, offerPlan);
        } else {
          await syncOffers(em, record, parsed.offers);
        }
      },
      () => syncCategoryAssignments(em, record, parsed.categoryIds),
      () => syncProductTags(em, record, parsed.tags),
      ...(Object.keys(custom).length
        ? [
            () =>
              setCustomFieldsIfAny({
                dataEngine,
                entityId: E.catalog.catalog_product,
                recordId: record.id,
                organizationId: record.organizationId,
                tenantId: record.tenantId,
                values: custom,
                transactionalEm: em,
                notify: false,
              }),
          ]
        : []),
      async () => {
        if (!parsed.offerChanges) return;
        const scope = offerProductScope(record);
        const offers = await findWithDecryption(em, CatalogOffer, { ...scope, deletedAt: null }, {
          orderBy: { createdAt: "asc", id: "asc" },
          refresh: true,
        }, scope);
        offerSnapshots = offers.map(snapshotVersionedOffer);
      },
    ], { transaction: true, label: "catalog.products.update" }).catch(async (error: unknown) => {
      if (isDuplicateOfferChannel(error)) await duplicateOfferChannel();
>>>>>>> 45c5a3df3c (fix(core,enterprise,wms): group 12 reworked security, concurrency, data-sync, catalog, and MFA fixes (#12786))
      await rethrowProductUniqueConstraint(error);
    });
    if (offerPlan) {
      for (const { record: removed, custom: removedCustom, afterSuccess } of offerPlan.deletes) {
        offerEffects.push({
          id: removed.id, action: "deleted", custom: buildCustomFieldResetMap(removedCustom, undefined),
          afterSuccess, translationsHandled: offerTranslationsHandled,
        });
      }
      for (const entry of offerPlan.upserts) {
        offerEffects.push({ id: entry.id, action: entry.record ? "updated" : "created", custom: entry.custom, afterSuccess: entry.afterSuccess });
      }
    }
<<<<<<< HEAD
    if (custom && Object.keys(custom).length) {
      await setCustomFieldsIfAny({
        dataEngine,
        entityId: E.catalog.catalog_product,
        recordId: record.id,
        organizationId: record.organizationId,
        tenantId: record.tenantId,
        values: custom,
      });
    }
=======
    await commitOfferEffects(ctx, dataEngine, offerProductScope(record), offerEffects);
>>>>>>> 45c5a3df3c (fix(core,enterprise,wms): group 12 reworked security, concurrency, data-sync, catalog, and MFA fixes (#12786))
    await emitProductCrudChange({
      dataEngine,
      action: "updated",
      product: record,
    });
    const result: ProductUpdateResult = {
      productId: record.id,
      updatedAt: record.updatedAt.toISOString(),
      ...(offerSnapshots && { offerChangesProtocol, offers: offerSnapshots }),
    };
    if (offerPlan && offerSnapshots) {
      const upsertedIds = new Set(offerPlan.upserts.map((entry) => entry.id));
      const customFields = await snapshotOfferCustomFields(em, [...upsertedIds], offerProductScope(record));
      const after = offerSnapshots
        .filter((snapshot) => upsertedIds.has(snapshot.id))
        .map((snapshot) => ({ ...snapshot, custom: customFields.get(snapshot.id) ?? {} }));
      replayedProductOffers.set(result, { before: [...offerPlan.snapshots.values()], after });
    } else if (redoLogEntry) {
      replayedProductOffers.set(result, replayedOffers ?? { before: [], after: [] });
    }
    return result;
  },
  redo: async ({ input, ctx, logEntry }): Promise<ProductUpdateResult> =>
    updateProductCommand.execute(input, ctx, logEntry),
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve("em") as EntityManager).fork();
    return loadProductSnapshot(em, result.productId);
  },
  buildLog: async ({ snapshots, result }) => {
    const before = snapshots.before as ProductSnapshot | undefined;
    const after = snapshots.after as ProductSnapshot | undefined;
    if (!before || !after) return null;
    const replayedOffers = replayedProductOffers.get(result);
    const publicOffers = result?.offerChangesProtocol && replayedOffers && {
      before: replayedOffers.before.map(({ translations: _translations, ...offer }) => offer),
      after: replayedOffers.after.map(({ translations: _translations, ...offer }) => offer),
    };
    const { translate } = await resolveTranslations();
    // buildChanges compares with strict !== — array fields need a serialized
    // comparison or every update would emit a phantom gtuCodes diff.
    const beforeGtuCodes = (before.gtuCodes ?? []).join(",");
    const afterGtuCodes = (after.gtuCodes ?? []).join(",");
    const gtuCodesChange =
      beforeGtuCodes !== afterGtuCodes
        ? {
            gtuCodes: {
              from: before.gtuCodes ?? null,
              to: after.gtuCodes ?? null,
            },
          }
        : null;
    return {
      actionLabel: translate(
        "catalog.audit.products.update",
        "Update catalog product",
      ),
      resourceKind: "catalog.product",
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      changes: {
        ...buildChanges(before, after, [
        "title",
        "sku",
        "productType",
        "defaultUnit",
        "defaultSalesUnit",
        "defaultSalesUnitQuantity",
        "uomRoundingScale",
        "uomRoundingMode",
        "unitPriceEnabled",
        "unitPriceReferenceUnit",
        "unitPriceBaseQuantity",
        "isActive",
        "countryOfOriginCode",
        "pkwiuCode",
        "cnCode",
        "hsCode",
        "taxClassificationCode",
        "ageMin",
        "isExciseGood",
        "exciseCategory",
        "requiresPrescription",
        "hazmatClass",
        "unNumber",
        "hazmatPackingGroup",
        "containsLithiumBattery",
        "launchAt",
        "endOfLifeAt",
        "availableFrom",
        "availableUntil",
        "minOrderQty",
        "maxOrderQty",
        "orderQtyIncrement",
        "requiresShipping",
        "isQuoteOnly",
        "seoTitle",
        "seoDescription",
        "canonicalUrl",
        ]),
        ...gtuCodesChange,
        ...(publicOffers && {
          offers: { from: publicOffers.before, to: publicOffers.after },
        }),
      },
      snapshotBefore: publicOffers ? { ...before, offers: publicOffers.before } : before,
      snapshotAfter: publicOffers ? { ...after, offers: publicOffers.after } : after,
      payload: {
        undo: {
          before: replayedOffers ? { ...before, offers: replayedOffers.before } : before,
          after: replayedOffers ? { ...after, offers: replayedOffers.after } : after,
        } satisfies ProductUndoPayload,
      },
      context: { cacheAliases: [...PRODUCT_OFFER_CACHE_ALIASES] },
    };
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<ProductUndoPayload>(logEntry);
    const before = payload?.before;
    if (!before) return;
    const em = (ctx.container.resolve("em") as EntityManager).fork();
    ensureTenantScope(ctx, before.tenantId);
    ensureOrganizationScope(ctx, before.organizationId);
    let record = await findOneWithDecryption(em, CatalogProduct, {
      id: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
    });
    if (!record) {
      record = em.create(CatalogProduct, {
        id: before.id,
        organizationId: before.organizationId,
        tenantId: before.tenantId,
        title: before.title,
        subtitle: before.subtitle ?? null,
        description: before.description ?? null,
        sku: before.sku ?? null,
        handle: before.handle ?? null,
        taxRateId: before.taxRateId ?? null,
        taxRate: before.taxRate ?? null,
        statusEntryId: before.statusEntryId ?? null,
        primaryCurrencyCode: before.primaryCurrencyCode ?? null,
        defaultUnit: before.defaultUnit ?? null,
        defaultSalesUnit: before.defaultSalesUnit ?? null,
        defaultSalesUnitQuantity: before.defaultSalesUnitQuantity ?? "1",
        uomRoundingScale: before.uomRoundingScale,
        uomRoundingMode: before.uomRoundingMode,
        unitPriceEnabled: before.unitPriceEnabled,
        unitPriceReferenceUnit: before.unitPriceReferenceUnit ?? null,
        unitPriceBaseQuantity: before.unitPriceBaseQuantity ?? null,
        weightValue: before.weightValue ?? null,
        weightUnit: before.weightUnit ?? null,
        dimensions: before.dimensions ? cloneJson(before.dimensions) : null,
        metadata: before.metadata ? cloneJson(before.metadata) : null,
        customFieldsetCode: before.customFieldsetCode ?? null,
        optionSchemaTemplate: before.optionSchemaId
          ? em.getReference(CatalogOptionSchemaTemplate, before.optionSchemaId)
          : null,
        productType: before.productType ?? "simple",
        isConfigurable: before.isConfigurable,
        isActive: before.isActive,
        createdAt: new Date(before.createdAt),
        updatedAt: new Date(before.updatedAt),
      });
      em.persist(record);
    }
    applyProductSnapshot(em, record, before);
    const offerEffects: OfferChangeEffect[] = [];
    await withAtomicFlush(
      em,
      [
        () => em.flush(),
        () => restoreOffersFromSnapshot(em, record, before.offers, payload?.after?.offers, undefined, offerEffects),
        () => syncCategoryAssignments(em, record, before.categoryIds),
        () => syncProductTags(em, record, before.tags),
      ],
      { transaction: true },
    );
    const dataEngine = ctx.container.resolve("dataEngine") as DataEngine;
    await commitOfferEffects(ctx, dataEngine, offerProductScope(record), offerEffects);
    const resetValues = buildCustomFieldResetMap(
      before.custom ?? undefined,
      payload?.after?.custom ?? undefined,
    );
    if (Object.keys(resetValues).length) {
      await setCustomFieldsIfAny({
        dataEngine,
        entityId: E.catalog.catalog_product,
        recordId: before.id,
        organizationId: before.organizationId,
        tenantId: before.tenantId,
        values: resetValues,
      });
    }
    await emitProductCrudUndoChange({
      dataEngine,
      action: "updated",
      product: record,
    });
  },
} satisfies CommandHandler<ProductUpdateInput, ProductUpdateResult>;

const deleteProductCommand: CommandHandler<
  { body?: Record<string, unknown>; query?: Record<string, unknown> },
  { productId: string }
> = {
  id: "catalog.products.delete",
  outputSchema: productIdOutputSchema,
  async prepare(input, ctx) {
    const id = requireId(input, "Product id is required");
    const em = ctx.container.resolve("em") as EntityManager;
    const snapshot = await loadProductSnapshot(em, id, commandScopeWhere(ctx));
    if (!snapshot) return {};
    ensureTenantScope(ctx, snapshot.tenantId);
    ensureOrganizationScope(ctx, snapshot.organizationId);
    const snapshots: ProductDeleteSnapshots = {
      before: snapshot,
      children: await captureProductDeleteChildren(em.fork(), snapshot),
    };
    return snapshots;
  },
  async execute(input, ctx) {
    const id = requireId(input, "Product id is required");
    const em = (ctx.container.resolve("em") as EntityManager).fork();
    const record = await findOneWithDecryption(
      em,
      CatalogProduct,
      { id, ...commandScopeWhere(ctx) },
      { populate: ["optionSchemaTemplate"] },
    );
    if (!record) {
      const { translate } = await resolveTranslations();
      throw new CrudHttpError(404, {
        error: translate(
          "catalog.products.errors.notFound",
          "Catalog product not found",
        ),
      });
    }
    const baseEm = ctx.container.resolve("em") as EntityManager;
    const snapshot = await loadProductSnapshot(baseEm, id);
    ensureTenantScope(ctx, record.tenantId);
    ensureOrganizationScope(ctx, record.organizationId);
    const dataEngine = ctx.container.resolve("dataEngine") as DataEngine;
    const { variants, cleanupEntries } = await collectProductVariantCleanup(
      em,
      record,
    );
    const deletedPrices = await loadProductPricesForHistory(
      em,
      record,
      variants,
    );
    await withAtomicFlush(
      em,
      [
        () => removeProductVariants(em, variants),
        async () => {
          await em.nativeDelete(CatalogProductPrice, { product: record.id });
        },
        async () => {
          const templateToRemove = await resolveOptionSchemaTemplateForRemoval(
            em,
            record,
          );
          if (templateToRemove) {
            record.optionSchemaTemplate = null;
            em.remove(templateToRemove);
          }
        },
        () => {
          em.remove(record);
        },
      ],
      { transaction: true },
    );
    await capturePriceHistoryEntries(em, deletedPrices, "delete", {
      cache: resolveOmnibusCache(ctx.container),
    });
    await emitProductVariantCleanupSideEffects({
      dataEngine,
      ctx,
      cleanupEntries,
    });
    if (snapshot?.custom && Object.keys(snapshot.custom).length) {
      const resetValues = buildCustomFieldResetMap(snapshot.custom, undefined);
      if (Object.keys(resetValues).length) {
        await setCustomFieldsIfAny({
          dataEngine,
          entityId: E.catalog.catalog_product,
          recordId: id,
          organizationId: record.organizationId,
          tenantId: record.tenantId,
          values: resetValues,
        });
      }
    }
    await emitProductCrudChange({
      dataEngine,
      action: "deleted",
      product: record,
    });
    return { productId: id };
  },
  buildLog: async ({ snapshots }) => {
    const before = snapshots.before as ProductSnapshot | undefined;
    if (!before) return null;
    const { translate } = await resolveTranslations();
    return {
      actionLabel: translate(
        "catalog.audit.products.delete",
        "Delete catalog product",
      ),
      resourceKind: "catalog.product",
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      payload: {
        undo: {
          before,
          children: (snapshots as ProductDeleteSnapshots).children ?? null,
        } satisfies ProductUndoPayload,
      },
      context: { cacheAliases: [...PRODUCT_DELETE_CACHE_ALIASES] },
    };
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<ProductUndoPayload>(logEntry);
    const before = payload?.before;
    if (!before) return;
    ensureTenantScope(ctx, before.tenantId);
    ensureOrganizationScope(ctx, before.organizationId);
    const em = (ctx.container.resolve("em") as EntityManager).fork();
    const children = payload?.children ?? null;
    const owner: ProductDeleteOwner = {
      id: before.id,
      organizationId: before.organizationId,
      tenantId: before.tenantId,
      optionSchemaId: before.optionSchemaId ?? null,
      offerIds: (before.offers ?? []).map((offer) => offer.id),
    };
    let record = await findOneWithDecryption(em, CatalogProduct, { id: before.id });
    const childrenPlan = await planProductDeleteChildrenRestore(
      em,
      owner,
      children,
    );
    restoreProductOptionSchemaTemplate(em, owner, childrenPlan);
    if (!record) {
      record = em.create(CatalogProduct, {
        id: before.id,
        organizationId: before.organizationId,
        tenantId: before.tenantId,
        title: before.title,
        subtitle: before.subtitle ?? null,
        description: before.description ?? null,
        sku: before.sku ?? null,
        handle: before.handle ?? null,
        taxRateId: before.taxRateId ?? null,
        taxRate: before.taxRate ?? null,
        statusEntryId: before.statusEntryId ?? null,
        primaryCurrencyCode: before.primaryCurrencyCode ?? null,
        defaultUnit: before.defaultUnit ?? null,
        defaultSalesUnit: before.defaultSalesUnit ?? null,
        defaultSalesUnitQuantity: before.defaultSalesUnitQuantity ?? "1",
        uomRoundingScale: before.uomRoundingScale,
        uomRoundingMode: before.uomRoundingMode,
        unitPriceEnabled: before.unitPriceEnabled,
        unitPriceReferenceUnit: before.unitPriceReferenceUnit ?? null,
        unitPriceBaseQuantity: before.unitPriceBaseQuantity ?? null,
        weightValue: before.weightValue ?? null,
        weightUnit: before.weightUnit ?? null,
        dimensions: before.dimensions ? cloneJson(before.dimensions) : null,
        metadata: before.metadata ? cloneJson(before.metadata) : null,
        customFieldsetCode: before.customFieldsetCode ?? null,
        optionSchemaTemplate: before.optionSchemaId
          ? em.getReference(CatalogOptionSchemaTemplate, before.optionSchemaId)
          : null,
        productType: before.productType ?? "simple",
        isConfigurable: before.isConfigurable,
        isActive: before.isActive,
        createdAt: new Date(before.createdAt),
        updatedAt: new Date(before.updatedAt),
      });
      em.persist(record);
    }
    applyProductSnapshot(em, record, before);
    try {
      await withAtomicFlush(
        em,
        [
          () => em.flush(),
          () => restoreOffersFromSnapshot(em, record, before.offers, []),
          () => syncCategoryAssignments(em, record, before.categoryIds),
          () => syncProductTags(em, record, before.tags),
          ...buildProductDeleteChildrenRestorePhases(em, owner, childrenPlan),
        ],
        { transaction: true },
      );
    } catch (error) {
      await rethrowProductUniqueConstraint(error);
    }
    const restoredPrices = await loadRestoredPricesForHistory(
      em,
      owner,
      (childrenPlan?.prices ?? []).map((price) => price.id),
    );
    await capturePriceHistoryEntries(em, restoredPrices, "undo", {
      metadata: { undoneCommand: "catalog.products.delete" },
      cache: resolveOmnibusCache(ctx.container),
    });
    const dataEngine = ctx.container.resolve("dataEngine") as DataEngine;
    if (before.custom && Object.keys(before.custom).length) {
      await setCustomFieldsIfAny({
        dataEngine,
        entityId: E.catalog.catalog_product,
        recordId: before.id,
        organizationId: before.organizationId,
        tenantId: before.tenantId,
        values: before.custom,
      });
    }
    await emitProductDeleteChildrenRestoreSideEffects({
      ctx,
      dataEngine,
      owner,
      children,
      plan: childrenPlan,
    });
    await emitProductCrudUndoChange({
      dataEngine,
      action: "created",
      product: record,
    });
  },
};

registerCommand(createProductCommand);
registerCommand(updateProductCommand);
registerCommand(deleteProductCommand);

function resolveProductUniqueConstraint(
  error: unknown,
): "handle" | "sku" | null {
  if (!(error instanceof UniqueConstraintViolationException)) return null;
  const constraint = getErrorConstraint(error);
  if (constraint === "catalog_products_handle_scope_unique") return "handle";
  if (constraint === "catalog_products_sku_scope_unique") return "sku";
  const message = getErrorMessage(error).toLowerCase();
  if (
    message.includes("catalog_products_handle_scope_unique") ||
    message.includes(" handle")
  ) {
    return "handle";
  }
  if (
    message.includes("catalog_products_sku_scope_unique") ||
    message.includes(" sku")
  ) {
    return "sku";
  }
  return null;
}

async function rethrowProductUniqueConstraint(error: unknown): Promise<never> {
  const target = resolveProductUniqueConstraint(error);
  if (target === "handle") await throwDuplicateHandleError();
  if (target === "sku") await throwDuplicateSkuError();
  throw error;
}

async function throwDuplicateHandleError(): Promise<never> {
  const { translate } = await resolveTranslations();
  const message = translate(
    "catalog.products.errors.handleExists",
    "Handle already in use.",
  );
  throw new CrudHttpError(400, {
    error: message,
    fieldErrors: { handle: message },
    details: [
      { path: ["handle"], message, code: "duplicate", origin: "validation" },
    ],
  });
}

async function throwDuplicateSkuError(): Promise<never> {
  const { translate } = await resolveTranslations();
  const message = translate(
    "catalog.products.errors.skuExists",
    "SKU already in use.",
  );
  throw new CrudHttpError(400, {
    error: message,
    fieldErrors: { sku: message },
    details: [
      { path: ["sku"], message, code: "duplicate", origin: "validation" },
    ],
  });
}
