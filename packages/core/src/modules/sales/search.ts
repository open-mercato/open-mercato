import type { EntityManager } from '@mikro-orm/postgresql'
import type {
  SearchBuildContext,
  SearchIndexSource,
  SearchModuleConfig,
  SearchResult,
  SearchResultPresenter,
  SearchResultVisibilityContext,
} from '@open-mercato/shared/modules/search'
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { decimalToString, parseDecimal } from '@open-mercato/shared/lib/decimal'
import { omitAddressIndexValues } from '@open-mercato/core/modules/entities/lib/addressCustomFieldPolicy'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'

type SalesDocumentKind = 'order' | 'quote' | 'invoice' | 'credit_memo'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const SALES_DOCUMENT_VIEW_FEATURE_BY_KIND: Record<SalesDocumentKind, string> = {
  order: 'sales.orders.view',
  quote: 'sales.quotes.view',
  invoice: 'sales.invoices.manage',
  credit_memo: 'sales.credit_memos.manage',
}

type ContainerLike = { resolve: <T = unknown>(name: string) => T }

type SalesAclData = {
  isSuperAdmin: boolean
  features: string[]
  organizations: string[] | null
}

type RbacServiceLike = {
  loadAcl: (
    userId: string,
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<SalesAclData>
}

function isContainerLike(value: unknown): value is ContainerLike {
  return typeof value === 'object' && value !== null && typeof (value as { resolve?: unknown }).resolve === 'function'
}

function isOrganizationVisible(ctx: SearchResultVisibilityContext, organizationId: string | null): boolean {
  if (!organizationId) return false
  if (ctx.organizationId) return organizationId === ctx.organizationId
  if (Array.isArray(ctx.organizationIds)) return ctx.organizationIds.includes(organizationId)
  return true
}

function isValidRbacSubject(sub: unknown): sub is string {
  if (typeof sub !== 'string' || sub.length === 0) return false
  if (sub.startsWith('api_key:')) {
    return UUID_PATTERN.test(sub.slice('api_key:'.length))
  }
  return UUID_PATTERN.test(sub)
}

function resolveSalesDocumentViewFeature(kind: unknown): string | null {
  if (kind === 'order' || kind === 'quote' || kind === 'invoice' || kind === 'credit_memo') {
    return SALES_DOCUMENT_VIEW_FEATURE_BY_KIND[kind]
  }
  return null
}

async function filterVisibleSalesPolymorphicRecords(
  ctx: SearchResultVisibilityContext,
  loadRows: (
    em: EntityManager,
    ids: string[],
    tenantId: string,
    decryptionScope: { tenantId: string; organizationId: string | null },
  ) => Promise<Array<{ id: string; tenantId: string; organizationId: string | null; kind: unknown }>>,
): Promise<SearchResult[]> {
  const container = ctx.viewer.container
  if (!isContainerLike(container)) {
    throw new Error('[internal] Sales visibility check requires a request container')
  }
  const auth = ctx.viewer.auth
  if (!isValidRbacSubject(auth.sub)) return []
  const isApiKeySubject = auth.isApiKey === true || auth.sub.startsWith('api_key:')
  if (isApiKeySubject && auth.tenantId !== ctx.tenantId) return []
  if (!ctx.organizationId && Array.isArray(ctx.organizationIds) && ctx.organizationIds.length === 0) return []

  const recordIds = Array.from(
    new Set(ctx.results.map((result) => result.recordId).filter((id) => UUID_PATTERN.test(id))),
  )
  if (!recordIds.length) return []

  const em = container.resolve<EntityManager>('em')
  const rbac = container.resolve<RbacServiceLike>('rbacService')
  if (!rbac || typeof rbac.loadAcl !== 'function') {
    throw new Error('[internal] Sales visibility check requires rbacService')
  }

  const decryptionScope = { tenantId: ctx.tenantId, organizationId: ctx.organizationId ?? null }
  const rows = await loadRows(em, recordIds, ctx.tenantId, decryptionScope)
  if (!rows.length) return []

  const aclByOrg = new Map<string, Promise<SalesAclData>>()
  const loadOrgAcl = (organizationId: string): Promise<SalesAclData> => {
    let pending = aclByOrg.get(organizationId)
    if (!pending) {
      pending = rbac.loadAcl(auth.sub, { tenantId: ctx.tenantId, organizationId })
      aclByOrg.set(organizationId, pending)
    }
    return pending
  }

  const visibleIds = new Set<string>()
  for (const row of rows) {
    if (row.tenantId !== ctx.tenantId) continue
    const organizationId = row.organizationId ?? null
    if (!organizationId || !isOrganizationVisible(ctx, organizationId)) continue
    const requiredFeature = resolveSalesDocumentViewFeature(row.kind)
    if (!requiredFeature) continue
    const acl = await loadOrgAcl(organizationId)
    if (typeof acl?.isSuperAdmin !== 'boolean' || !Array.isArray(acl.features)) {
      throw new Error('[internal] Invalid ACL data during sales visibility check')
    }
    if (auth.tenantId !== ctx.tenantId && !acl.isSuperAdmin) {
      continue
    }
    if (
      !acl.isSuperAdmin
      && Array.isArray(acl.organizations)
      && !acl.organizations.includes(organizationId)
      && !acl.organizations.includes('__all__')
    ) {
      continue
    }
    if (
      authorizeFeatures([requiredFeature], {
        grantedFeatures: acl.features,
        unrestricted: acl.isSuperAdmin,
      })
    ) {
      visibleIds.add(row.id)
    }
  }

  return ctx.results.filter((result) => visibleIds.has(result.recordId))
}

/**
 * Keep only `sales:sales_note` search hits whose `contextType` (`order`, `quote`,
 * `invoice`, `credit_memo`) the viewer is authorized to view in that row's
 * organization via live RBAC evaluation. Unknown kinds and missing rows fail closed.
 */
export async function filterVisibleSalesNotes(ctx: SearchResultVisibilityContext): Promise<SearchResult[]> {
  return filterVisibleSalesPolymorphicRecords(ctx, async (em, ids, tenantId, decryptionScope) => {
    const { SalesNote } = await import('./data/entities')
    const notes = await findWithDecryption(
      em,
      SalesNote,
      { id: { $in: ids }, tenantId, deletedAt: null },
      { fields: ['id', 'tenantId', 'organizationId', 'contextType'] },
      decryptionScope,
    )
    return notes.map((note) => ({
      id: note.id,
      tenantId: note.tenantId,
      organizationId: note.organizationId ?? null,
      kind: note.contextType,
    }))
  })
}

/**
 * Keep only `sales:sales_document_address` search hits whose `documentKind`
 * (`order`, `quote`, `invoice`, `credit_memo`) the viewer is authorized to view
 * in that row's organization via live RBAC evaluation. Unknown kinds fail closed.
 */
export async function filterVisibleSalesDocumentAddresses(ctx: SearchResultVisibilityContext): Promise<SearchResult[]> {
  return filterVisibleSalesPolymorphicRecords(ctx, async (em, ids, tenantId, decryptionScope) => {
    const { SalesDocumentAddress } = await import('./data/entities')
    const addresses = await findWithDecryption(
      em,
      SalesDocumentAddress,
      { id: { $in: ids }, tenantId, deletedAt: null },
      { fields: ['id', 'tenantId', 'organizationId', 'documentKind'] },
      decryptionScope,
    )
    return addresses.map((address) => ({
      id: address.id,
      tenantId: address.tenantId,
      organizationId: address.organizationId ?? null,
      kind: address.documentKind,
    }))
  })
}

const SALES_CONFIG_URL = '/backend/config/sales'
const SALES_CHANNELS_URL = '/backend/sales/channels'
const SALES_ORDERS_URL = '/backend/sales/orders'
const SALES_QUOTES_URL = '/backend/sales/quotes'

const SALES_DOCUMENT_CUSTOMER_SNAPSHOT_TOKEN_PATHS: readonly string[] = [
  'customer.displayName',
  'customer.companyName',
  'customer.legalName',
  'customer.name',
  'customer.firstName',
  'customer.lastName',
  'customer.primaryEmail',
  'customer.email',
  'customer.primaryPhone',
  'customer.phone',
  'customer.taxId',
  'customer.vatId',
  'customer.personProfile.firstName',
  'customer.personProfile.lastName',
  'customer.personProfile.preferredName',
  'customer.companyProfile.legalName',
  'customer.companyProfile.brandName',
  'contact.displayName',
  'contact.name',
  'contact.firstName',
  'contact.lastName',
  'contact.preferredName',
  'contact.primaryEmail',
  'contact.email',
  'contact.primaryPhone',
  'contact.phone',
  'displayName',
  'display_name',
  'companyName',
  'company_name',
  'legalName',
  'legal_name',
  'name',
  'firstName',
  'first_name',
  'lastName',
  'last_name',
  'primaryEmail',
  'primary_email',
  'email',
  'primaryPhone',
  'primary_phone',
  'phone',
  'taxId',
  'tax_id',
  'vatId',
  'vat_id',
]

const SALES_DOCUMENT_TOKEN_EXCLUDED_FIELDS: string[] = [
  'totals_snapshot',
  'shipping_method_snapshot',
  'payment_method_snapshot',
  'delivery_window_snapshot',
  'billing_address_snapshot',
  'shipping_address_snapshot',
  'address_custom_values',
  'metadata',
]

const SALES_DOCUMENT_TOTAL_FIELDS: string[] = [
  'currency_code',
  'subtotal_net_amount',
  'subtotal_gross_amount',
  'discount_total_amount',
  'tax_total_amount',
  'grand_total_net_amount',
  'grand_total_gross_amount',
]

const SALES_LINE_RETURNABLE_FIELDS: string[] = [
  'line_number',
  'status',
  'currency_code',
  'total_net_amount',
  'total_gross_amount',
]

const SALES_ADJUSTMENT_RETURNABLE_FIELDS: string[] = ['currency_code', 'amount_net', 'amount_gross']

function normalizeText(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : null
  }
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return null
}

