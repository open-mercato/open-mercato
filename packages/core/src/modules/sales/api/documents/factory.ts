import { z } from 'zod'
import { decimalToString, parseDecimal } from '@open-mercato/shared/lib/decimal'
import { moneyInputSchema } from '@open-mercato/shared/lib/money'
import { makeCrudRoute, type CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { resolveDetailTenantScope } from '@open-mercato/shared/lib/crud/detailTenantScope'
import { splitCustomFieldPayload, extractAllCustomFieldEntries } from '@open-mercato/shared/lib/crud/custom-fields'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { E } from '#generated/entities.ids.generated'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import type { SalesOrder, SalesQuote } from '../../data/entities'
import {
  SalesChannel,
  SalesDocumentTagAssignment,
  SalesOrderRecurrence,
  SalesQuoteRecurrence,
} from '../../data/entities'
import {
  snapshotOrderRecurrence,
  snapshotQuoteRecurrence,
  toRecurrenceResponse,
  type OrderRecurrenceSnapshot,
  type QuoteRecurrenceSnapshot,
} from '../../lib/recurrenceStore'
import { SALES_ORDER_RECURRENCE_STATUSES, SALES_RECURRENCE_FREQUENCIES } from '../../lib/recurrence'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  ORDER_PAYMENT_LEDGER_FIELDS,
  ORDER_PAYMENT_LEDGER_WARNING_CODE,
  orderCreateSchema,
  quoteCreateSchema,
  type OrderPaymentLedgerWarning,
} from '../../data/validators'
import {
  createPagedListResponseSchema,
  createSalesCrudOpenApi,
  defaultDeleteRequestSchema,
} from '../openapi'
import { parseScopedCommandInput, resolveCrudRecordId } from '../utils'
import { withExactDocumentInput } from '../../lib/exactAmountFields'
import { documentUpdateSchema } from '../../commands/documents'
import { buildIlikeTerm } from '@open-mercato/shared/lib/db/buildIlikeTerm'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { isUuidListParam, parseIdsParam, splitIdListParam } from '@open-mercato/shared/lib/crud/ids'
import { parseDecryptedFieldValue } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { readDocumentEmail } from '../../lib/documentEmail'
import { addressCustomValuesSchema, loadAddressCustomFieldDefinitions } from '@open-mercato/core/modules/entities/lib/addressCustomFields'
import { serializePrimaryAddressValues } from '../../lib/addressCustomValues'
import { computeDocumentLineSubtotals } from '../../lib/lineSubtotals'
import { sanitizeMethodSnapshot } from '../../lib/providers/sanitization'

type DocumentKind = 'order' | 'quote'

type DocumentBinding = {
  kind: DocumentKind
  entity: typeof SalesOrder | typeof SalesQuote
  entityId: (typeof E.sales)[keyof typeof E.sales]
  numberField: 'orderNumber' | 'quoteNumber'
  createCommandId: string
  updateCommandId: string
  deleteCommandId: string
  manageFeature: string
  viewFeature: string
}

type DocumentRecurrenceResult = {
  recurrence?: OrderRecurrenceSnapshot | QuoteRecurrenceSnapshot | null
  recurrenceLocked?: boolean
}

type DocumentCreateResult = DocumentRecurrenceResult & {
  orderId?: string
  quoteId?: string
  id?: string
  warnings?: OrderPaymentLedgerWarning[]
  duplicate?: boolean
}

function mapWriteRecurrence(result?: DocumentRecurrenceResult | null) {
  const recurrence = toRecurrenceResponse(result?.recurrence ?? null)
  return recurrence ? { ...recurrence, locked: result?.recurrenceLocked ?? false } : null
}

const rawBodySchema = z.object({}).passthrough()

const normalizeJsonRecord = (value: unknown): Record<string, unknown> | null => {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  if (typeof value !== 'string') return null
  const parsed = parseDecryptedFieldValue(value)
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : null
}

// Full exports (`exportScope=full`) serialize raw query rows without calling `transformItem`,
// so `afterList` must redact payment/shipping method snapshots on any item carrying them (#14637).
const sanitizeDocumentMethodSnapshots = (payload: { items?: Array<Record<string, unknown>> }) => {
  const items = Array.isArray(payload?.items) ? payload.items : []
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    if (
      Object.prototype.hasOwnProperty.call(item, 'payment_method_snapshot')
      && item.payment_method_snapshot !== undefined
    ) {
      item.payment_method_snapshot = sanitizeMethodSnapshot(
        'payment',
        normalizeJsonRecord(item.payment_method_snapshot),
      )
    }
    if (
      Object.prototype.hasOwnProperty.call(item, 'shipping_method_snapshot')
      && item.shipping_method_snapshot !== undefined
    ) {
      item.shipping_method_snapshot = sanitizeMethodSnapshot(
        'shipping',
        normalizeJsonRecord(item.shipping_method_snapshot),
      )
    }
    if (
      Object.prototype.hasOwnProperty.call(item, 'paymentMethodSnapshot')
      && item.paymentMethodSnapshot !== undefined
    ) {
      item.paymentMethodSnapshot = sanitizeMethodSnapshot(
        'payment',
        normalizeJsonRecord(item.paymentMethodSnapshot),
      )
    }
    if (
      Object.prototype.hasOwnProperty.call(item, 'shippingMethodSnapshot')
      && item.shippingMethodSnapshot !== undefined
    ) {
      item.shippingMethodSnapshot = sanitizeMethodSnapshot(
        'shipping',
        normalizeJsonRecord(item.shippingMethodSnapshot),
      )
    }
  }
}

const resolveCustomerName = (snapshot: Record<string, unknown> | null, fallback?: string | null) => {
  if (!snapshot) return fallback ?? null
  const customer = snapshot.customer as Record<string, unknown> | undefined
  const contact = snapshot.contact as Record<string, unknown> | undefined
  const displayName = typeof customer?.displayName === 'string' ? customer.displayName : null
  if (displayName) return displayName
  const first = typeof contact?.firstName === 'string' ? contact.firstName : null
  const last = typeof contact?.lastName === 'string' ? contact.lastName : null
  const preferred = typeof contact?.preferredName === 'string' ? contact.preferredName : null
  const parts = [preferred ?? first, last].filter((part) => part && part.trim().length)
  if (parts.length) return parts.join(' ')
  return fallback ?? null
}

