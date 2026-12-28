import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandInterceptor, CommandInterceptorContext } from '@open-mercato/shared/lib/commands/command-interceptor'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { SortDir, type QueryEngine, type QueryOptions } from '@open-mercato/shared/lib/query/types'
import { E } from '#generated/entities.ids.generated'
import { InventoryBalance, InventoryReservation } from '../data/entities'

const VARIANT_PAGE_SIZE = 500
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type CatalogRow = { id?: string | null; organization_id?: string | null }

function readRecordId(input: unknown): string | null {
  if (!input || typeof input !== 'object') return null
  const { id, body, query } = input as { id?: unknown; body?: { id?: unknown }; query?: { id?: unknown } }
  const candidate = [id, body?.id, query?.id].find((value) => typeof value === 'string' && value.trim().length > 0)
  if (typeof candidate !== 'string') return null
  const trimmed = candidate.trim()
  return UUID_PATTERN.test(trimmed) ? trimmed : null
}

function resolveAllowedOrganizationIds(
  context: CommandInterceptorContext,
): { allow: false } | { allow: true; organizationIds?: string[] } {
  if (context.auth?.isSuperAdmin === true) return { allow: true }
  const orgScope = context.organizationScope
  if (orgScope) {
    if (!orgScope.tenantId && context.auth) return { allow: false }
    if (orgScope.allowedIds === null) return { allow: true }
    if (Array.isArray(orgScope.allowedIds)) {
      if (orgScope.allowedIds.length === 0) return { allow: false }
      return { allow: true, organizationIds: [...orgScope.allowedIds] }
    }
  }
  const currentOrg = context.selectedOrganizationId ?? context.auth?.orgId ?? null
  if (currentOrg) return { allow: true, organizationIds: [currentOrg] }
  if (context.auth) return { allow: false }
  return { allow: true }
}

async function resolveTranslator(): Promise<(key: string, fallback: string) => string> {
  try {
    const { translate } = await resolveTranslations()
    return (key, fallback) => translate(key, fallback)
  } catch {
    return (_key, fallback) => fallback
  }
}

async function queryCatalogRows(
  context: CommandInterceptorContext,
  entityId: string,
  options: Omit<QueryOptions, 'fields'>,
): Promise<CatalogRow[]> {
  const queryEngine = context.container.resolve('queryEngine') as QueryEngine
  const result = await queryEngine.query<CatalogRow>(entityId, {
    ...options,
    fields: ['id', 'organization_id'],
    withDeleted: true,
  })
  return result.items ?? []
}

async function resolveVariantIds(
  context: CommandInterceptorContext,
  target: 'variant' | 'product',
  recordId: string,
): Promise<{ tenantId: string; organizationId: string; variantIds: string[] } | null> {
  const tenantId = context.auth?.tenantId ?? context.organizationScope?.tenantId ?? null
  if (!tenantId) return null
  const orgAccess = resolveAllowedOrganizationIds(context)
  if (!orgAccess.allow) return null
  const entityId = target === 'variant' ? E.catalog.catalog_product_variant : E.catalog.catalog_product
  const [record] = await queryCatalogRows(context, entityId, {
    tenantId,
    organizationIds: orgAccess.organizationIds,
    filters: { id: { $eq: recordId } },
    page: { page: 1, pageSize: 1 },
  })
  if (!record?.id || !record.organization_id) return null
  const organizationId = record.organization_id
  if (target === 'variant') return { tenantId, organizationId, variantIds: [record.id] }
  const variantIds: string[] = []
  for (let page = 1; ; page += 1) {
    const rows = await queryCatalogRows(context, E.catalog.catalog_product_variant, {
      tenantId,
      organizationId,
      filters: { product_id: { $eq: record.id } },
      sort: [{ field: 'id', dir: SortDir.Asc }],
      page: { page, pageSize: VARIANT_PAGE_SIZE },
    })
    for (const row of rows) if (typeof row.id === 'string') variantIds.push(row.id)
    if (rows.length < VARIANT_PAGE_SIZE) return { tenantId, organizationId, variantIds }
  }
}

async function catalogStockRefusal(
  em: EntityManager,
  target: 'variant' | 'product',
  scope: { tenantId: string; organizationId: string },
  variantIds: string[],
) {
  if (variantIds.length === 0) return null
  const catalogVariantId = { $in: variantIds }
  const balance = await findOneWithDecryption(
    em,
    InventoryBalance,
    {
      ...scope,
      catalogVariantId,
      deletedAt: null,
      $or: [
        { quantityOnHand: { $ne: '0' } },
        { quantityReserved: { $ne: '0' } },
        { quantityAllocated: { $ne: '0' } },
      ],
    },
    undefined,
    scope,
  )
  const reservation = balance ? null : await findOneWithDecryption(
    em,
    InventoryReservation,
    { ...scope, catalogVariantId, status: 'active', deletedAt: null },
    undefined,
    scope,
  )
  if (!balance && !reservation) return null
  const translate = await resolveTranslator()
  const message = target === 'variant'
    ? translate(
      'wms.validation.catalogVariant.deleteHasStock',
      'This variant still has stock or open reservations in a warehouse. Release its reservations and allocations, then adjust its stock to zero before deleting it.',
    )
    : translate(
      'wms.validation.catalogProduct.deleteHasStock',
      'A variant of this product still has stock or open reservations in a warehouse. Release its reservations and allocations, then adjust its stock to zero before deleting the product.',
    )
  return { error: message, code: `${target}_has_stock` }
}

export async function assertNoStockForCatalogDeletion(
  em: EntityManager,
  target: 'variant' | 'product',
  scope: { tenantId: string; organizationId: string },
  variantIds: string[],
): Promise<void> {
  const body = await catalogStockRefusal(em, target, scope, variantIds)
  if (body) throw new CrudHttpError(409, body)
}

function buildStockGuard(target: 'variant' | 'product'): CommandInterceptor {
  return {
    id: `wms.catalog-${target}-delete.stock-guard`,
    targetCommand: target === 'variant' ? 'catalog.variants.delete' : 'catalog.products.delete',
    priority: 40,
    async beforeExecute(input, context) {
      const recordId = readRecordId(input)
      if (!recordId) return
      const resolved = await resolveVariantIds(context, target, recordId)
      if (!resolved) return
      const { tenantId, organizationId, variantIds } = resolved
      // Fork for isolated read-only stock guard queries outside the catalog delete transaction.
      const em = (context.container.resolve('em') as EntityManager).fork()
      const body = await catalogStockRefusal(em, target, { tenantId, organizationId }, variantIds)
      if (body) return { ok: false, status: 409, message: body.error, body }
    },
  }
}

export const interceptors: CommandInterceptor[] = [buildStockGuard('variant'), buildStockGuard('product')]

export default interceptors
