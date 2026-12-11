import { z } from "zod";
import type { EntityManager, FilterQuery } from "@mikro-orm/postgresql";
import { makeCrudRoute, type CrudCtx } from "@open-mercato/shared/lib/crud/factory";
import { CrudHttpError } from "@open-mercato/shared/lib/crud/errors";
import {
  buildCustomFieldFiltersFromQuery,
  extractAllCustomFieldEntries,
} from "@open-mercato/shared/lib/crud/custom-fields";
import { resolveTranslations } from "@open-mercato/shared/lib/i18n/server";
import {
  CatalogPriceKind,
  CatalogProduct,
  CatalogProductPrice,
  CatalogProductUnitConversion,
  CatalogProductVariant,
} from "../../data/entities";
import { priceCreateSchema, priceUpdateSchema } from "../../data/validators";
import { parseScopedCommandInput, resolveCrudRecordId } from "../utils";
import { sanitizeSearchTerm } from "../helpers";
import { withExactAmounts } from "@open-mercato/shared/lib/decimal";
import { buildScopedWhere } from "@open-mercato/shared/lib/api/crud";
import { escapeLikePattern } from "@open-mercato/shared/lib/db/escapeLikePattern";
import { E } from "#generated/entities.ids.generated";
import * as FP from "#generated/entities/catalog_product_price";
import {
  createCatalogCrudOpenApi,
  createPagedListResponseSchema,
  defaultOkResponseSchema,
} from "../openapi";
import { toUnitLookupKey } from "../../lib/unitCodes";
import {
  findWithDecryption,
  findOneWithDecryption,
} from "@open-mercato/shared/lib/encryption/find";
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('catalog')

const rawBodySchema = z.object({}).passthrough();

const listSchema = z
  .object({
    page: z.coerce.number().min(1).default(1),
    pageSize: z.coerce.number().min(1).max(100).default(50),
    search: z.string().optional(),
    productId: z.string().uuid().optional(),
    variantId: z.string().uuid().optional(),
    offerId: z.string().uuid().optional(),
    channelId: z.string().uuid().optional(),
    currencyCode: z.string().optional(),
    priceKindId: z.string().uuid().optional(),
    kind: z.string().optional(),
    userId: z.string().uuid().optional(),
    userGroupId: z.string().uuid().optional(),
    customerId: z.string().uuid().optional(),
    customerGroupId: z.string().uuid().optional(),
    quantity: z.coerce.number().min(1).max(100000).optional(),
    quantityUnit: z.string().trim().max(50).optional(),
    withDeleted: z.coerce.boolean().optional(),
    sortField: z.string().optional(),
    sortDir: z.enum(["asc", "desc"]).optional(),
  })
  .passthrough();

type PriceQuery = z.infer<typeof listSchema>;

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ["catalog.products.view"] },
  POST: { requireAuth: true, requireFeatures: ["catalog.pricing.manage"] },
  PUT: { requireAuth: true, requireFeatures: ["catalog.pricing.manage"] },
  DELETE: { requireAuth: true, requireFeatures: ["catalog.pricing.manage"] },
};

export const metadata = routeMetadata;

async function resolveNormalizedQuantityForFilter(params: {
  em: EntityManager;
  organizationId: string | null;
  tenantId: string | null;
  productId?: string;
  variantId?: string;
  quantity: number;
  quantityUnit?: string;
}): Promise<number> {
  const quantity = params.quantity;
  const quantityUnitKey = toUnitLookupKey(params.quantityUnit);
  if ((!params.productId && !params.variantId) || !quantityUnitKey)
    return quantity;
  if (!params.organizationId || !params.tenantId) return quantity;
  let targetProductId = params.productId;
  if (!targetProductId && params.variantId) {
    const variant = await findOneWithDecryption(
      params.em,
      CatalogProductVariant,
      {
        id: params.variantId,
        organizationId: params.organizationId,
        tenantId: params.tenantId,
        deletedAt: null,
      },
      { fields: ["id", "product"] },
    );
    if (variant) {
      targetProductId =
        typeof variant.product === "string"
          ? variant.product
          : (variant.product?.id ?? null);
    }
  }
  if (!targetProductId) return quantity;
  const product = await findOneWithDecryption(
    params.em,
    CatalogProduct,
    {
      id: targetProductId,
      organizationId: params.organizationId,
      tenantId: params.tenantId,
      deletedAt: null,
    },
    { fields: ["id", "defaultUnit", "uomRoundingScale"] },
  );
  if (!product) return quantity;
  const baseUnitKey = toUnitLookupKey(product.defaultUnit);
  if (!baseUnitKey || baseUnitKey === quantityUnitKey) return quantity;
  const conversions = await findWithDecryption(
    params.em,
    CatalogProductUnitConversion,
    {
      product: product.id,
      organizationId: params.organizationId,
      tenantId: params.tenantId,
      isActive: true,
      deletedAt: null,
    },
    { fields: ["id", "unitCode", "toBaseFactor"] },
  );
  const conversion = conversions.find(
    (entry) => toUnitLookupKey(entry.unitCode) === quantityUnitKey,
  );
  if (!conversion) return quantity;
  const factor = Number(conversion.toBaseFactor);
  if (!Number.isFinite(factor) || factor <= 0) return quantity;
  const rawNormalized = quantity * factor;
  const scale = Number(product.uomRoundingScale ?? 4);
  const pow = Math.pow(10, scale);
  const normalized = Math.round(rawNormalized * pow) / pow;
  return Number.isFinite(normalized) && normalized > 0 ? normalized : quantity;
}