const resolveCustomerEmail = (snapshot: Record<string, unknown> | null) => {
  if (!snapshot) return null
  const customer = snapshot.customer as Record<string, unknown> | undefined
  const primary = typeof customer?.primaryEmail === 'string' ? customer.primaryEmail : null
  return primary ?? null
}

const listSchema = z
  .object({
    page: z.coerce.number().min(1).default(1),
    pageSize: z.coerce.number().min(1).max(100).default(50),
    search: z.string().optional(),
    id: z.string().uuid().optional(),
    exactOrganizationId: z.string().uuid().optional(),
    exactTenantId: z.string().uuid().optional(),
    customerId: z.string().uuid().optional(),
    channelId: z.string().uuid().optional(),
    channelIds: z
      .string()
      .optional()
      .describe(
        'Comma-separated sales channel uuids; matches documents on any of them. Capped at 200 ids, malformed entries are dropped. Ignored when channelId is supplied; combines with channelIdsEmpty.',
      ),
    channelIdsEmpty: z
      .string()
      .optional()
      .describe(
        'Boolean token; matches documents with no sales channel. Ignored when channelId is supplied; combines with channelIds.',
      ),
    lineItemCountMin: z.coerce.number().min(0).optional(),
    lineItemCountMax: z.coerce.number().min(0).optional(),
    totalNetMin: z.coerce.number().optional(),
    totalNetMax: z.coerce.number().optional(),
    totalGrossMin: z.coerce.number().optional(),
    totalGrossMax: z.coerce.number().optional(),
    placedAtFrom: z.string().date().optional(),
    placedAtTo: z.string().date().optional(),
    dateFrom: z.string().optional(),
    dateTo: z.string().optional(),
    tagIds: z
      .string()
      .optional()
      .refine(isUuidListParam, { message: 'tagIds must be a comma-separated list of UUIDs' }),
    tagIdsEmpty: z.string().optional(),
    sortField: z.string().optional().describe(
      'Use documentDate to sort by placedAt, then validUntil for quotes, then createdAt.',
    ),
    sortDir: z.enum(['asc', 'desc']).optional(),
    withDeleted: z.coerce.boolean().optional(),
  })
  .passthrough()

type ListQuery = z.infer<typeof listSchema>

function buildFilters(query: ListQuery, numberColumn: string, kind: DocumentKind) {
  const filters: Record<string, unknown> = {}
  if (query.id) filters.id = { $eq: query.id }
  if (query.exactOrganizationId) filters.organization_id = { $eq: query.exactOrganizationId }
  if (query.exactTenantId) filters.tenant_id = { $eq: query.exactTenantId }
  if (query.search && query.search.trim().length > 0) {
    const term = buildIlikeTerm(query.search.trim())
    filters[numberColumn] = { $ilike: term }
  }
  if (query.customerId) {
    filters.customer_entity_id = { $eq: query.customerId }
  }
  // Singular wins over plural, mirroring how `api/channels/route.ts` resolves `id` before `ids`.
  // An all-malformed `channelIds` narrows to no channel filter rather than an empty-set filter, so
  // a typo returns the unfiltered page instead of silently returning zero rows.
  if (query.channelId) {
    filters.channel_id = { $eq: query.channelId }
  } else {
    const channelIds = parseIdsParam(query.channelIds)
    const wantsUnassigned = parseBooleanToken(query.channelIdsEmpty) === true
    if (channelIds.length && wantsUnassigned) {
      // A channel multi-select with an "(No channel)" entry produces both at once, so they combine
      // rather than one silently dropping the other. `filters.$or` is a single key — a future filter
      // that also needs `$or` would clobber this one; nothing else in this factory writes it today.
      filters.$or = [{ channel_id: { $in: channelIds } }, { channel_id: { $exists: false } }]
    } else if (wantsUnassigned) {
      filters.channel_id = { $exists: false }
    } else if (channelIds.length) {
      filters.channel_id = { $in: channelIds }
    }
  }
  const lineRange: Record<string, number> = {}
  if (typeof query.lineItemCountMin === 'number') lineRange.$gte = query.lineItemCountMin
  if (typeof query.lineItemCountMax === 'number') lineRange.$lte = query.lineItemCountMax
  if (Object.keys(lineRange).length) {
    filters.line_item_count = lineRange
  }
  const netRange: Record<string, number> = {}
  if (typeof query.totalNetMin === 'number') netRange.$gte = query.totalNetMin
  if (typeof query.totalNetMax === 'number') netRange.$lte = query.totalNetMax
  if (Object.keys(netRange).length) {
    filters.grand_total_net_amount = netRange
  }
  const grossRange: Record<string, number> = {}
  if (typeof query.totalGrossMin === 'number') grossRange.$gte = query.totalGrossMin
  if (typeof query.totalGrossMax === 'number') grossRange.$lte = query.totalGrossMax
  if (Object.keys(grossRange).length) {
    filters.grand_total_gross_amount = grossRange
  }
  const dateRange: Record<string, Date> = {}
  if (query.dateFrom) {
    const from = new Date(query.dateFrom)
    if (!Number.isNaN(from.getTime())) dateRange.$gte = from
  }
  if (query.dateTo) {
    const to = new Date(query.dateTo)
    if (!Number.isNaN(to.getTime())) dateRange.$lte = to
  }
  if (Object.keys(dateRange).length) {
    filters.created_at = dateRange
  }
  if (kind === 'order' && (query.placedAtFrom || query.placedAtTo)) {
    filters.placed_at = {
      ...(query.placedAtFrom ? { $gte: new Date(query.placedAtFrom + 'T00:00:00.000Z') } : {}),
      ...(query.placedAtTo ? { $lte: new Date(query.placedAtTo + 'T23:59:59.999Z') } : {}),
    }
  }
  const tagIds = splitIdListParam(query.tagIds)
  if (parseBooleanToken(query.tagIdsEmpty) === true) {
    filters.id = { $eq: '00000000-0000-0000-0000-000000000000' }
  } else if (tagIds.length) {
    filters['tag_assignments.tag_id'] = { $in: tagIds }
    filters['tag_assignments.document_kind'] = { $eq: kind }
  }
  return filters
}