function pickText(...candidates: Array<unknown>): string | null {
  for (const candidate of candidates) {
    const text = normalizeText(candidate)
    if (text) return text
  }
  return null
}

function readRecordText(record: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const text = normalizeText(record[key])
    if (text) return text
  }
  return null
}

function readObjectText(source: unknown, ...keys: string[]): string | null {
  if (!source || typeof source !== 'object') return null
  const record = source as Record<string, unknown>
  return readRecordText(record, ...keys)
}

function formatSubtitle(...parts: Array<unknown>): string | undefined {
  const text = parts
    .map((part) => normalizeText(part))
    .filter((value): value is string => Boolean(value))
  if (!text.length) return undefined
  return text.join(' · ')
}

function snippet(value: unknown, maxLength = 140): string | undefined {
  const text = normalizeText(value)
  if (!text) return undefined
  if (text.length <= maxLength) return text
  return `${text.slice(0, maxLength - 3)}...`
}

function appendLine(lines: string[], label: string, value: unknown) {
  if (value === null || value === undefined) return
  const text = Array.isArray(value)
    ? value.map((item) => normalizeText(item)).filter(Boolean).join(', ')
    : typeof value === 'object'
      ? JSON.stringify(value)
      : String(value)
  if (!text.trim()) return
  lines.push(`${label}: ${text}`)
}

function friendlyLabel(input: string): string {
  return input
    .replace(/^cf:/, '')
    .replace(/_/g, ' ')
    .replace(/([a-z])([A-Z])/g, (_match, firstChar, secondChar) => `${firstChar} ${secondChar}`)
    .replace(/\b\w/g, (character) => character.toUpperCase())
}

function appendCustomFieldLines(lines: string[], customFields: Record<string, unknown>) {
  for (const [key, value] of Object.entries(customFields)) {
    if (value === null || value === undefined) continue
    appendLine(lines, friendlyLabel(key), value)
  }
}

function buildIndexSource(
  ctx: SearchBuildContext,
  presenter: SearchResultPresenter,
  lines: string[],
  entityId?: string,
): SearchIndexSource | null {
  appendCustomFieldLines(lines, ctx.customFields)
  if (!lines.length) return null
  return {
    text: lines,
    presenter,
    checksumSource: {
      record: omitAddressIndexValues(entityId, ctx.record),
      customFields: ctx.customFields,
    },
  }
}

function buildOrderUrl(orderId: string | null): string | null {
  if (!orderId) return null
  return `${SALES_ORDERS_URL}/${encodeURIComponent(orderId)}`
}

function buildQuoteUrl(quoteId: string | null): string | null {
  if (!quoteId) return null
  return `${SALES_QUOTES_URL}/${encodeURIComponent(quoteId)}`
}

function resolveDocumentKind(record: Record<string, unknown>): SalesDocumentKind | null {
  const kind = readRecordText(record, 'document_kind', 'documentKind', 'context_type', 'contextType', 'kind')
  if (!kind) return null
  if (kind === 'order' || kind === 'quote' || kind === 'invoice' || kind === 'credit_memo') return kind
  return null
}

function resolveDocumentId(record: Record<string, unknown>): string | null {
  return readRecordText(record, 'document_id', 'documentId', 'context_id', 'contextId')
}

function resolveOrderId(record: Record<string, unknown>): string | null {
  return readRecordText(record, 'order_id', 'orderId')
}

