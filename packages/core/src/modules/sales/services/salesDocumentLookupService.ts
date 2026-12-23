import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  SalesOrder,
  SalesOrderLine,
  SalesQuote,
  SalesQuoteLine,
  type SalesDocumentCreationKeyKind,
  type SalesDocumentCreationKeyState,
} from '../data/entities'
import { findDocumentCreationKey } from '../lib/paymentOperationKeys'
import { findPaymentOperationKey } from '../lib/paymentOperationKeys'
import { resolveStatusEntryIdByValue } from '../lib/statusHelpers'
import { SALES_DOCUMENT_AMOUNT_FIELDS, type SalesDocumentAmountField } from '../lib/types'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const ORDER_STATUS_LOOKUP_VALUES = ['draft', 'confirmed', 'canceled'] as const

const ORDER_STATUS_FALLBACKS: Partial<Record<SalesOrderStatusLookupValue, string>> = { canceled: 'cancelled' }

const QUOTE_AMOUNT_FIELDS = [
  'subtotalNetAmount',
  'subtotalGrossAmount',
  'discountTotalAmount',
  'taxTotalAmount',
  'grandTotalNetAmount',
  'grandTotalGrossAmount',
] as const satisfies readonly SalesDocumentAmountField[]

export type SalesDocumentLookupScope = { tenantId: string; organizationId: string }

export type SalesOrderStatusLookupValue = (typeof ORDER_STATUS_LOOKUP_VALUES)[number]

type SalesLookupDocumentKind = 'order' | 'quote'

/**
 * A live order or quote as checkout reads it (checkout spec §3.3, "Peer reads go through
 * services"): `totals` are the document's own exact amount columns as decimal strings under
 * the `SALES_DOCUMENT_AMOUNT_FIELDS` names (12 for an order, 6 for a quote), `currencyCode`
 * is the document currency, and `lines` are the live lines in line order.
 */
export type SalesLookupDocument = {
  id: string
  number: string
  statusValue: string | null
  currencyCode: string
  totals: Partial<Record<SalesDocumentAmountField, string>>
  lines: Array<{ id: string; cartLineId: string | null }>
}

/**
 * A payment operation key read from the never-deleted ledger (checkout spec §3.3 and §7.2,
 * "Payment operation key"): `live` while the payment exists, `removed` once it was undone or
 * deleted. `paymentId` is the payment originally recorded under the key.
 */
export type SalesPaymentOperationKeyLookup = { paymentId: string; state: 'live' | 'removed' }

/**
 * A document creation key read from the never-deleted ledger (checkout spec §3.3 and §7.2,
 * "Document creation key"). `document` is the live document only while the key is `created`;
 * it is null for `removed` and `retired`, and when a `created` row's document cannot be loaded.
 */
export type SalesDocumentCreationKeyLookup = {
  documentKind: SalesDocumentCreationKeyKind
  state: SalesDocumentCreationKeyState
  document: SalesLookupDocument | null
}

/** Read-only `sales` reads for checkout (checkout spec §3.3, DI key `salesDocumentLookupService`). */
export type SalesDocumentLookupService = {
  resolveOrderStatusEntryId(
    params: SalesDocumentLookupScope & { value: SalesOrderStatusLookupValue },
  ): Promise<string | null>
  findOrderByExternalReference(
    params: SalesDocumentLookupScope & { externalReference: string },
  ): Promise<SalesLookupDocument | null>
  findQuoteByExternalReference(
    params: SalesDocumentLookupScope & { externalReference: string },
  ): Promise<SalesLookupDocument | null>
  findPaymentByOperationKey(
    params: SalesDocumentLookupScope & { orderId: string; operationKey: string },
  ): Promise<SalesPaymentOperationKeyLookup | null>
  findDocumentByCreationKey(
    params: SalesDocumentLookupScope & { creationKey: string },
  ): Promise<SalesDocumentCreationKeyLookup | null>
}

function requireScope(params: Partial<SalesDocumentLookupScope> | null | undefined): SalesDocumentLookupScope {
  const tenantId = typeof params?.tenantId === 'string' ? params.tenantId.trim() : ''
  const organizationId = typeof params?.organizationId === 'string' ? params.organizationId.trim() : ''
  if (!tenantId || !organizationId) {
    throw new Error('[internal] salesDocumentLookupService requires tenantId and organizationId')
  }
  return { tenantId, organizationId }
}