function buildSortMap(numberColumn: string, kind: DocumentKind) {
  return {
    id: 'id',
    number: numberColumn,
    placedAt: 'placed_at',
    documentDate: {
      field: 'placed_at',
      fallbackFields: kind === 'quote' ? ['valid_until', 'created_at'] : ['created_at'],
    },
    lineItemCount: 'line_item_count',
    grandTotalNetAmount: 'grand_total_net_amount',
    grandTotalGrossAmount: 'grand_total_gross_amount',
    createdAt: 'created_at',
    updatedAt: 'updated_at',
  }
}

const mapUpdateResponse = (entity: any) => {
  const customerSnapshot = normalizeJsonRecord(entity?.customerSnapshot)
  const metadata = normalizeJsonRecord(entity?.metadata)

  return {
    id: entity?.id ?? null,
    orderNumber: entity?.orderNumber ?? null,
    quoteNumber: entity?.quoteNumber ?? null,
    customerEntityId: entity?.customerEntityId ?? null,
    customerContactId: entity?.customerContactId ?? null,
    customerSnapshot,
    metadata,
    externalReference: entity?.externalReference ?? null,
    customerReference: entity?.customerReference ?? null,
    comment: entity?.comments ?? null,
    statusEntryId: (entity as any)?.statusEntryId ?? null,
    status: (entity as any)?.status ?? null,
    channelId: (entity as any)?.channelId ?? null,
    customerName: resolveCustomerName(customerSnapshot, entity?.customerEntityId ?? null),
    contactEmail:
      (typeof metadata?.customerEmail === 'string' && metadata.customerEmail.trim() ? metadata.customerEmail.trim() : null) ??
      resolveCustomerEmail(customerSnapshot),
    currencyCode: entity?.currencyCode ?? null,
    placedAt: entity?.placedAt ? entity.placedAt.toISOString() : null,
    expectedDeliveryAt: entity?.expectedDeliveryAt ? entity.expectedDeliveryAt.toISOString() : null,
    shippingAddressId: entity?.shippingAddressId ?? null,
    billingAddressId: entity?.billingAddressId ?? null,
    shippingAddressSnapshot: normalizeJsonRecord(entity?.shippingAddressSnapshot),
    billingAddressSnapshot: normalizeJsonRecord(entity?.billingAddressSnapshot),
    shippingMethodId: entity?.shippingMethodId ?? null,
    shippingMethodCode: entity?.shippingMethodCode ?? null,
    shippingMethodSnapshot: sanitizeMethodSnapshot('shipping', normalizeJsonRecord(entity?.shippingMethodSnapshot)),
    paymentMethodId: entity?.paymentMethodId ?? null,
    paymentMethodCode: entity?.paymentMethodCode ?? null,
    paymentMethodSnapshot: sanitizeMethodSnapshot('payment', normalizeJsonRecord(entity?.paymentMethodSnapshot)),
    // Return the fresh version so the client can refresh its optimistic-lock
    // token after a successful inline save — otherwise a second save on the same
    // page sends the now-stale updatedAt and falsely 409s (#2055 QA).
    updatedAt: entity?.updatedAt
      ? (entity.updatedAt instanceof Date ? entity.updatedAt.toISOString() : entity.updatedAt)
      : null,
  }
}

function listOrganizationIds(ctx: Pick<CrudCtx, 'organizationIds' | 'selectedOrganizationId'> | null | undefined): string[] {
  if (Array.isArray(ctx?.organizationIds) && ctx.organizationIds.length) {
    return ctx.organizationIds.filter((value): value is string => !!value)
  }
  return ctx?.selectedOrganizationId ? [ctx.selectedOrganizationId] : []
}

const resolveEnrichmentTenantScope = <TWhere extends Record<string, unknown>>(
  baseWhere: TWhere,
  ctx: Partial<Pick<CrudCtx, 'auth' | 'organizationScope'>> | null | undefined,
) => {
  const auth = ctx?.auth
  const scopedTenantId =
    auth?.isSuperAdmin === true && !auth.tenantId && ctx?.organizationScope?.tenantId
      ? ctx.organizationScope.tenantId
      : auth?.tenantId
  return resolveDetailTenantScope(baseWhere, {
    tenantId: scopedTenantId ?? null,
    isSuperAdmin: auth?.isSuperAdmin === true,
  })
}

const attachTags = async (payload: any, ctx: any) => {
  const items = Array.isArray(payload?.items) ? (payload.items as Array<Record<string, any>>) : []
  if (!items.length) return
  const ids = items
    .map((item) => (item && typeof item.id === 'string' ? item.id : null))
    .filter((id): id is string => !!id)
  if (!ids.length) return
  const em = ctx?.container?.resolve ? (ctx.container.resolve('em') as any) : null
  if (!em) return
  const baseWhere: Record<string, unknown> = {
    documentId: { $in: ids },
    documentKind: ctx?.bindingKind ?? null,
  }
  const orgIds = listOrganizationIds(ctx)
  if (orgIds.length) baseWhere.organizationId = { $in: orgIds }
  const tenantScope = resolveEnrichmentTenantScope(baseWhere, ctx)
  if (!tenantScope.allowed) return
  const assignments = await em.find(
    SalesDocumentTagAssignment,
    tenantScope.where,
    { populate: ['tag'] },
  )
  const grouped = new Map<string, Array<{ id: string; label: string; color: string | null }>>()
  assignments.forEach((assignment: any) => {
    const tag = assignment?.tag
    const documentId = assignment?.documentId
    if (!tag || typeof tag.id !== 'string' || typeof documentId !== 'string') return
    const entry = {
      id: tag.id,
      label: typeof tag.label === 'string' && tag.label.trim().length ? tag.label : tag.slug ?? tag.id,
      color: typeof tag.color === 'string' && tag.color.trim().length ? tag.color : null,
    }
    const list = grouped.get(documentId) ?? []
    list.push(entry)
    grouped.set(documentId, list)
  })
  items.forEach((item: Record<string, any>) => {
    const id = item && typeof item.id === 'string' ? item.id : null
    if (!id) return
    const list = grouped.get(id)
    if (list) item.tags = list
  })
}