function resolveQuoteId(record: Record<string, unknown>): string | null {
  return readRecordText(record, 'quote_id', 'quoteId')
}

function resolveDocumentUrl(kind: SalesDocumentKind | null, documentId: string | null): string | null {
  if (!documentId) return null
  if (kind === 'quote') return buildQuoteUrl(documentId)
  if (kind === 'order') return buildOrderUrl(documentId)
  return null
}

function resolveCustomerName(record: Record<string, unknown>): string | null {
  const snapshot = record.customer_snapshot ?? record.customerSnapshot
  const snapshotName = readObjectText(
    snapshot,
    'display_name',
    'displayName',
    'company_name',
    'companyName',
    'legal_name',
    'legalName',
    'name',
  )
  if (snapshotName) return snapshotName
  const firstName = readObjectText(snapshot, 'first_name', 'firstName')
  const lastName = readObjectText(snapshot, 'last_name', 'lastName')
  if (firstName || lastName) return `${firstName ?? ''} ${lastName ?? ''}`.trim()
  return readRecordText(record, 'customer_name', 'customerName')
}

function formatAmount(amount: unknown, currency: unknown): string | null {
  const parsedAmount = parseDecimal(amount)
  const amountText = parsedAmount ? decimalToString(parsedAmount) : normalizeText(amount)
  if (!amountText) return null
  const currencyText = normalizeText(currency)
  return currencyText ? `${amountText} ${currencyText}` : amountText
}

function buildDocumentTitle(label: string, number: string | null, fallbackId: string | null): string {
  if (number) return `${label} ${number}`
  if (fallbackId) return `${label} ${fallbackId}`
  return label
}

function buildOrderPresenter(
  translate: TranslateFn,
  record: Record<string, unknown>,
  customFields: Record<string, unknown>,
): SearchResultPresenter {
  const label = translate('sales.search.badge.order', 'Order')
  const title = buildDocumentTitle(
    label,
    readRecordText(record, 'order_number', 'orderNumber') ?? readRecordText(customFields, 'order_number', 'orderNumber'),
    readRecordText(record, 'id'),
  )
  const subtitle = formatSubtitle(
    resolveCustomerName(record),
    readRecordText(record, 'status'),
    readRecordText(record, 'fulfillment_status', 'fulfillmentStatus'),
    readRecordText(record, 'payment_status', 'paymentStatus'),
  )
  return { title, subtitle, icon: 'shopping-cart' }
}

function buildQuotePresenter(
  translate: TranslateFn,
  record: Record<string, unknown>,
  customFields: Record<string, unknown>,
): SearchResultPresenter {
  const label = translate('sales.search.badge.quote', 'Quote')
  const title = buildDocumentTitle(
    label,
    readRecordText(record, 'quote_number', 'quoteNumber') ?? readRecordText(customFields, 'quote_number', 'quoteNumber'),
    readRecordText(record, 'id'),
  )
  const subtitle = formatSubtitle(
    resolveCustomerName(record),
    readRecordText(record, 'status'),
    readRecordText(record, 'valid_until', 'validUntil'),
  )
  return { title, subtitle, icon: 'file-text' }
}

function buildInvoicePresenter(translate: TranslateFn, record: Record<string, unknown>): SearchResultPresenter {
  const label = translate('sales.search.badge.invoice', 'Invoice')
  const title = buildDocumentTitle(label, readRecordText(record, 'invoice_number', 'invoiceNumber'), readRecordText(record, 'id'))
  const subtitle = formatSubtitle(
    readRecordText(record, 'status'),
    readRecordText(record, 'due_date', 'dueDate'),
    formatAmount(readRecordText(record, 'grand_total_gross_amount', 'grandTotalGrossAmount'), record.currency_code ?? record.currencyCode),
  )
  return { title, subtitle, icon: 'receipt' }
}

function buildCreditMemoPresenter(translate: TranslateFn, record: Record<string, unknown>): SearchResultPresenter {
  const label = translate('sales.search.badge.creditMemo', 'Credit memo')
  const title = buildDocumentTitle(
    label,
    readRecordText(record, 'credit_memo_number', 'creditMemoNumber'),
    readRecordText(record, 'id'),
  )
  const subtitle = formatSubtitle(
    readRecordText(record, 'status'),
    formatAmount(readRecordText(record, 'grand_total_gross_amount', 'grandTotalGrossAmount'), record.currency_code ?? record.currencyCode),
  )
  return { title, subtitle, icon: 'file-minus' }
}

function buildShipmentPresenter(translate: TranslateFn, record: Record<string, unknown>): SearchResultPresenter {
  const label = translate('sales.search.badge.shipment', 'Shipment')
  const title = buildDocumentTitle(label, readRecordText(record, 'shipment_number', 'shipmentNumber'), readRecordText(record, 'id'))
  const tracking = record.tracking_numbers ?? record.trackingNumbers
  const subtitle = formatSubtitle(readRecordText(record, 'status'), Array.isArray(tracking) ? tracking.join(', ') : tracking)
  return { title, subtitle, icon: 'truck' }
}

function buildPaymentPresenter(translate: TranslateFn, record: Record<string, unknown>): SearchResultPresenter {
  const label = translate('sales.search.badge.payment', 'Payment')
  const title = buildDocumentTitle(label, readRecordText(record, 'payment_reference', 'paymentReference'), readRecordText(record, 'id'))
  const subtitle = formatSubtitle(
    formatAmount(readRecordText(record, 'amount'), record.currency_code ?? record.currencyCode),
    readRecordText(record, 'status'),
  )
  return { title, subtitle, icon: 'credit-card' }
}

function buildPaymentAllocationPresenter(translate: TranslateFn, record: Record<string, unknown>): SearchResultPresenter {
  const label = translate('sales.search.badge.paymentAllocation', 'Payment allocation')
  const title = buildDocumentTitle(label, null, readRecordText(record, 'id'))
  const subtitle = formatSubtitle(formatAmount(readRecordText(record, 'amount'), record.currency_code ?? record.currencyCode))
  return { title, subtitle, icon: 'layers' }
}

function buildDocumentAddressPresenter(translate: TranslateFn, record: Record<string, unknown>): SearchResultPresenter {
  const label = translate('sales.search.badge.address', 'Address')
  const title = pickText(
    readRecordText(record, 'name'),
    readRecordText(record, 'company_name', 'companyName'),
    readRecordText(record, 'address_line1', 'addressLine1'),
    readRecordText(record, 'id'),
  )
  const subtitle = formatSubtitle(
    readRecordText(record, 'address_line1', 'addressLine1'),
    readRecordText(record, 'city'),
    readRecordText(record, 'region'),
    readRecordText(record, 'country'),
  )
  return { title: title ?? label, subtitle, icon: 'map-pin' }
}

