import { z } from "zod";
import type { EntityManager } from "@mikro-orm/postgresql";
import { raw } from "@mikro-orm/postgresql";
import { buildCustomFieldFiltersFromQuery } from "@open-mercato/shared/lib/crud/custom-fields";
import type { CrudCtx } from "@open-mercato/shared/lib/crud/factory";
import { buildScopedWhere } from "@open-mercato/shared/lib/api/crud";
import { parseBooleanFlag } from "@open-mercato/shared/lib/boolean";
import { sanitizeSearchTerm } from "@open-mercato/shared/lib/query/sanitizeSearchTerm";
import { attachPreferredIdOrder, type QueryJoinEdge } from "@open-mercato/shared/lib/query/types";
import { findWithDecryption } from "@open-mercato/shared/lib/encryption/find";
import { warnOnEncryptedLikeFilter } from "@open-mercato/shared/lib/encryption/likeFilterWarning";
import { buildAccentInsensitiveContainsPatternSql } from "@open-mercato/shared/lib/db/accentInsensitiveSearch";
import { createLogger } from "@open-mercato/shared/lib/logger";
import { fieldsetCodeRegex } from "@open-mercato/core/modules/entities/data/validators";
import { E } from "#generated/entities.ids.generated";
import {
  CatalogProduct,
  CatalogProductCategory,
} from "../data/entities";
import { CATALOG_PRODUCT_TYPES } from "../data/types";
import { PRODUCT_SEARCH_COLUMNS, PRODUCT_SEARCH_EXPRESSION_SQL } from "./productSearch";

const logger = createLogger('catalog')

const UUID_REGEX =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/;

export const catalogProductFilterQuerySchema = z
  .object({
    page: z.coerce.number().min(1).default(1),
    pageSize: z.coerce.number().min(1).max(100).default(50),
    id: z.string().uuid().optional(),
    search: z.string().optional(),
    status: z.string().optional(),
    isActive: z.string().optional(),
    configurable: z.string().optional(),
    productType: z.enum(CATALOG_PRODUCT_TYPES).optional(),
    channelIds: z.string().optional(),
    channelId: z.string().uuid().optional(),
    categoryIds: z.string().optional(),
    tagIds: z.string().optional(),
    offerId: z.string().uuid().optional(),
    userId: z.string().uuid().optional(),
    userGroupId: z.string().uuid().optional(),
    customerId: z.string().uuid().optional(),
    customerGroupId: z.string().uuid().optional(),
    quantity: z.coerce.number().min(1).max(100000).optional(),
    quantityUnit: z.string().trim().max(50).optional(),
    priceDate: z.string().optional(),
    sortField: z.string().optional(),
    sortDir: z.enum(["asc", "desc"]).optional(),
    withDeleted: z.coerce.boolean().optional(),
    customFieldset: z.string().regex(fieldsetCodeRegex).optional(),
  })
  .passthrough();

export type CatalogProductFilterQuery = z.infer<typeof catalogProductFilterQuerySchema>;

export type BuildProductFiltersOptions = {
  includeCategoryDescendants?: boolean;
};

export const CATALOG_PRODUCT_FILTER_JOINS: QueryJoinEdge[] = [
  {
    alias: "product_tag",
    table: "catalog_product_tag_assignments",
    from: { field: "id" },
    to: { field: "product_id" },
  },
  {
    alias: "product_category",
    table: "catalog_product_category_assignments",
    from: { field: "id" },
    to: { field: "product_id" },
  },
  {
    alias: "product_offer",
    table: "catalog_product_offers",
    from: { field: "id" },
    to: { field: "product_id" },
  },
];

export function parseIdList(raw?: string): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((value) => value.trim())
    .filter((value) => UUID_REGEX.test(value));
}