function trimmedOrEmpty(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function isOrderStatusLookupValue(value: unknown): value is SalesOrderStatusLookupValue {
  return typeof value === 'string' && (ORDER_STATUS_LOOKUP_VALUES as readonly string[]).includes(value)
}

function readCartLineId(metadata: Record<string, unknown> | null | undefined): string | null {
  const value = metadata?.cartLineId
  return typeof value === 'string' && value.length > 0 ? value : null
}

function toDecimalString(field: SalesDocumentAmountField, value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  throw new Error(`[internal] salesDocumentLookupService read no amount for ${field}`)
}

function pickTotals(
  document: Partial<Record<SalesDocumentAmountField, unknown>>,
  fields: readonly SalesDocumentAmountField[],
): Partial<Record<SalesDocumentAmountField, string>> {
  const totals: Partial<Record<SalesDocumentAmountField, string>> = {}
  for (const field of fields) totals[field] = toDecimalString(field, document[field])
  return totals
}

function toLines(rows: Array<{ id: string; metadata?: Record<string, unknown> | null }>): SalesLookupDocument['lines'] {
  return rows.map((row) => ({ id: row.id, cartLineId: readCartLineId(row.metadata) }))
}

async function loadSalesLookupDocument(
  em: EntityManager,
  kind: SalesLookupDocumentKind,
  id: string,
  scope: SalesDocumentLookupScope,
): Promise<SalesLookupDocument | null> {
  if (!UUID_PATTERN.test(id)) return null
  const lineOptions = {
    fields: ['id', 'metadata'] as const,
    orderBy: { lineNumber: 'asc', id: 'asc' } as const,
    disableIdentityMap: true,
  }
  if (kind === 'order') {
    const order = await findOneWithDecryption(
      em,
      SalesOrder,
      { id, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
      {
        fields: ['id', 'orderNumber', 'status', 'currencyCode', ...SALES_DOCUMENT_AMOUNT_FIELDS] as const,
        disableIdentityMap: true,
      },
      scope,
    )
    if (!order) return null
    const lines = await findWithDecryption(
      em,
      SalesOrderLine,
      { order: id, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
      lineOptions,
      scope,
    )
    return {
      id: order.id,
      number: order.orderNumber,
      statusValue: order.status ?? null,
      currencyCode: order.currencyCode,
      totals: pickTotals(order, SALES_DOCUMENT_AMOUNT_FIELDS),
      lines: toLines(lines),
    }
  }
  const quote = await findOneWithDecryption(
    em,
    SalesQuote,
    { id, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
    {
      fields: ['id', 'quoteNumber', 'status', 'currencyCode', ...QUOTE_AMOUNT_FIELDS] as const,
      disableIdentityMap: true,
    },
    scope,
  )
  if (!quote) return null
  const lines = await findWithDecryption(
    em,
    SalesQuoteLine,
    { quote: id, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
    lineOptions,
    scope,
  )
  return {
    id: quote.id,
    number: quote.quoteNumber,
    statusValue: quote.status ?? null,
    currencyCode: quote.currencyCode,
    totals: pickTotals(quote, QUOTE_AMOUNT_FIELDS),
    lines: toLines(lines),
  }
}

async function findNewestDocumentIdByExternalReference(
  em: EntityManager,
  kind: SalesLookupDocumentKind,
  externalReference: string,
  scope: SalesDocumentLookupScope,
): Promise<string | null> {
  const where = {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    externalReference,
    deletedAt: null,
  }
  const options = {
    fields: ['id'] as const,
    orderBy: { createdAt: 'desc', id: 'desc' } as const,
    disableIdentityMap: true,
  }
  const match = kind === 'order'
    ? await findOneWithDecryption(em, SalesOrder, where, options, scope)
    : await findOneWithDecryption(em, SalesQuote, where, options, scope)
  return match?.id ?? null
}

export function createSalesDocumentLookupService(deps: { em: EntityManager }): SalesDocumentLookupService {
  const findByExternalReference = async (
    kind: SalesLookupDocumentKind,
    params: SalesDocumentLookupScope & { externalReference: string },
  ): Promise<SalesLookupDocument | null> => {
    const scope = requireScope(params)
    const externalReference = trimmedOrEmpty(params.externalReference)
    if (!externalReference) return null
    const id = await findNewestDocumentIdByExternalReference(deps.em, kind, externalReference, scope)
    return id ? loadSalesLookupDocument(deps.em, kind, id, scope) : null
  }

  return {
    async resolveOrderStatusEntryId(params) {
      const scope = requireScope(params)
      if (!isOrderStatusLookupValue(params.value)) return null
      const entryId = await resolveStatusEntryIdByValue(deps.em, { ...scope, value: params.value })
      if (entryId) return entryId
      const fallback = ORDER_STATUS_FALLBACKS[params.value]
      return fallback ? resolveStatusEntryIdByValue(deps.em, { ...scope, value: fallback }) : null
    },

    findOrderByExternalReference(params) {
      return findByExternalReference('order', params)
    },

    findQuoteByExternalReference(params) {
      return findByExternalReference('quote', params)
    },

    async findPaymentByOperationKey(params) {
      const scope = requireScope(params)
      const orderId = trimmedOrEmpty(params.orderId)
      const operationKey = trimmedOrEmpty(params.operationKey)
      if (!UUID_PATTERN.test(orderId) || !operationKey) return null
      const entry = await findPaymentOperationKey(
        deps.em,
        { ...scope, orderId, operationKey },
        { disableIdentityMap: true },
      )
      if (!entry) return null
      return { paymentId: entry.originalPaymentId, state: entry.paymentId ? 'live' : 'removed' }
    },

    async findDocumentByCreationKey(params) {
      const scope = requireScope(params)
      const creationKey = trimmedOrEmpty(params.creationKey)
      if (!creationKey) return null
      const entry = await findDocumentCreationKey(deps.em, { ...scope, creationKey }, { disableIdentityMap: true })
      if (!entry) return null
      const document = entry.state === 'created' && entry.documentId
        ? await loadSalesLookupDocument(deps.em, entry.documentKind, entry.documentId, scope)
        : null
      return { documentKind: entry.documentKind, state: entry.state, document }
    },
  }
}