function buildNotePresenter(translate: TranslateFn, record: Record<string, unknown>): SearchResultPresenter {
  const label = translate('sales.search.badge.note', 'Note')
  const title = snippet(readRecordText(record, 'body'), 120) ?? label
  const subtitle = formatSubtitle(readRecordText(record, 'author_user_id', 'authorUserId'))
  return { title, subtitle, icon: 'sticky-note' }
}

function buildOrderLinePresenter(translate: TranslateFn, record: Record<string, unknown>): SearchResultPresenter {
  const label = translate('sales.search.badge.orderLine', 'Order line')
  const lineTitle = pickText(
    readRecordText(record, 'name'),
    readRecordText(record, 'description'),
    readRecordText(record, 'line_number', 'lineNumber'),
  )
  const subtitle = formatSubtitle(
    readRecordText(record, 'kind'),
    formatAmount(readRecordText(record, 'total_gross_amount', 'totalGrossAmount'), record.currency_code ?? record.currencyCode),
    readRecordText(record, 'status'),
  )
  return { title: lineTitle ? `${label} ${lineTitle}` : label, subtitle, icon: 'list' }
}

function buildQuoteLinePresenter(translate: TranslateFn, record: Record<string, unknown>): SearchResultPresenter {
  const label = translate('sales.search.badge.quoteLine', 'Quote line')
  const lineTitle = pickText(
    readRecordText(record, 'name'),
    readRecordText(record, 'description'),
    readRecordText(record, 'line_number', 'lineNumber'),
  )
  const subtitle = formatSubtitle(
    readRecordText(record, 'kind'),
    formatAmount(readRecordText(record, 'total_gross_amount', 'totalGrossAmount'), record.currency_code ?? record.currencyCode),
    readRecordText(record, 'status'),
  )
  return { title: lineTitle ? `${label} ${lineTitle}` : label, subtitle, icon: 'list' }
}

function buildInvoiceLinePresenter(translate: TranslateFn, record: Record<string, unknown>): SearchResultPresenter {
  const label = translate('sales.search.badge.invoiceLine', 'Invoice line')
  const lineTitle = pickText(readRecordText(record, 'description'), readRecordText(record, 'line_number', 'lineNumber'))
  const subtitle = formatSubtitle(
    readRecordText(record, 'kind'),
    formatAmount(readRecordText(record, 'total_gross_amount', 'totalGrossAmount'), record.currency_code ?? record.currencyCode),
  )
  return { title: lineTitle ? `${label} ${lineTitle}` : label, subtitle, icon: 'list' }
}

function buildCreditMemoLinePresenter(translate: TranslateFn, record: Record<string, unknown>): SearchResultPresenter {
  const label = translate('sales.search.badge.creditMemoLine', 'Credit memo line')
  const lineTitle = pickText(readRecordText(record, 'description'), readRecordText(record, 'line_number', 'lineNumber'))
  const subtitle = formatSubtitle(
    readRecordText(record, 'kind'),
    formatAmount(readRecordText(record, 'total_gross_amount', 'totalGrossAmount'), record.currency_code ?? record.currencyCode),
  )
  return { title: lineTitle ? `${label} ${lineTitle}` : label, subtitle, icon: 'list' }
}

function buildShipmentItemPresenter(translate: TranslateFn, record: Record<string, unknown>): SearchResultPresenter {
  const label = translate('sales.search.badge.shipmentItem', 'Shipment item')
  const subtitle = formatSubtitle(readRecordText(record, 'quantity'))
  return { title: label, subtitle, icon: 'package' }
}

function buildOrderAdjustmentPresenter(translate: TranslateFn, record: Record<string, unknown>): SearchResultPresenter {
  const label = translate('sales.search.badge.orderAdjustment', 'Order adjustment')
  const title = pickText(readRecordText(record, 'label'), readRecordText(record, 'code'), readRecordText(record, 'id'))
  const subtitle = formatSubtitle(
    readRecordText(record, 'kind'),
    formatAmount(readRecordText(record, 'amount_gross', 'amountGross'), record.currency_code ?? record.currencyCode),
  )
  return { title: title ? `${label} ${title}` : label, subtitle, icon: 'sliders' }
}

function buildQuoteAdjustmentPresenter(translate: TranslateFn, record: Record<string, unknown>): SearchResultPresenter {
  const label = translate('sales.search.badge.quoteAdjustment', 'Quote adjustment')
  const title = pickText(readRecordText(record, 'label'), readRecordText(record, 'code'), readRecordText(record, 'id'))
  const subtitle = formatSubtitle(
    readRecordText(record, 'kind'),
    formatAmount(readRecordText(record, 'amount_gross', 'amountGross'), record.currency_code ?? record.currencyCode),
  )
  return { title: title ? `${label} ${title}` : label, subtitle, icon: 'sliders' }
}

function buildChannelPresenter(translate: TranslateFn, record: Record<string, unknown>): SearchResultPresenter {
  const label = translate('sales.search.badge.channel', 'Channel')
  const title = pickText(readRecordText(record, 'name'), readRecordText(record, 'code'), readRecordText(record, 'id')) ?? label
  const subtitle = formatSubtitle(readRecordText(record, 'code'), readRecordText(record, 'status'))
  return { title, subtitle, icon: 'store' }
}

function buildShippingMethodPresenter(translate: TranslateFn, record: Record<string, unknown>): SearchResultPresenter {
  const label = translate('sales.search.badge.shippingMethod', 'Shipping method')
  const title = pickText(readRecordText(record, 'name'), readRecordText(record, 'code'), readRecordText(record, 'id')) ?? label
  const subtitle = formatSubtitle(readRecordText(record, 'carrier_code', 'carrierCode'), readRecordText(record, 'service_level', 'serviceLevel'))
  return { title, subtitle, icon: 'truck' }
}

function buildDeliveryWindowPresenter(translate: TranslateFn, record: Record<string, unknown>): SearchResultPresenter {
  const label = translate('sales.search.badge.deliveryWindow', 'Delivery window')
  const title = pickText(readRecordText(record, 'name'), readRecordText(record, 'code'), readRecordText(record, 'id')) ?? label
  const subtitle = formatSubtitle(readRecordText(record, 'lead_time_days', 'leadTimeDays'), readRecordText(record, 'timezone'))
  return { title, subtitle, icon: 'clock' }
}

function buildPaymentMethodPresenter(translate: TranslateFn, record: Record<string, unknown>): SearchResultPresenter {
  const label = translate('sales.search.badge.paymentMethod', 'Payment method')
  const title = pickText(readRecordText(record, 'name'), readRecordText(record, 'code'), readRecordText(record, 'id')) ?? label
  const subtitle = formatSubtitle(readRecordText(record, 'provider_key', 'providerKey'))
  return { title, subtitle, icon: 'credit-card' }
}