export async function buildPriceFilters(
  query: PriceQuery,
): Promise<Record<string, unknown>> {
  const filters: Record<string, unknown> = {};
  if (query.productId) {
    filters.product_id = { $eq: query.productId };
  }
  if (query.variantId) {
    filters.variant_id = { $eq: query.variantId };
  }
  if (query.offerId) {
    filters.offer_id = { $eq: query.offerId };
  }
  if (query.channelId) {
    filters.channel_id = { $eq: query.channelId };
  }
  if (query.currencyCode) {
    filters.currency_code = { $eq: query.currencyCode.trim().toUpperCase() };
  }
  if (query.priceKindId) {
    filters.price_kind_id = { $eq: query.priceKindId };
  }
  if (query.kind) {
    filters.kind = { $eq: query.kind };
  }
  if (query.userId) filters.user_id = { $eq: query.userId };
  if (query.userGroupId) filters.user_group_id = { $eq: query.userGroupId };
  if (query.customerId) filters.customer_id = { $eq: query.customerId };
  if (query.customerGroupId)
    filters.customer_group_id = { $eq: query.customerGroupId };
  return filters;
}

const MAX_SEARCH_MATCH_IDS = 500;

export async function buildPriceSearchFilter(params: {
  search?: string;
  em: EntityManager;
  tenantId: string | null;
  organizationId: string | null;
  organizationIds?: string[] | null;
  withDeleted?: boolean;
}): Promise<Array<Record<string, unknown>> | null> {
  const term = sanitizeSearchTerm(params.search);
  if (!term) return null;
  const like = `%${escapeLikePattern(term)}%`;
  const orClauses: Array<Record<string, unknown>> = [
    { [FP.kind]: { $ilike: like } },
    { [FP.currency_code]: { $ilike: like } },
  ];
  if (!params.tenantId) {
    return orClauses;
  }

  const decryptScope = {
    tenantId: params.tenantId,
    organizationId: params.organizationId,
  };
  const softDeleteField = params.withDeleted ? null : undefined;
  const entityScopeWhere = buildScopedWhere(
    {},
    {
      organizationId: params.organizationId,
      organizationIds: params.organizationIds ?? undefined,
      tenantId: params.tenantId,
      orgField: params.organizationIds === null ? null : undefined,
      softDeleteField,
    },
  );

  const matchingProducts = await findWithDecryption(
    params.em,
    CatalogProduct,
    {
      ...entityScopeWhere,
      $or: [
        { title: { $ilike: like } },
        { sku: { $ilike: like } },
        { handle: { $ilike: like } },
      ],
    },
    { fields: ["id"], limit: MAX_SEARCH_MATCH_IDS },
    decryptScope,
  );
  const productIds = matchingProducts
    .map((entry) => entry.id)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  if (productIds.length > 0) {
    orClauses.push({ product_id: { $in: productIds } });
  }

  const variantOrClauses: FilterQuery<CatalogProductVariant>[] = [
    { name: { $ilike: like } },
    { sku: { $ilike: like } },
    { barcode: { $ilike: like } },
  ];
  if (productIds.length > 0) {
    variantOrClauses.push({ product: { $in: productIds } });
  }
  const matchingVariants = await findWithDecryption<CatalogProductVariant>(
    params.em,
    CatalogProductVariant,
    {
      ...entityScopeWhere,
      $or: variantOrClauses,
    },
    { fields: ["id"], limit: MAX_SEARCH_MATCH_IDS },
    decryptScope,
  );
  const variantIds = matchingVariants
    .map((entry) => entry.id)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  if (variantIds.length > 0) {
    orClauses.push({ variant_id: { $in: variantIds } });
  }

  const priceKindScopeWhere = buildScopedWhere(
    {},
    {
      tenantId: params.tenantId,
      orgField: null,
      softDeleteField,
    },
  );
  const matchingPriceKinds = await findWithDecryption(
    params.em,
    CatalogPriceKind,
    {
      ...priceKindScopeWhere,
      $or: [{ code: { $ilike: like } }, { title: { $ilike: like } }],
    },
    { fields: ["id"], limit: MAX_SEARCH_MATCH_IDS },
    decryptScope,
  );
  const priceKindIds = matchingPriceKinds
    .map((entry) => entry.id)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  if (priceKindIds.length > 0) {
    orClauses.push({ price_kind_id: { $in: priceKindIds } });
  }

  return orClauses;
}