// Runs on the cache-hit path too (like `attachChannelNames`), so a schedule change or a newly
// issued period is never served stale from the list cache.
export const attachRecurrences = async (
  payload: { items?: Array<Record<string, unknown>> },
  ctx: CrudCtx,
  kind: DocumentKind,
) => {
  const items = Array.isArray(payload?.items) ? payload.items : []
  const ids = items
    .map((item) => (item && typeof item.id === 'string' ? item.id : null))
    .filter((id): id is string => !!id)
  if (!ids.length) return
  const em = ctx?.container?.resolve ? (ctx.container.resolve('em') as EntityManager) : null
  if (!em) return
  const tenantId = ctx?.auth?.tenantId ?? null
  if (!tenantId) return
  const scope = { tenantId, organizationId: ctx?.selectedOrganizationId ?? ctx?.auth?.orgId ?? null }
  const orgIds = listOrganizationIds(ctx)
  const scoped = orgIds.length ? { tenantId, organizationId: { $in: orgIds } } : { tenantId }
  const byDocument = new Map<string, Record<string, unknown>>()
  if (kind === 'order') {
    const periodOrders = em.getKysely<{
      sales_recurring_periods: { order_id: string; tenant_id: string; organization_id: string }
    }>()
      .selectFrom('sales_recurring_periods')
      .select('order_id')
      .distinct()
      .where('order_id', 'in', ids)
      .where('tenant_id', '=', tenantId)
    const [recurrences, periods] = await Promise.all([
      findWithDecryption(em, SalesOrderRecurrence, { orderId: { $in: ids }, ...scoped, deletedAt: null }, undefined, scope),
      (orgIds.length ? periodOrders.where('organization_id', 'in', orgIds) : periodOrders).execute(),
    ])
    const invoiced = new Set(periods.map((period) => period.order_id))
    recurrences.forEach((recurrence) => {
      const orderId = recurrence.orderId
      byDocument.set(orderId, {
        ...toRecurrenceResponse(snapshotOrderRecurrence(recurrence)),
        locked: invoiced.has(orderId),
      })
    })
  } else {
    const recurrences = await findWithDecryption(
      em,
      SalesQuoteRecurrence,
      { quote: { $in: ids }, ...scoped },
      undefined,
      scope,
    )
    recurrences.forEach((recurrence) => {
      byDocument.set(recurrence.quote.id, {
        ...toRecurrenceResponse(snapshotQuoteRecurrence(recurrence)),
        locked: false,
      })
    })
  }
  items.forEach((item) => {
    if (!item || typeof item.id !== 'string') return
    item.recurrence = byDocument.get(item.id) ?? null
  })
}

// Liveness note: this hook runs BEFORE the CRUD list cache stores the payload, so `channelName`
// and `channelCode` are embedded in the cached entry. What keeps them fresh is that the hook also
// runs on the cache-HIT path (shared/lib/crud/factory.ts:1683) and reassigns both fields
// unconditionally for every item carrying a channel id. Anything that later skips this hook on a
// hit — the way `skipEnrichersOnCacheHit` does for record-pure enrichers — would start serving the
// stale names baked into the entry.
// The grid projection leaves `metadata` out (#2233), so the document's own "Send to" address is
// read separately. Only `metadata` is loaded, for the rows of this page.
export const attachContactEmails = async (
  entity: DocumentBinding['entity'],
  payload: { items?: Array<Record<string, unknown>> },
  ctx: CrudCtx,
) => {
  const items = Array.isArray(payload?.items) ? payload.items : []
  if (!items.length) return
  const snapshotEmail = (item: Record<string, unknown>) =>
    resolveCustomerEmail(normalizeJsonRecord(item.customerSnapshot))
  const missingMetadataIds = items
    .filter((item) => !item.metadata && typeof item.id === 'string')
    .map((item) => item.id as string)
  const metadataById = new Map<string, Record<string, unknown> | null>()
  const em = ctx?.container?.resolve ? (ctx.container.resolve('em') as EntityManager) : null
  if (missingMetadataIds.length && em) {
    const baseWhere: Record<string, unknown> = { id: { $in: missingMetadataIds }, deletedAt: null }
    const orgIds =
      Array.isArray(ctx?.organizationIds) && ctx.organizationIds.length
        ? ctx.organizationIds.filter((val: string | null) => !!val)
        : ctx?.selectedOrganizationId
          ? [ctx.selectedOrganizationId]
          : []
    if (orgIds.length) baseWhere.organizationId = { $in: orgIds }
    const tenantScope = resolveEnrichmentTenantScope(baseWhere, ctx)
    if (tenantScope.allowed) {
      const records = await findWithDecryption(
        em,
        entity as typeof SalesQuote,
        tenantScope.where as never,
        { fields: ['id', 'metadata', 'tenantId', 'organizationId'] as never },
        {
          tenantId: tenantScope.tenantId,
          organizationId: ctx?.selectedOrganizationId ?? ctx?.auth?.orgId ?? null,
        },
      )
      records.forEach((record) => metadataById.set(record.id, normalizeJsonRecord(record.metadata)))
    }
  }
  items.forEach((item) => {
    const metadata = item.metadata
      ? normalizeJsonRecord(item.metadata)
      : metadataById.get(item.id as string) ?? null
    item.contactEmail = readDocumentEmail(metadata) ?? snapshotEmail(item)
  })
}