export async function buildProductFilters(
  query: CatalogProductFilterQuery,
  ctx: CrudCtx,
  options: BuildProductFiltersOptions = {},
): Promise<Record<string, unknown>> {
  const filters: Record<string, unknown> = {};
  const em = (ctx.container.resolve("em") as EntityManager).fork();
  const restrictedProductIds: { value: Set<string> | null } = { value: null };

  const intersectProductIds = (ids: string[]) => {
    const normalized = ids.filter(
      (id): id is string => typeof id === "string" && id.trim().length > 0,
    );
    const current = new Set(normalized);
    if (!current.size) {
      restrictedProductIds.value = new Set();
      return;
    }
    if (!restrictedProductIds.value) {
      restrictedProductIds.value = current;
      return;
    }
    restrictedProductIds.value = new Set(
      Array.from(restrictedProductIds.value).filter((id) => current.has(id)),
    );
  };

  const applyRestrictedProducts = () => {
    if (!restrictedProductIds.value) return;
    if (restrictedProductIds.value.size === 0) {
      filters.id = { $eq: "00000000-0000-0000-0000-000000000000" };
      return;
    }
    const ids = Array.from(restrictedProductIds.value);
    const existing = filters.id as Record<string, unknown> | undefined;
    if (existing && typeof existing === "object") {
      if (
        "$eq" in existing &&
        typeof (existing as { $eq?: unknown }).$eq === "string"
      ) {
        const target = (existing as { $eq: string }).$eq;
        if (!restrictedProductIds.value.has(target)) {
          filters.id = { $eq: "00000000-0000-0000-0000-000000000000" };
        }
        return;
      }
      if (
        "$in" in existing &&
        Array.isArray((existing as { $in?: unknown }).$in)
      ) {
        const subset = (existing as { $in: string[] }).$in.filter((id) =>
          restrictedProductIds.value!.has(id),
        );
        filters.id = subset.length
          ? { $in: subset }
          : { $eq: "00000000-0000-0000-0000-000000000000" };
        return;
      }
    }
    filters.id = ids.length === 1 ? { $eq: ids[0] } : { $in: ids };
  };
  if (query.id) {
    filters.id = { $eq: query.id };
  }
  if (query.status && query.status.trim()) {
    filters.status_entry_id = { $eq: query.status.trim() };
  }
  const active = parseBooleanFlag(query.isActive);
  if (active !== undefined) {
    filters.is_active = active;
  }
  const configurable = parseBooleanFlag(query.configurable);
  if (configurable !== undefined) {
    filters.is_configurable = configurable;
  }
  if (query.productType) {
    filters.product_type = { $eq: query.productType };
  }
  const scope = {
    organizationId: ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
    tenantId: ctx.auth?.tenantId ?? null,
  };
  const scopeWhere = buildScopedWhere(
    {},
    {
      organizationId: scope.organizationId,
      organizationIds: ctx.organizationIds ?? undefined,
      tenantId: scope.tenantId,
      orgField: ctx.organizationIds === null ? null : undefined,
      softDeleteField: null,
    },
  );
  const term = sanitizeSearchTerm(query.search);
  const channelFilterIds = parseIdList(query.channelIds);
  const categoryFilterIds = parseIdList(query.categoryIds);
  const tagFilterIds = parseIdList(query.tagIds);
  const customFieldset =
    typeof query.customFieldset === "string" &&
    query.customFieldset.trim().length
      ? query.customFieldset.trim()
      : null;
  const tenantId = ctx.auth?.tenantId ?? null;

  // Dispatch independent async filter tasks concurrently (#3179). Tag, category,
  // and channel filters are pushed down to QueryEngine SQL EXISTS joins via
  // CATALOG_PRODUCT_FILTER_JOINS instead of materializing product ID lists in JS.
  const searchTask = async (): Promise<string[] | null> => {
    if (!term) return null;
    // The predicate hides behind a raw() symbol key, which the filter walker in
    // findWithDecryption cannot see (Object.entries skips symbols), so the
    // encrypted-ILIKE diagnostic is raised here with the field list instead.
    // Without it, a tenant that encrypts one of these columns at rest gets an
    // empty result indistinguishable from a genuine no-match (#5051). It runs
    // alongside the query rather than before it: it is a development-only
    // diagnostic and must not add a round trip to the request path.
    const [searchMatches] = await Promise.all([
      findWithDecryption(
        em,
        CatalogProduct,
        {
          ...scopeWhere,
          ...(query.withDeleted ? {} : { deletedAt: null }),
          [raw(PRODUCT_SEARCH_EXPRESSION_SQL)]: {
            $ilike: raw(buildAccentInsensitiveContainsPatternSql(), [term]),
          },
        },
        { fields: ["id", "title", "sku"] },
        scope,
      ),
      warnOnEncryptedLikeFilter({
        em,
        entityName: CatalogProduct,
        likeFields: [...PRODUCT_SEARCH_COLUMNS],
        tenantId: scope.tenantId,
      }),
    ]);
    const needle = term.toLowerCase();
    return searchMatches
      .filter((product): product is typeof product & { id: string } => typeof product.id === "string" && product.id.length > 0)
      .sort((a, b) => compareProductSearchRelevance(needle, a, b))
      .map((product) => product.id);
  };

  const expandCategoryIds = async (): Promise<string[] | null> => {
    if (!categoryFilterIds.length) return null;
    if (!options.includeCategoryDescendants) return categoryFilterIds;
    const categories = await findWithDecryption(
      em,
      CatalogProductCategory,
      { id: { $in: categoryFilterIds }, deletedAt: null, ...scopeWhere },
      { fields: ["id", "descendantIds"] },
      scope,
    );
    const expanded = new Set(categoryFilterIds);
    for (const category of categories) {
      const descendants = Array.isArray(category.descendantIds) ? category.descendantIds : [];
      for (const descendantId of descendants) {
        if (typeof descendantId === "string" && descendantId.length > 0) {
          expanded.add(descendantId);
        }
      }
    }
    return Array.from(expanded);
  };

  const customFieldTask = async (): Promise<Record<string, unknown>> => {
    try {
      const scopedEm = ctx.container.resolve("em") as EntityManager;
      return await buildCustomFieldFiltersFromQuery({
        entityIds: [E.catalog.catalog_product],
        query,
        em: scopedEm,
        tenantId,
        allowsField: ctx.listFieldPolicy?.allows,
        fieldset: customFieldset ?? undefined,
      });
    } catch (err) {
      // Custom field filter parsing may fail for non-existent or misconfigured fields.
      // Fall back to base filters to avoid blocking the product listing.
      logger.debug('catalog.products custom field filter error', { err });
      return {};
    }
  };

  const [searchIds, expandedCategoryIds, cfFilters] = await Promise.all([
    searchTask(),
    expandCategoryIds(),
    customFieldTask(),
  ]);

  if (tagFilterIds.length > 0) {
    filters["product_tag.tag_id"] = { $in: tagFilterIds };
  }
  if (expandedCategoryIds && expandedCategoryIds.length > 0) {
    filters["product_category.category_id"] = { $in: expandedCategoryIds };
  }
  if (channelFilterIds.length > 0) {
    filters["product_offer.channel_id"] = { $in: channelFilterIds };
    filters["product_offer.deleted_at"] = { $eq: null };
  }

  if (searchIds) intersectProductIds(searchIds);
  Object.assign(filters, cfFilters);
  applyRestrictedProducts();
  if (searchIds && searchIds.length > 0 && !hasExplicitProductSort(query)) {
    const restricted = restrictedProductIds.value;
    const rankedIds = restricted
      ? searchIds.filter((id) => restricted.has(id))
      : searchIds;
    if (rankedIds.length > 0) {
      attachPreferredIdOrder(filters, rankedIds);
    }
  }
  return filters;
}