export async function buildPriceListFilters(
  query: PriceQuery,
  ctx: Pick<
    CrudCtx,
    "auth" | "selectedOrganizationId" | "organizationIds" | "container" | "listFieldPolicy"
  >,
): Promise<Record<string, unknown>> {
  const filters = await buildPriceFilters(query);
  const tenantId = ctx.auth?.tenantId ?? null;
  const organizationId =
    ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null;
  const em = ctx.container.resolve("em") as EntityManager;
  try {
    const cfFilters = await buildCustomFieldFiltersFromQuery({
      entityIds: [E.catalog.catalog_product_price],
      query,
      em,
      tenantId,
      allowsField: ctx.listFieldPolicy?.allows,
    });
    Object.assign(filters, cfFilters);
  } catch (err) {
    // Custom field filter parsing may fail for non-existent or misconfigured fields.
    logger.debug('catalog.prices custom field filter error', { err });
  }
  const searchOrClauses = await buildPriceSearchFilter({
    search: query.search,
    em,
    tenantId,
    organizationId,
    organizationIds: ctx.organizationIds,
    withDeleted: query.withDeleted,
  });
  if (searchOrClauses && searchOrClauses.length > 0) {
    if (Array.isArray(filters.$or)) {
      const existingOr = filters.$or;
      delete filters.$or;
      const existingAnd = Array.isArray(filters.$and) ? filters.$and : [];
      filters.$and = [
        ...existingAnd,
        { $or: existingOr },
        { $or: searchOrClauses },
      ];
    } else {
      filters.$or = searchOrClauses;
    }
  }
  if (
    typeof query.quantity === "number" &&
    Number.isFinite(query.quantity) &&
    query.quantity > 0
  ) {
    await resolveNormalizedQuantityForFilter({
      em,
      organizationId,
      tenantId,
      productId: query.productId,
      variantId: query.variantId,
      quantity: query.quantity,
      quantityUnit: query.quantityUnit,
    });
  }
  return filters;
}

const PRICE_AMOUNT_FIELDS = ["unitPriceNet", "unitPriceGross"] as const;