async function attachPrimaryAddressCustomValues(
  entity: DocumentBinding['entity'],
  payload: { items?: Array<Record<string, unknown>> },
  ctx: CrudCtx & { query?: ListQuery },
) {
  if (!ctx.query?.id || ctx.query.format) return
  const id = ctx.query.id.toLowerCase()
  const item = payload.items?.find((entry) => entry.id === id)
  const tenantId = ctx.auth?.tenantId
  const organizationId = item?.organizationId
  if (!item || !tenantId || typeof organizationId !== 'string') return
  const scope = { tenantId, organizationId }
  const em = ctx.container.resolve<EntityManager>('em')
  const records = await findWithDecryption(
    em, entity as typeof SalesQuote,
    { id, ...scope },
    { fields: ['id', 'tenantId', 'organizationId', 'addressCustomValues'] },
    scope,
  )
  const values = records[0]?.addressCustomValues
  if (values == null) return
  const definitions = await loadAddressCustomFieldDefinitions(em, { ...scope, entityId: E.sales.sales_document_address })
  Object.assign(item, serializePrimaryAddressValues(values, definitions))
}

async function attachLineSubtotals(
  kind: DocumentKind,
  payload: { items?: Array<Record<string, unknown>> },
  ctx: CrudCtx & { query?: ListQuery },
) {
  if (!ctx.query?.id || ctx.query.format) return
  const id = ctx.query.id.toLowerCase()
  const item = payload.items?.find((entry) => typeof entry.id === 'string' && entry.id.toLowerCase() === id)
  if (!item || item.totalsMode === 'external') return
  const organizationId = typeof item.organizationId === 'string' ? item.organizationId : null
  const currencyCode = typeof item.currencyCode === 'string' ? item.currencyCode : null
  if (!organizationId || !currencyCode) return
  const tenantScope = resolveEnrichmentTenantScope({ id }, ctx)
  if (!tenantScope.allowed) return
  const itemTenantId = typeof item.tenantId === 'string' ? item.tenantId : null
  if (tenantScope.tenantId && itemTenantId && itemTenantId !== tenantScope.tenantId) return
  const tenantId = tenantScope.tenantId ?? itemTenantId
  if (!tenantId) return
  const em = ctx.container?.resolve ? (ctx.container.resolve('em') as EntityManager) : null
  if (!em) return
  const subtotals = await computeDocumentLineSubtotals({
    container: ctx.container,
    em,
    kind,
    documentId: String(item.id),
    currencyCode,
    scope: { tenantId, organizationId },
  })
  if (!subtotals) return
  item.lineSubtotalNet = subtotals.lineSubtotalNet
  item.lineSubtotalGross = subtotals.lineSubtotalGross
}

export const attachChannelNames = async (
  payload: { items?: Array<Record<string, unknown>> },
  ctx: CrudCtx,
) => {
  const items = Array.isArray(payload?.items) ? payload.items : []
  if (!items.length) return
  const channelIds = Array.from(
    new Set(
      items
        .map((item) => (item && typeof item.channelId === 'string' ? item.channelId : null))
        .filter((value): value is string => !!value)
    )
  )
  if (!channelIds.length) return
  const em = ctx?.container?.resolve ? (ctx.container.resolve('em') as EntityManager) : null
  if (!em) return

  const baseWhere: Record<string, unknown> = { id: { $in: channelIds } }
  const orgIds = listOrganizationIds(ctx)
  if (orgIds.length) baseWhere.organizationId = { $in: orgIds }
  const tenantScope = resolveEnrichmentTenantScope(baseWhere, ctx)
  if (!tenantScope.allowed) return

  // Only `name` and `code` are read. Without this projection the query loads the whole channel row,
  // and `sales/encryption.ts` declares eight of its columns encrypted (contact email/phone, the
  // address block) — so every documents-list request would decrypt PII it never renders, on the
  // cache-hit path too.
  const channels = await findWithDecryption(
    em,
    SalesChannel,
    tenantScope.where,
    { fields: ['id', 'name', 'code'] },
    {
      tenantId: tenantScope.tenantId,
      organizationId: ctx?.selectedOrganizationId ?? ctx?.auth?.orgId ?? null,
    }
  )
  const byId = new Map(channels.map((channel) => [channel.id, channel]))
  items.forEach((item) => {
    if (!item || typeof item.channelId !== 'string') return
    const channel = byId.get(item.channelId)
    item.channelName = channel?.name ?? null
    item.channelCode = channel?.code ?? null
  })
}