function buildTaxRatePresenter(translate: TranslateFn, record: Record<string, unknown>): SearchResultPresenter {
  const label = translate('sales.search.badge.taxRate', 'Tax rate')
  const title = pickText(readRecordText(record, 'name'), readRecordText(record, 'code'), readRecordText(record, 'id')) ?? label
  const subtitle = formatSubtitle(readRecordText(record, 'rate'), readRecordText(record, 'country_code', 'countryCode'))
  return { title, subtitle, icon: 'percent' }
}

function buildDocumentTagPresenter(translate: TranslateFn, record: Record<string, unknown>): SearchResultPresenter {
  const label = translate('sales.search.badge.documentTag', 'Document tag')
  const title = pickText(readRecordText(record, 'label'), readRecordText(record, 'slug'), readRecordText(record, 'id')) ?? label
  const subtitle = formatSubtitle(readRecordText(record, 'description'))
  return { title, subtitle, icon: 'tag' }
}

export const searchConfig: SearchModuleConfig = {
  entities: [
    {
      entityId: 'sales:sales_channel',
      aclFeatures: ['sales.channels.manage'],
      enabled: true,
      priority: 7,
      fieldPolicy: {
        returnable: ['name', 'code', 'description', 'status', 'website_url', 'is_active'],
      },
      buildSource: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        const record = ctx.record
        const lines: string[] = []
        appendLine(lines, 'Name', record.name ?? ctx.customFields.name)
        appendLine(lines, 'Code', record.code)
        appendLine(lines, 'Description', record.description)
        appendLine(lines, 'Status', record.status)
        appendLine(lines, 'Website', record.website_url ?? record.websiteUrl)
        appendLine(lines, 'Contact email', record.contact_email ?? record.contactEmail)
        appendLine(lines, 'Contact phone', record.contact_phone ?? record.contactPhone)
        return buildIndexSource(ctx, buildChannelPresenter(translate, record), lines)
      },
      formatResult: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        return buildChannelPresenter(translate, ctx.record)
      },
      resolveUrl: async (ctx) => {
        const channelId = readRecordText(ctx.record, 'id')
        return channelId ? `${SALES_CHANNELS_URL}/${encodeURIComponent(channelId)}/edit` : SALES_CHANNELS_URL
      },
    },
    {
      entityId: 'sales:sales_order',
      aclFeatures: ['sales.orders.view'],
      enabled: true,
      priority: 10,
      fieldPolicy: {
        returnable: [
          'order_number',
          'status',
          'fulfillment_status',
          'payment_status',
          'external_reference',
          'customer_reference',
          'placed_at',
          'due_at',
          'expected_delivery_at',
          ...SALES_DOCUMENT_TOTAL_FIELDS,
          'shipping_net_amount',
          'shipping_gross_amount',
          'surcharge_total_amount',
          'paid_total_amount',
          'refunded_total_amount',
          'outstanding_amount',
        ],
        literalSearchFields: ['order_number'],
        excluded: [
          'address_custom_values',
          'addressCustomValues',
          'payment_method_snapshot',
          'paymentMethodSnapshot',
          'shipping_method_snapshot',
          'shippingMethodSnapshot',
        ],
        tokenExcluded: SALES_DOCUMENT_TOKEN_EXCLUDED_FIELDS,
        jsonTokenPaths: {
          customer_snapshot: SALES_DOCUMENT_CUSTOMER_SNAPSHOT_TOKEN_PATHS,
        },
        enumFields: ['status', 'fulfillment_status', 'payment_status', 'currency_code', 'totals_mode', 'amounts_mode'],
      },
      buildSource: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        const record = ctx.record
        const lines: string[] = []
        appendLine(lines, 'Order number', record.order_number ?? record.orderNumber)
        appendLine(lines, 'Customer', resolveCustomerName(record))
        appendLine(lines, 'Status', record.status)
        appendLine(lines, 'Fulfillment status', record.fulfillment_status ?? record.fulfillmentStatus)
        appendLine(lines, 'Payment status', record.payment_status ?? record.paymentStatus)
        appendLine(lines, 'External reference', record.external_reference ?? record.externalReference)
        appendLine(lines, 'Customer reference', record.customer_reference ?? record.customerReference)
        return buildIndexSource(ctx, buildOrderPresenter(translate, record, ctx.customFields), lines, 'sales:sales_order')
      },
      formatResult: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        return buildOrderPresenter(translate, ctx.record, ctx.customFields)
      },
      resolveUrl: async (ctx) => buildOrderUrl(readRecordText(ctx.record, 'id')),
    },
    {
      entityId: 'sales:sales_quote',
      aclFeatures: ['sales.quotes.view'],
      enabled: true,
      priority: 10,
      fieldPolicy: {
        returnable: [
          'quote_number',
          'status',
          'external_reference',
          'customer_reference',
          'placed_at',
          'sent_at',
          'valid_from',
          'valid_until',
          ...SALES_DOCUMENT_TOTAL_FIELDS,
        ],
        literalSearchFields: ['quote_number'],
        excluded: [
          'address_custom_values',
          'addressCustomValues',
          'payment_method_snapshot',
          'paymentMethodSnapshot',
          'shipping_method_snapshot',
          'shippingMethodSnapshot',
          'acceptance_token',
        ],
        tokenExcluded: SALES_DOCUMENT_TOKEN_EXCLUDED_FIELDS,
        jsonTokenPaths: {
          customer_snapshot: SALES_DOCUMENT_CUSTOMER_SNAPSHOT_TOKEN_PATHS,
        },
        enumFields: ['status', 'currency_code', 'totals_mode', 'amounts_mode'],
      },
      buildSource: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        const record = ctx.record
        const lines: string[] = []
        appendLine(lines, 'Quote number', record.quote_number ?? record.quoteNumber)
        appendLine(lines, 'Customer', resolveCustomerName(record))
        appendLine(lines, 'Status', record.status)
        appendLine(lines, 'Valid until', record.valid_until ?? record.validUntil)
        appendLine(lines, 'External reference', record.external_reference ?? record.externalReference)
        appendLine(lines, 'Customer reference', record.customer_reference ?? record.customerReference)
        return buildIndexSource(ctx, buildQuotePresenter(translate, record, ctx.customFields), lines, 'sales:sales_quote')
      },
      formatResult: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        return buildQuotePresenter(translate, ctx.record, ctx.customFields)
      },
      resolveUrl: async (ctx) => buildQuoteUrl(readRecordText(ctx.record, 'id')),
    },
    {
      entityId: 'sales:sales_order_line',
      aclFeatures: ['sales.orders.view'],
      enabled: true,
      priority: 7,
      fieldPolicy: {
        searchable: ['name', 'description', 'quantity_unit', 'normalized_unit'],
        returnable: SALES_LINE_RETURNABLE_FIELDS,
        excluded: ['uom_snapshot', 'metadata', 'catalog_snapshot', 'configuration', 'promotion_snapshot'],
        tokenExcluded: ['uom_snapshot', 'metadata', 'catalog_snapshot', 'configuration', 'promotion_snapshot'],
      },
      buildSource: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        const record = ctx.record
        const lines: string[] = []
        appendLine(lines, 'Name', record.name)
        appendLine(lines, 'Description', record.description)
        appendLine(lines, 'Kind', record.kind)
        appendLine(lines, 'Quantity', record.quantity)
        appendLine(lines, 'Quantity unit', record.quantity_unit ?? record.quantityUnit)
        appendLine(lines, 'Normalized quantity', record.normalized_quantity ?? record.normalizedQuantity)
        appendLine(lines, 'Normalized unit', record.normalized_unit ?? record.normalizedUnit)
        appendLine(lines, 'Status', record.status)
        return buildIndexSource(ctx, buildOrderLinePresenter(translate, record), lines)
      },
      formatResult: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        return buildOrderLinePresenter(translate, ctx.record)
      },
      resolveUrl: async (ctx) => buildOrderUrl(resolveOrderId(ctx.record)),
    },
    {
      entityId: 'sales:sales_quote_line',
      aclFeatures: ['sales.quotes.view'],
      enabled: true,
      priority: 7,
      fieldPolicy: {
        searchable: ['name', 'description', 'quantity_unit', 'normalized_unit'],
        returnable: SALES_LINE_RETURNABLE_FIELDS,
        excluded: ['uom_snapshot', 'metadata', 'catalog_snapshot', 'configuration', 'promotion_snapshot'],
        tokenExcluded: ['uom_snapshot', 'metadata', 'catalog_snapshot', 'configuration', 'promotion_snapshot'],
      },
      buildSource: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        const record = ctx.record
        const lines: string[] = []
        appendLine(lines, 'Name', record.name)
        appendLine(lines, 'Description', record.description)
        appendLine(lines, 'Kind', record.kind)
        appendLine(lines, 'Quantity', record.quantity)
        appendLine(lines, 'Quantity unit', record.quantity_unit ?? record.quantityUnit)
        appendLine(lines, 'Normalized quantity', record.normalized_quantity ?? record.normalizedQuantity)
        appendLine(lines, 'Normalized unit', record.normalized_unit ?? record.normalizedUnit)
        appendLine(lines, 'Status', record.status)
        return buildIndexSource(ctx, buildQuoteLinePresenter(translate, record), lines)
      },
      formatResult: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        return buildQuoteLinePresenter(translate, ctx.record)
      },
      resolveUrl: async (ctx) => buildQuoteUrl(resolveQuoteId(ctx.record)),
    },
    {
      entityId: 'sales:sales_order_adjustment',
      aclFeatures: ['sales.orders.view'],
      enabled: true,
      priority: 6,
      fieldPolicy: {
        returnable: SALES_ADJUSTMENT_RETURNABLE_FIELDS,
        excluded: ['metadata'],
        tokenExcluded: ['metadata'],
      },
      buildSource: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        const record = ctx.record
        const lines: string[] = []
        appendLine(lines, 'Label', record.label)
        appendLine(lines, 'Code', record.code)
        appendLine(lines, 'Kind', record.kind)
        appendLine(lines, 'Amount gross', record.amount_gross ?? record.amountGross)
        return buildIndexSource(ctx, buildOrderAdjustmentPresenter(translate, record), lines)
      },
      formatResult: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        return buildOrderAdjustmentPresenter(translate, ctx.record)
      },
      resolveUrl: async (ctx) => buildOrderUrl(resolveOrderId(ctx.record)),
    },
    {
      entityId: 'sales:sales_quote_adjustment',
      aclFeatures: ['sales.quotes.view'],
      enabled: true,
      priority: 6,
      fieldPolicy: {
        returnable: SALES_ADJUSTMENT_RETURNABLE_FIELDS,
        excluded: ['metadata'],
        tokenExcluded: ['metadata'],
      },
      buildSource: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        const record = ctx.record
        const lines: string[] = []
        appendLine(lines, 'Label', record.label)
        appendLine(lines, 'Code', record.code)
        appendLine(lines, 'Kind', record.kind)
        appendLine(lines, 'Amount gross', record.amount_gross ?? record.amountGross)
        return buildIndexSource(ctx, buildQuoteAdjustmentPresenter(translate, record), lines)
      },
      formatResult: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        return buildQuoteAdjustmentPresenter(translate, ctx.record)
      },
      resolveUrl: async (ctx) => buildQuoteUrl(resolveQuoteId(ctx.record)),
    },
    {
      entityId: 'sales:sales_shipment',
      aclFeatures: ['sales.orders.view'],
      enabled: true,
      priority: 6,
      fieldPolicy: {
        returnable: [
          'shipment_number',
          'status',
          'shipped_at',
          'delivered_at',
          'currency_code',
          'declared_value_net',
          'declared_value_gross',
        ],
      },
      buildSource: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        const record = ctx.record
        const lines: string[] = []
        appendLine(lines, 'Shipment number', record.shipment_number ?? record.shipmentNumber)
        appendLine(lines, 'Status', record.status)
        appendLine(lines, 'Carrier', record.carrier_name ?? record.carrierName)
        appendLine(lines, 'Tracking numbers', record.tracking_numbers ?? record.trackingNumbers)
        return buildIndexSource(ctx, buildShipmentPresenter(translate, record), lines)
      },
      formatResult: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        return buildShipmentPresenter(translate, ctx.record)
      },
      resolveUrl: async (ctx) => buildOrderUrl(resolveOrderId(ctx.record)),
    },
    {
      entityId: 'sales:sales_shipment_item',
      aclFeatures: ['sales.orders.view'],
      enabled: true,
      priority: 5,
      fieldPolicy: {
        returnable: ['quantity'],
      },
      buildSource: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        const record = ctx.record
        const lines: string[] = []
        appendLine(lines, 'Quantity', record.quantity)
        appendLine(lines, 'Shipment', record.shipment_id ?? record.shipmentId)
        return buildIndexSource(ctx, buildShipmentItemPresenter(translate, record), lines)
      },
      formatResult: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        return buildShipmentItemPresenter(translate, ctx.record)
      },
      resolveUrl: async (ctx) => buildOrderUrl(resolveOrderId(ctx.record)),
    },
    {
      entityId: 'sales:sales_invoice',
      aclFeatures: ['sales.invoices.manage'],
      enabled: true,
      priority: 6,
      fieldPolicy: {
        returnable: [
          'invoice_number',
          'status',
          'issue_date',
          'due_date',
          ...SALES_DOCUMENT_TOTAL_FIELDS,
          'paid_total_amount',
          'outstanding_amount',
        ],
        literalSearchFields: ['invoice_number'],
        enumFields: ['status', 'currency_code'],
      },
      buildSource: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        const record = ctx.record
        const lines: string[] = []
        appendLine(lines, 'Invoice number', record.invoice_number ?? record.invoiceNumber)
        appendLine(lines, 'Status', record.status)
        appendLine(lines, 'Due date', record.due_date ?? record.dueDate)
        appendLine(lines, 'Total gross', record.grand_total_gross_amount ?? record.grandTotalGrossAmount)
        return buildIndexSource(ctx, buildInvoicePresenter(translate, record), lines)
      },
      formatResult: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        return buildInvoicePresenter(translate, ctx.record)
      },
      resolveUrl: async (ctx) => buildOrderUrl(resolveOrderId(ctx.record)),
    },
    {
      entityId: 'sales:sales_invoice_line',
      aclFeatures: ['sales.invoices.manage'],
      enabled: true,
      priority: 5,
      fieldPolicy: {
        searchable: ['description', 'quantity_unit', 'normalized_unit'],
        returnable: SALES_LINE_RETURNABLE_FIELDS,
        excluded: ['uom_snapshot', 'metadata'],
        tokenExcluded: ['uom_snapshot', 'metadata'],
      },
      buildSource: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        const record = ctx.record
        const lines: string[] = []
        appendLine(lines, 'Description', record.description)
        appendLine(lines, 'Kind', record.kind)
        appendLine(lines, 'Quantity', record.quantity)
        appendLine(lines, 'Quantity unit', record.quantity_unit ?? record.quantityUnit)
        appendLine(lines, 'Normalized quantity', record.normalized_quantity ?? record.normalizedQuantity)
        appendLine(lines, 'Normalized unit', record.normalized_unit ?? record.normalizedUnit)
        return buildIndexSource(ctx, buildInvoiceLinePresenter(translate, record), lines)
      },
      formatResult: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        return buildInvoiceLinePresenter(translate, ctx.record)
      },
      resolveUrl: async (ctx) => buildOrderUrl(resolveOrderId(ctx.record)),
    },
    {
      entityId: 'sales:sales_credit_memo',
      aclFeatures: ['sales.credit_memos.manage'],
      enabled: true,
      priority: 6,
      fieldPolicy: {
        returnable: ['credit_memo_number', 'status', 'issue_date', ...SALES_DOCUMENT_TOTAL_FIELDS],
        literalSearchFields: ['credit_memo_number'],
        enumFields: ['status', 'currency_code'],
      },
      buildSource: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        const record = ctx.record
        const lines: string[] = []
        appendLine(lines, 'Credit memo number', record.credit_memo_number ?? record.creditMemoNumber)
        appendLine(lines, 'Status', record.status)
        appendLine(lines, 'Issue date', record.issue_date ?? record.issueDate)
        appendLine(lines, 'Total gross', record.grand_total_gross_amount ?? record.grandTotalGrossAmount)
        return buildIndexSource(ctx, buildCreditMemoPresenter(translate, record), lines)
      },
      formatResult: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        return buildCreditMemoPresenter(translate, ctx.record)
      },
      resolveUrl: async (ctx) => buildOrderUrl(resolveOrderId(ctx.record)),
    },
    {
      entityId: 'sales:sales_credit_memo_line',
      aclFeatures: ['sales.credit_memos.manage'],
      enabled: true,
      priority: 5,
      fieldPolicy: {
        searchable: ['description', 'quantity_unit', 'normalized_unit'],
        returnable: SALES_LINE_RETURNABLE_FIELDS,
        excluded: ['uom_snapshot', 'metadata'],
        tokenExcluded: ['uom_snapshot', 'metadata'],
      },
      buildSource: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        const record = ctx.record
        const lines: string[] = []
        appendLine(lines, 'Description', record.description)
        appendLine(lines, 'Kind', record.kind)
        appendLine(lines, 'Quantity', record.quantity)
        appendLine(lines, 'Quantity unit', record.quantity_unit ?? record.quantityUnit)
        appendLine(lines, 'Normalized quantity', record.normalized_quantity ?? record.normalizedQuantity)
        appendLine(lines, 'Normalized unit', record.normalized_unit ?? record.normalizedUnit)
        return buildIndexSource(ctx, buildCreditMemoLinePresenter(translate, record), lines)
      },
      formatResult: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        return buildCreditMemoLinePresenter(translate, ctx.record)
      },
      resolveUrl: async (ctx) => buildOrderUrl(resolveOrderId(ctx.record)),
    },
    {
      entityId: 'sales:sales_payment',
      aclFeatures: ['sales.orders.view'],
      enabled: true,
      priority: 8,
      fieldPolicy: {
        returnable: [
          'payment_reference',
          'status',
          'received_at',
          'captured_at',
          'currency_code',
          'amount',
          'captured_amount',
          'refunded_amount',
        ],
      },
      buildSource: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        const record = ctx.record
        const lines: string[] = []
        appendLine(lines, 'Payment reference', record.payment_reference ?? record.paymentReference)
        appendLine(lines, 'Status', record.status)
        appendLine(lines, 'Amount', record.amount)
        appendLine(lines, 'Currency', record.currency_code ?? record.currencyCode)
        return buildIndexSource(ctx, buildPaymentPresenter(translate, record), lines)
      },
      formatResult: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        return buildPaymentPresenter(translate, ctx.record)
      },
      resolveUrl: async (ctx) => buildOrderUrl(resolveOrderId(ctx.record)),
    },
    {
      entityId: 'sales:sales_payment_allocation',
      aclFeatures: ['sales.orders.view'],
      enabled: true,
      priority: 5,
      fieldPolicy: {
        returnable: ['currency_code', 'amount'],
      },
      buildSource: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        const record = ctx.record
        const lines: string[] = []
        appendLine(lines, 'Amount', record.amount)
        appendLine(lines, 'Currency', record.currency_code ?? record.currencyCode)
        appendLine(lines, 'Order', record.order_id ?? record.orderId)
        appendLine(lines, 'Invoice', record.invoice_id ?? record.invoiceId)
        return buildIndexSource(ctx, buildPaymentAllocationPresenter(translate, record), lines)
      },
      formatResult: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        return buildPaymentAllocationPresenter(translate, ctx.record)
      },
      resolveUrl: async (ctx) => buildOrderUrl(resolveOrderId(ctx.record)),
    },
    {
      entityId: 'sales:sales_note',
      aclFeatures: ['sales.orders.view', 'sales.quotes.view', 'sales.invoices.manage', 'sales.credit_memos.manage'],
      aclFeaturesMode: 'any',
      enabled: true,
      priority: 7,
      filterResults: filterVisibleSalesNotes,
      buildSource: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        const record = ctx.record
        const lines: string[] = []
        appendLine(lines, 'Body', record.body)
        appendLine(lines, 'Author', record.author_user_id ?? record.authorUserId)
        appendLine(lines, 'Context type', record.context_type ?? record.contextType)
        return buildIndexSource(ctx, buildNotePresenter(translate, record), lines)
      },
      formatResult: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        return buildNotePresenter(translate, ctx.record)
      },
      resolveUrl: async (ctx) => {
        const kind = resolveDocumentKind(ctx.record)
        const documentId = resolveDocumentId(ctx.record)
        return resolveDocumentUrl(kind, documentId)
      },
    },
    {
      entityId: 'sales:sales_document_address',
      aclFeatures: ['sales.orders.view', 'sales.quotes.view', 'sales.invoices.manage', 'sales.credit_memos.manage'],
      aclFeaturesMode: 'any',
      enabled: true,
      priority: 7,
      filterResults: filterVisibleSalesDocumentAddresses,
      fieldPolicy: {
        excluded: ['custom_values', 'customValues'],
        tokenExcluded: ['custom_values', 'customValues'],
      },
      buildSource: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        const record = ctx.record
        const lines: string[] = []
        appendLine(lines, 'Name', record.name)
        appendLine(lines, 'Company', record.company_name ?? record.companyName)
        appendLine(lines, 'Address', record.address_line1 ?? record.addressLine1)
        appendLine(lines, 'City', record.city)
        appendLine(lines, 'Region', record.region)
        appendLine(lines, 'Country', record.country)
        return buildIndexSource({ ...ctx, customFields: {} }, buildDocumentAddressPresenter(translate, record), lines, 'sales:sales_document_address')
      },
      formatResult: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        return buildDocumentAddressPresenter(translate, ctx.record)
      },
      resolveUrl: async (ctx) => {
        const kind = resolveDocumentKind(ctx.record)
        const documentId = resolveDocumentId(ctx.record)
        return resolveDocumentUrl(kind, documentId)
      },
    },
    {
      entityId: 'sales:sales_shipping_method',
      aclFeatures: ['sales.settings.manage'],
      enabled: true,
      priority: 4,
      fieldPolicy: {
        returnable: ['name', 'code', 'description', 'carrier_code', 'provider_key', 'service_level', 'estimated_transit_days', 'base_rate_net', 'base_rate_gross', 'currency_code', 'is_active'],
        excluded: ['metadata'],
        tokenExcluded: ['metadata'],
      },
      buildSource: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        const record = ctx.record
        const lines: string[] = []
        appendLine(lines, 'Name', record.name)
        appendLine(lines, 'Code', record.code)
        appendLine(lines, 'Carrier', record.carrier_code ?? record.carrierCode)
        appendLine(lines, 'Service level', record.service_level ?? record.serviceLevel)
        return buildIndexSource(ctx, buildShippingMethodPresenter(translate, record), lines)
      },
      formatResult: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        return buildShippingMethodPresenter(translate, ctx.record)
      },
      resolveUrl: async () => SALES_CONFIG_URL,
    },
    {
      entityId: 'sales:sales_delivery_window',
      aclFeatures: ['sales.settings.manage'],
      enabled: true,
      priority: 4,
      fieldPolicy: {
        returnable: ['name', 'code', 'description', 'lead_time_days', 'cutoff_time', 'timezone', 'is_active'],
      },
      buildSource: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        const record = ctx.record
        const lines: string[] = []
        appendLine(lines, 'Name', record.name)
        appendLine(lines, 'Code', record.code)
        appendLine(lines, 'Lead time', record.lead_time_days ?? record.leadTimeDays)
        appendLine(lines, 'Timezone', record.timezone)
        return buildIndexSource(ctx, buildDeliveryWindowPresenter(translate, record), lines)
      },
      formatResult: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        return buildDeliveryWindowPresenter(translate, ctx.record)
      },
      resolveUrl: async () => SALES_CONFIG_URL,
    },
    {
      entityId: 'sales:sales_payment_method',
      aclFeatures: ['sales.settings.manage'],
      enabled: true,
      priority: 4,
      fieldPolicy: {
        returnable: ['name', 'code', 'description', 'provider_key', 'terms', 'is_active'],
        excluded: ['metadata'],
        tokenExcluded: ['metadata'],
      },
      buildSource: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        const record = ctx.record
        const lines: string[] = []
        appendLine(lines, 'Name', record.name)
        appendLine(lines, 'Code', record.code)
        appendLine(lines, 'Provider', record.provider_key ?? record.providerKey)
        appendLine(lines, 'Terms', record.terms)
        return buildIndexSource(ctx, buildPaymentMethodPresenter(translate, record), lines)
      },
      formatResult: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        return buildPaymentMethodPresenter(translate, ctx.record)
      },
      resolveUrl: async () => SALES_CONFIG_URL,
    },
    {
      entityId: 'sales:sales_tax_rate',
      aclFeatures: ['sales.settings.manage'],
      enabled: true,
      priority: 4,
      fieldPolicy: {
        returnable: ['name', 'code', 'rate', 'country_code', 'region_code', 'postal_code', 'city', 'priority', 'is_compound', 'is_default', 'starts_at', 'ends_at'],
      },
      buildSource: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        const record = ctx.record
        const lines: string[] = []
        appendLine(lines, 'Name', record.name)
        appendLine(lines, 'Code', record.code)
        appendLine(lines, 'Rate', record.rate)
        appendLine(lines, 'Country', record.country_code ?? record.countryCode)
        return buildIndexSource(ctx, buildTaxRatePresenter(translate, record), lines)
      },
      formatResult: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        return buildTaxRatePresenter(translate, ctx.record)
      },
      resolveUrl: async () => SALES_CONFIG_URL,
    },
    {
      entityId: 'sales:sales_document_tag',
      aclFeatures: ['sales.orders.view'],
      enabled: true,
      priority: 3,
      fieldPolicy: {
        returnable: ['label', 'slug', 'description', 'color'],
      },
      buildSource: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        const record = ctx.record
        const lines: string[] = []
        appendLine(lines, 'Label', record.label)
        appendLine(lines, 'Slug', record.slug)
        appendLine(lines, 'Description', record.description)
        return buildIndexSource(ctx, buildDocumentTagPresenter(translate, record), lines)
      },
      formatResult: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        return buildDocumentTagPresenter(translate, ctx.record)
      },
      resolveUrl: async () => SALES_ORDERS_URL,
    },
  ],
}

export default searchConfig
export const config = searchConfig