export function hasExplicitProductSort(query: Record<string, unknown> | null | undefined): boolean {
  if (!query || typeof query !== "object") return false;
  return [query.sortField, query.sort].some(
    (value) => typeof value === "string" && value.trim().length > 0,
  );
}

export function scoreProductSearchRelevance(
  needle: string,
  title: string | null | undefined,
  sku: string | null | undefined,
): number {
  const t = (title ?? "").toLowerCase();
  const s = (sku ?? "").toLowerCase();
  if (t === needle) return 0;
  if (s === needle) return 1;
  if (t.startsWith(needle)) return 2;
  if (s.startsWith(needle)) return 3;
  if (t.includes(needle)) return 4;
  if (s.includes(needle)) return 5;
  return 6;
}

export function compareProductSearchRelevance(
  needle: string,
  a: { id?: string | number | null; title?: string | null; sku?: string | null },
  b: { id?: string | number | null; title?: string | null; sku?: string | null },
): number {
  const scoreA = scoreProductSearchRelevance(needle, a.title, a.sku);
  const scoreB = scoreProductSearchRelevance(needle, b.title, b.sku);
  if (scoreA !== scoreB) return scoreA - scoreB;
  const titleCmp = (a.title ?? "").localeCompare(b.title ?? "");
  if (titleCmp !== 0) return titleCmp;
  return String(a.id ?? "").localeCompare(String(b.id ?? ""));
}