export function buildDocumentCrudOptions(binding: DocumentBinding) {
  const numberColumn = binding.numberField === 'orderNumber' ? 'order_number' : 'quote_number'
  const createSchema = binding.kind === 'order' ? orderCreateSchema : quoteCreateSchema

  const routeMetadata = {
    GET: { requireAuth: true, requireFeatures: [binding.viewFeature] },
    POST: { requireAuth: true, requireFeatures: [binding.manageFeature] },
    PUT: { requireAuth: true, requireFeatures: [binding.manageFeature] },
    DELETE: { requireAuth: true, requireFeatures: [binding.manageFeature] },
  }

  const commonFields = [
    'id',
    numberColumn,
    'status',
    'status_entry_id',
    'customer_entity_id',
    'customer_contact_id',
    'billing_address_id',
    'shipping_address_id',
    'customer_snapshot',
    'billing_address_snapshot',
    'shipping_address_snapshot',
    'shipping_method_id',
    'shipping_method_code',
    'shipping_method_snapshot',
    'payment_method_id',
    'payment_method_code',
    'payment_method_snapshot',
    'customer_reference',
    'metadata',
    'external_reference',
    'currency_code',
    'comments',
    'channel_id',
    'placed_at',
    'line_item_count',
    'subtotal_net_amount',
    'subtotal_gross_amount',
    'tax_total_amount',
    'discount_total_amount',
    'grand_total_net_amount',
    'grand_total_gross_amount',
    'totals_snapshot',
    'organization_id',
    'tenant_id',
    'created_at',
    'updated_at',
  ]

  const orderOnlyFields = [
    'expected_delivery_at',
    'totals_mode',
    'shipping_net_amount',
    'shipping_gross_amount',
    'surcharge_total_amount',
    'paid_total_amount',
    'refunded_total_amount',
    'outstanding_amount',
  ]

  const quoteOnlyFields = ['valid_from', 'valid_until']

  const listFields = [
    ...commonFields,
    ...(binding.kind === 'order' ? orderOnlyFields : quoteOnlyFields),
  ]

  // Large JSONB snapshot/payload columns that only the detail page renders. The
  // grid never reads them, so selecting them for list pages fetches and decrypts
  // blobs over the wire for nothing (#2233). `customer_snapshot` is intentionally
  // kept because the grid derives the customer name/email column from it.
  const detailOnlyProjectionFields = new Set([
    'billing_address_snapshot',
    'shipping_address_snapshot',
    'shipping_method_snapshot',
    'payment_method_snapshot',
    'totals_snapshot',
    'metadata',
  ])

  const gridFields = listFields.filter((field) => !detailOnlyProjectionFields.has(field))

  // The detail page fetches a single document through this same list route with an
  // `?id=` filter (there is no separate detail endpoint), so it needs the full
  // projection. Grid listings (no `id`) use the trimmed projection.
  const resolveListFields = (query: ListQuery) =>
    query && typeof query.id === 'string' && query.id.length ? listFields : gridFields

  return {
    metadata: routeMetadata,
    orm: {
      entity: binding.entity as any,
      idField: 'id',
      orgField: 'organizationId',
      tenantField: 'tenantId',
      softDeleteField: 'deletedAt',
    },
    indexer: {
      entityType: binding.entityId,
    },
    enrichers: { entityId: binding.entityId },
    list: {
      schema: listSchema,
      disableListCacheForQuery: (query: ListQuery) => Boolean(query.id),
      entityId: binding.entityId,
      fields: (query: ListQuery) => resolveListFields(query),
      sortFieldMap: buildSortMap(numberColumn, binding.kind),
      buildFilters: async (query: any) => buildFilters(query, numberColumn, binding.kind),
      cacheScope: ({ search }: Pick<ListQuery, 'search'>) =>
        binding.kind === 'order' && search?.trim() ? null : undefined,
      decorateCustomFields: { entityIds: [binding.entityId] },
      joins: [
        {
          alias: 'tag_assignments',
          table: 'sales_document_tag_assignments',
          from: { field: 'id' },
          to: { field: 'document_id' },
          type: 'left' as const,
        },
      ],
      transformItem: (item: any) => {
        const toNumber = (value: unknown): number | null => {
          if (typeof value === 'number') return Number.isNaN(value) ? null : value
          if (typeof value === 'string' && value.trim().length) {
            const parsed = Number(value)
            return Number.isNaN(parsed) ? null : parsed
          }
          return null
        }
        const toExact = (value: unknown): string | null => {
          const parsed = parseDecimal(value)
          return parsed ? decimalToString(parsed) : null
        }
        const base = {
          id: item.id,
          [binding.numberField]: item[numberColumn] ?? null,
          status: item.status ?? null,
          statusEntryId: item.status_entry_id ?? null,
          customerEntityId: item.customer_entity_id ?? null,
          customerContactId: item.customer_contact_id ?? null,
          billingAddressId: item.billing_address_id ?? null,
          shippingAddressId: item.shipping_address_id ?? null,
          shippingMethodId: item.shipping_method_id ?? null,
          shippingMethodCode: item.shipping_method_code ?? null,
          shippingMethodSnapshot: sanitizeMethodSnapshot('shipping', normalizeJsonRecord(item.shipping_method_snapshot)),
          paymentMethodId: item.payment_method_id ?? null,
          paymentMethodCode: item.payment_method_code ?? null,
          paymentMethodSnapshot: sanitizeMethodSnapshot('payment', normalizeJsonRecord(item.payment_method_snapshot)),
          currencyCode: item.currency_code ?? null,
          channelId: item.channel_id ?? null,
          externalReference: item.external_reference ?? null,
          customerReference: item.customer_reference ?? null,
          placedAt: item.placed_at ?? null,
          expectedDeliveryAt: item.expected_delivery_at ?? null,
          comment: item.comments ?? null,
          validFrom: item.valid_from ?? null,
          validUntil: item.valid_until ?? null,
          lineItemCount: toNumber(item.line_item_count),
          subtotalNetAmount: toNumber(item.subtotal_net_amount),
          subtotalNetAmountExact: toExact(item.subtotal_net_amount),
          subtotalGrossAmount: toNumber(item.subtotal_gross_amount),
          subtotalGrossAmountExact: toExact(item.subtotal_gross_amount),
          discountTotalAmount: toNumber(item.discount_total_amount),
          discountTotalAmountExact: toExact(item.discount_total_amount),
          taxTotalAmount: toNumber(item.tax_total_amount),
          taxTotalAmountExact: toExact(item.tax_total_amount),
          shippingNetAmount: toNumber(item.shipping_net_amount),
          shippingNetAmountExact: toExact(item.shipping_net_amount),
          shippingGrossAmount: toNumber(item.shipping_gross_amount),
          shippingGrossAmountExact: toExact(item.shipping_gross_amount),
          surchargeTotalAmount: toNumber(item.surcharge_total_amount),
          surchargeTotalAmountExact: toExact(item.surcharge_total_amount),
          grandTotalNetAmount: toNumber(item.grand_total_net_amount),
          grandTotalNetAmountExact: toExact(item.grand_total_net_amount),
          grandTotalGrossAmount: toNumber(item.grand_total_gross_amount),
          grandTotalGrossAmountExact: toExact(item.grand_total_gross_amount),
          paidTotalAmount: toNumber(item.paid_total_amount),
          paidTotalAmountExact: toExact(item.paid_total_amount),
          refundedTotalAmount: toNumber(item.refunded_total_amount),
          refundedTotalAmountExact: toExact(item.refunded_total_amount),
          outstandingAmount: toNumber(item.outstanding_amount),
          outstandingAmountExact: toExact(item.outstanding_amount),
          ...(binding.kind === 'order' ? { totalsMode: item.totals_mode ?? 'computed' } : {}),
          customerSnapshot: normalizeJsonRecord(item.customer_snapshot),
          billingAddressSnapshot: normalizeJsonRecord(item.billing_address_snapshot),
          shippingAddressSnapshot: normalizeJsonRecord(item.shipping_address_snapshot),
          metadata: normalizeJsonRecord(item.metadata),
          organizationId: item.organization_id ?? null,
          tenantId: item.tenant_id ?? null,
          createdAt: item.created_at,
          updatedAt: item.updated_at,
        }
        const cfEntries = extractAllCustomFieldEntries(item as Record<string, unknown>)
        const normalized = { ...base }
        Object.keys(normalized).forEach((key) => {
          if (key.startsWith('cf:')) delete (normalized as any)[key]
        })
        return Object.keys(cfEntries).length ? { ...normalized, ...cfEntries } : normalized
      },
    },
    actions: {
      create: {
        commandId: binding.createCommandId,
        schema: rawBodySchema,
        mapInput: async ({ raw, ctx }: { raw: unknown; ctx: CrudCtx }) => {
          const { translate } = await resolveTranslations()
          const { base, custom } = splitCustomFieldPayload(raw ?? {})
          const payload = Object.keys(custom).length ? { ...base, customFields: custom } : base
          return withExactDocumentInput(parseScopedCommandInput(createSchema, payload, ctx, translate), payload)
        },
        response: ({ result }: { result?: DocumentCreateResult | null }) => {
          const recurrence = mapWriteRecurrence(result)
          return {
            id: result?.orderId ?? result?.quoteId ?? result?.id ?? null,
            ...(recurrence ? { recurrence } : {}),
            ...(binding.kind === 'order' && Array.isArray(result?.warnings)
              ? { warnings: result.warnings }
              : {}),
            ...(result?.duplicate ? { duplicate: true } : {}),
          }
        },
        status: 201,
      },
      update: {
        commandId: binding.updateCommandId,
        schema: rawBodySchema,
        mapInput: async ({ raw, ctx }: { raw: unknown; ctx: CrudCtx }) => {
          const { translate } = await resolveTranslations()
          const { base, custom } = splitCustomFieldPayload(raw ?? {})
          const payload = Object.keys(custom).length ? { ...base, customFields: custom } : base
          return withExactDocumentInput(parseScopedCommandInput(documentUpdateSchema, payload, ctx, translate), payload)
        },
        response: ({ result }: { result: (DocumentRecurrenceResult & { order?: SalesOrder; quote?: SalesQuote }) | null }) => ({
          ...mapUpdateResponse(result?.order ?? result?.quote ?? result),
          recurrence: mapWriteRecurrence(result),
        }),
      },
      delete: {
        commandId: binding.deleteCommandId,
        schema: rawBodySchema,
        mapInput: async ({ parsed, ctx }: { parsed: any; ctx: CrudCtx }) => {
          const { translate } = await resolveTranslations()
          const id = resolveCrudRecordId(parsed, ctx, translate)
          return { id }
        },
        response: () => ({ ok: true }),
      },
    },
    hooks: {
      afterList: async (
        payload: { items?: Array<Record<string, unknown>> },
        ctx: CrudCtx & { query?: ListQuery },
      ) => {
        sanitizeDocumentMethodSnapshots(payload)
        await attachTags(payload, { ...ctx, bindingKind: binding.kind })
        await attachChannelNames(payload, ctx)
        await attachRecurrences(payload, ctx, binding.kind)
        await attachContactEmails(binding.entity, payload, ctx)
        await attachPrimaryAddressCustomValues(binding.entity, payload, ctx)
        await attachLineSubtotals(binding.kind, payload, ctx)
        const documentId = ctx.query?.id
        const item = documentId ? payload.items?.find((candidate) => candidate.id === documentId) : undefined
        if (!item) return
        item.canManageRecurrence = Boolean(
          ctx.auth?.sub && typeof item.tenantId === 'string' && typeof item.organizationId === 'string'
            && await ctx.container.resolve<RbacService>('rbacService').userHasAllFeatures(
              ctx.auth.sub,
              [binding.manageFeature],
              { tenantId: item.tenantId, organizationId: item.organizationId },
            ),
        )
      },
    },
  }
}