const crud = makeCrudRoute({
  metadata: routeMetadata,
  orm: {
    entity: CatalogProductPrice,
    idField: "id",
    orgField: "organizationId",
    tenantField: "tenantId",
    softDeleteField: null,
  },
  indexer: {
    entityType: E.catalog.catalog_product_price,
  },
  list: {
    schema: listSchema,
    entityId: E.catalog.catalog_product_price,
    fields: [
      FP.id,
      "product_id",
      "variant_id",
      "offer_id",
      FP.currency_code,
      "price_kind_id",
      FP.kind,
      FP.min_quantity,
      FP.max_quantity,
      FP.unit_price_net,
      FP.unit_price_gross,
      FP.tax_rate,
      FP.tax_amount,
      FP.channel_id,
      FP.user_id,
      FP.user_group_id,
      FP.customer_id,
      FP.customer_group_id,
      FP.metadata,
      FP.starts_at,
      FP.ends_at,
      FP.created_at,
      FP.updated_at,
    ],
    sortFieldMap: {
      currencyCode: FP.currency_code,
      priceKindId: "price_kind_id",
      kind: FP.kind,
      minQuantity: FP.min_quantity,
      createdAt: FP.created_at,
      updatedAt: FP.updated_at,
    },
    buildFilters: (query, ctx) => buildPriceListFilters(query, ctx),
    transformItem: (item: Record<string, unknown> | null | undefined) => {
      if (!item) return item;
      const normalized = { ...item };
      const cfEntries = extractAllCustomFieldEntries(item);
      for (const key of Object.keys(normalized)) {
        if (key.startsWith("cf:")) delete normalized[key];
      }
      return { ...normalized, ...cfEntries };
    },
  },
  hooks: {
    afterList: async (payload, ctx) => {
      const query = ctx.query as PriceQuery;
      if (
        typeof query.quantity !== "number" ||
        !Number.isFinite(query.quantity) ||
        query.quantity <= 0
      ) {
        return;
      }

      const organizationId =
        ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null;
      const tenantId = ctx.auth?.tenantId ?? null;
      if (!organizationId || !tenantId) return;

      const em = ctx.container.resolve("em") as EntityManager;
      const normalizedQuantity = await resolveNormalizedQuantityForFilter({
        em,
        organizationId,
        tenantId,
        productId: query.productId,
        variantId: query.variantId,
        quantity: query.quantity,
        quantityUnit: query.quantityUnit,
      });

      const filteredItems = payload.items.filter((item: unknown) => {
        const row = item as Record<string, unknown>;
        const minQuantity = Number(row.min_quantity ?? row.minQuantity ?? 1);
        if (!Number.isFinite(minQuantity) || minQuantity > normalizedQuantity) {
          return false;
        }

        const maxRaw = row.max_quantity ?? row.maxQuantity ?? null;
        if (maxRaw === null || maxRaw === undefined) return true;

        const maxQuantity = Number(maxRaw);
        return Number.isFinite(maxQuantity) && maxQuantity >= normalizedQuantity;
      });

      payload.items = filteredItems;
      payload.total = filteredItems.length;
      payload.totalPages =
        filteredItems.length === 0
          ? 0
          : Math.max(
              1,
              Math.ceil(filteredItems.length / Math.max(payload.pageSize, 1)),
            );
    },
  },
  actions: {
    create: {
      commandId: "catalog.prices.create",
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations();
        const parsed = parseScopedCommandInput(
          priceCreateSchema,
          raw ?? {},
          ctx,
          translate,
        );
        return withExactAmounts(parsed, raw, PRICE_AMOUNT_FIELDS);
      },
      response: ({ result }) => ({ id: result?.priceId ?? result?.id ?? null }),
      status: 201,
    },
    update: {
      commandId: "catalog.prices.update",
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations();
        const parsed = parseScopedCommandInput(
          priceUpdateSchema,
          raw ?? {},
          ctx,
          translate,
        );
        return withExactAmounts(parsed, raw, PRICE_AMOUNT_FIELDS);
      },
      response: () => ({ ok: true }),
    },
    delete: {
      commandId: "catalog.prices.delete",
      schema: rawBodySchema,
      mapInput: async ({ parsed, ctx }) => {
        const { translate } = await resolveTranslations();
        const id = resolveCrudRecordId(parsed, ctx, translate);
        if (!id)
          throw new CrudHttpError(400, {
            error: translate(
              "catalog.errors.id_required",
              "Price id is required.",
            ),
          });
        return { id };
      },
      response: () => ({ ok: true }),
    },
  },
});

export const GET = crud.GET;
export const POST = crud.POST;
export const PUT = crud.PUT;
export const DELETE = crud.DELETE;

const priceListItemSchema = z.object({
  id: z.string().uuid(),
  product_id: z.string().uuid().nullable().optional(),
  variant_id: z.string().uuid().nullable().optional(),
  offer_id: z.string().uuid().nullable().optional(),
  currency_code: z.string().nullable().optional(),
  price_kind_id: z.string().uuid().nullable().optional(),
  kind: z.string().nullable().optional(),
  min_quantity: z.number().nullable().optional(),
  max_quantity: z.number().nullable().optional(),
  unit_price_net: z.string().nullable().optional(),
  unit_price_gross: z.string().nullable().optional(),
  tax_rate: z.number().nullable().optional(),
  tax_amount: z.string().nullable().optional(),
  channel_id: z.string().uuid().nullable().optional(),
  user_id: z.string().uuid().nullable().optional(),
  user_group_id: z.string().uuid().nullable().optional(),
  customer_id: z.string().uuid().nullable().optional(),
  customer_group_id: z.string().uuid().nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).nullable().optional(),
  starts_at: z.string().nullable().optional(),
  ends_at: z.string().nullable().optional(),
  created_at: z.string().nullable().optional(),
  updated_at: z.string().nullable().optional(),
});

export const openApi = createCatalogCrudOpenApi({
  resourceName: "Price",
  pluralName: "Prices",
  querySchema: listSchema,
  listResponseSchema: createPagedListResponseSchema(priceListItemSchema),
  create: {
    schema: priceCreateSchema,
    description: "Creates a new price entry for a product or variant.",
  },
  update: {
    schema: priceUpdateSchema,
    responseSchema: defaultOkResponseSchema,
    description: "Updates an existing price by id.",
  },
  del: {
    schema: z.object({ id: z.string().uuid() }),
    responseSchema: defaultOkResponseSchema,
    description: "Deletes a price by id.",
  },
});