const recurrenceResponseSchema = z.object({
  frequency: z.enum(SALES_RECURRENCE_FREQUENCIES),
  startsOn: z.string(),
  anchorDay: z.number().int().nullable(),
  periodCount: z.number().int().nullable(),
  endsOn: z.string().nullable(),
  nextInvoiceOn: z.string().nullable(),
  status: z.enum(SALES_ORDER_RECURRENCE_STATUSES).nullable(),
  scheduleVersion: z.number().int().nullable(),
  locked: z.boolean(),
})

export const orderStatusConflictResponseSchema = z.object({
  error: z.string(),
  code: z.literal('order_status_conflict'),
  currentStatus: z.string().nullable(),
  currentStatusEntryId: z.string().uuid().nullable(),
})

export const orderEventNotEnqueuedResponseSchema = z.object({
  error: z.string(),
  code: z.literal('order_event_not_enqueued'),
})

const orderUpdateErrors = [
  {
    status: 409,
    description: 'expectedStatusEntryId did not match the status read under the order row lock; nothing was written. A cancel that finds the order already cancelled re-enqueues sales.order.cancelled before this answer.',
    schema: orderStatusConflictResponseSchema,
  },
  {
    status: 503,
    description: 'A fenced cancel could not enqueue sales.order.cancelled. The status change is committed; retrying the same request re-enqueues the event and answers 409 order_status_conflict once it is accepted.',
    schema: orderEventNotEnqueuedResponseSchema,
  },
]

const duplicateCreateResponseField = z
  .boolean()
  .optional()
  .describe('Set on a create replayed with an already-recorded creationKey: the existing document id, nothing written.')

export function buildDocumentOpenApi(binding: DocumentBinding) {
  const createSchema = binding.kind === 'order' ? orderCreateSchema : quoteCreateSchema
  const itemSchema = z.object({
    id: z.string().uuid(),
    [binding.numberField]: z.string().nullable(),
    status: z.string().nullable(),
    statusEntryId: z.string().uuid().nullable().optional(),
    customerEntityId: z.string().uuid().nullable(),
    customerContactId: z.string().uuid().nullable(),
    billingAddressId: z.string().uuid().nullable(),
    shippingAddressId: z.string().uuid().nullable(),
    customerReference: z.string().nullable().optional(),
    externalReference: z.string().nullable().optional(),
    comment: z.string().nullable().optional(),
    placedAt: z.string().nullable().optional(),
    expectedDeliveryAt: z.string().nullable().optional(),
    customerSnapshot: z.record(z.string(), z.unknown()).nullable().optional(),
    billingAddressSnapshot: z.record(z.string(), z.unknown()).nullable().optional(),
    shippingAddressSnapshot: z.record(z.string(), z.unknown()).nullable().optional(),
    billingAddressCustomValues: addressCustomValuesSchema.optional(),
    shippingAddressCustomValues: addressCustomValuesSchema.optional(),
    shippingMethodId: z.string().uuid().nullable().optional(),
    shippingMethodCode: z.string().nullable().optional(),
    shippingMethodSnapshot: z.record(z.string(), z.unknown()).nullable().optional(),
    paymentMethodId: z.string().uuid().nullable().optional(),
    paymentMethodCode: z.string().nullable().optional(),
    paymentMethodSnapshot: z.record(z.string(), z.unknown()).nullable().optional(),
    currencyCode: z.string().nullable(),
    channelId: z.string().uuid().nullable(),
    channelName: z.string().nullable().optional(),
    channelCode: z.string().nullable().optional(),
    contactEmail: z.string().nullable().optional(),
    organizationId: z.string().uuid().nullable(),
    tenantId: z.string().uuid().nullable(),
    validFrom: z.string().nullable().optional(),
    validUntil: z.string().nullable().optional(),
    lineItemCount: z.number().nullable().optional(),
    subtotalNetAmount: z.number().nullable().optional(),
    subtotalNetAmountExact: z.string().nullable().optional(),
    subtotalGrossAmount: z.number().nullable().optional(),
    subtotalGrossAmountExact: z.string().nullable().optional(),
    lineSubtotalNet: moneyInputSchema.nullable().optional().describe('Pre-adjustment exact net sum of active document lines. Returned on single-document reads for computed documents.'),
    lineSubtotalGross: moneyInputSchema.nullable().optional().describe('Pre-adjustment exact gross sum of active document lines. Returned on single-document reads for computed documents.'),
    discountTotalAmount: z.number().nullable().optional(),
    discountTotalAmountExact: z.string().nullable().optional(),
    taxTotalAmount: z.number().nullable().optional(),
    taxTotalAmountExact: z.string().nullable().optional(),
    shippingNetAmount: z.number().nullable().optional(),
    shippingNetAmountExact: z.string().nullable().optional(),
    shippingGrossAmount: z.number().nullable().optional(),
    shippingGrossAmountExact: z.string().nullable().optional(),
    surchargeTotalAmount: z.number().nullable().optional(),
    surchargeTotalAmountExact: z.string().nullable().optional(),
    grandTotalNetAmount: z.number().nullable().optional(),
    grandTotalNetAmountExact: z.string().nullable().optional(),
    grandTotalGrossAmount: z.number().nullable().optional(),
    grandTotalGrossAmountExact: z.string().nullable().optional(),
    paidTotalAmount: z.number().nullable().optional(),
    paidTotalAmountExact: z.string().nullable().optional(),
    refundedTotalAmount: z.number().nullable().optional(),
    refundedTotalAmountExact: z.string().nullable().optional(),
    outstandingAmount: z.number().nullable().optional(),
    outstandingAmountExact: z.string().nullable().optional(),
    totalsMode: z.enum(['computed', 'external']).optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
    customFields: z.record(z.string(), z.unknown()).optional(),
    customValues: z.record(z.string(), z.unknown()).optional(),
    recurrence: recurrenceResponseSchema.nullable().optional(),
    canManageRecurrence: z.boolean().optional().describe('Whether the current user may manage this document in its organization. Returned on reads filtered by document ID.'),
  })

  const listResponseSchema = createPagedListResponseSchema(itemSchema)

  return createSalesCrudOpenApi({
    resourceName: binding.kind === 'order' ? 'Order' : 'Quote',
    querySchema: listSchema,
    listResponseSchema,
    create: {
      schema: createSchema,
      responseSchema: binding.kind === 'order'
        ? z.object({
            id: z.string().uuid().nullable(),
            recurrence: recurrenceResponseSchema.optional(),
            warnings: z.array(z.object({
              code: z.literal(ORDER_PAYMENT_LEDGER_WARNING_CODE),
              fields: z.array(z.enum(ORDER_PAYMENT_LEDGER_FIELDS)),
            })).optional(),
            duplicate: duplicateCreateResponseField,
          })
        : z.object({
            id: z.string().uuid().nullable(),
            recurrence: recurrenceResponseSchema.optional(),
            duplicate: duplicateCreateResponseField,
          }),
      description: binding.kind === 'order'
        ? 'Creates a new sales order. paidTotalAmount, refundedTotalAmount, and outstandingAmount are deprecated compatibility inputs: supplied values are ignored and reported in warnings. Record payments through sales.payments.create or POST /api/sales/payments.'
        : 'Creates a new sales quote.',
    },
    update: {
      schema: documentUpdateSchema,
      responseSchema: itemSchema.partial().extend({
        id: z.string().uuid().nullable(),
        recurrence: recurrenceResponseSchema.nullable(),
      }).passthrough(),
      description: 'Updates the document and returns its persisted recurrence, or null if none is configured.',
      ...(binding.kind === 'order' ? { errors: orderUpdateErrors } : {}),
    },
    del: {
      schema: defaultDeleteRequestSchema,
      responseSchema: z.object({ ok: z.boolean() }),
      description: `Deletes a sales ${binding.kind}.`,
    },
  })
}

// Compatibility wrapper
export function createDocumentCrudRoute(binding: DocumentBinding) {
  const crud = makeCrudRoute(buildDocumentCrudOptions(binding))
  const { GET, POST, PUT, DELETE } = crud
  return { GET, POST, PUT, DELETE, openApi: buildDocumentOpenApi(binding), metadata: crud.metadata }
}
