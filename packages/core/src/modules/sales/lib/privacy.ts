import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CacheStrategy } from '@open-mercato/cache'
import { invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  getLookupValuesByKind,
  resolveEffectiveEraseMode,
  type PrivacyCountResult,
  type PrivacyEraseBlocker,
  type PrivacyEraseOptions,
  type PrivacyEraseResult,
  type PrivacyEraseTableBreakdown,
  type PrivacyExportFileRef,
  type PrivacyExportResult,
  type PrivacyHandler,
  type PrivacyLookup,
  type PrivacyRecordRef,
  type PrivacyRequest,
  type PrivacyRetainedEntry,
  type PrivacyScope,
  type PrivacySubject,
} from '@open-mercato/shared/modules/privacy'
import {
  SalesCreditMemo,
  SalesDocumentAddress,
  SalesDocumentTagAssignment,
  SalesInvoice,
  SalesNote,
  SalesOrder,
  SalesOrderAdjustment,
  SalesOrderRecurrence,
  SalesOrderLine,
  SalesPayment,
  SalesPaymentAllocation,
  SalesQuote,
  SalesQuoteAdjustment,
  SalesQuoteRecurrence,
  SalesRecurringPeriod,
  SalesQuoteLine,
  SalesReturn,
  SalesShipment,
} from '../data/entities'
import { markDocumentCreationKeysRemoved } from './paymentOperationKeys'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const NON_COMMERCIAL_PAYMENT_STATUSES = new Set(['failed', 'cancelled', 'canceled'])
const DAY_MS = 86_400_000

async function markErasedDocumentCreationKeys(
  em: EntityManager,
  tenantId: string,
  documentKind: 'order' | 'quote',
  documents: ReadonlyArray<{ id: string; organizationId: string }>,
): Promise<void> {
  const idsByOrganization = new Map<string, string[]>()
  for (const document of documents) {
    const ids = idsByOrganization.get(document.organizationId) ?? []
    ids.push(document.id)
    idsByOrganization.set(document.organizationId, ids)
  }
  for (const [organizationId, documentIds] of idsByOrganization) {
    await markDocumentCreationKeysRemoved(em, { tenantId, organizationId, documentKind, documentIds })
  }
}

const ADDRESS_ALLOWED_KEYS = [
  'name',
  'companyName',
  'addressLine1',
  'addressLine2',
  'line1',
  'line2',
  'buildingNumber',
  'flatNumber',
  'city',
  'region',
  'postalCode',
  'country',
] as const

const TAX_INFO_ALLOWED_KEYS = [
  'vatId',
  'buyerVatId',
  'vatNumber',
  'taxId',
  'taxNumber',
  'taxRate',
  'taxAmount',
  'taxBreakdown',
  'breakdown',
  'rates',
  'summary',
  'reverseCharge',
  'taxExempt',
  'countryCode',
  'currencyCode',
] as const

export type CustomerPersonLookupServiceLike = {
  getProfileId(scope: PrivacyScope, personEntityId: string): Promise<string | null>
  getProfileIds?(scope: PrivacyScope, personEntityIds: readonly string[]): Promise<ReadonlyMap<string, string>>
}

export type ShippingCarrierPrivacyServiceLike = {
  clearForOrders(
    scope: PrivacyScope,
    orderIds: readonly string[],
    options?: { dryRun?: boolean; em?: EntityManager },
  ): Promise<PrivacyRecordRef[]>
}

export type SalesPrivacyAttachmentServiceLike = {
  listByRecordRefs?(
    scope: { tenantId: string; organizationId?: string | null },
    refs: readonly { entityType: string; recordId: string }[],
  ): Promise<Array<{ attachmentId: string; fileName: string; fileSize: number }>>
  deleteByIds?(
    scope: { tenantId: string; organizationId?: string | null },
    ids: readonly string[],
    opts?: { dryRun?: boolean },
  ): Promise<{ deleted: number; skippedShared: string[]; failedIds: string[] }>
}

export type SalesPrivacyModuleConfigServiceLike = {
  getValue?<T = unknown>(
    moduleId: string,
    name: string,
    options?: { defaultValue?: T | null; scope?: { tenantId?: string | null } },
  ): Promise<T | null>
  getRecord?(
    moduleId: string,
    name: string,
    scope?: { tenantId?: string | null },
  ): Promise<{ value: unknown } | null>
}

export type SalesPrivacyHandlerDeps = {
  em: EntityManager
  customerPersonLookupService?: CustomerPersonLookupServiceLike | null
  shippingCarrierService?: ShippingCarrierPrivacyServiceLike | null
  attachmentService?: SalesPrivacyAttachmentServiceLike | null
  moduleConfigService?: SalesPrivacyModuleConfigServiceLike | null
  cache?: CacheStrategy | null
  now?: () => Date
}

function scopeWhere(scope: PrivacyScope): Record<string, unknown> {
  if (!scope.organizationId) return { tenantId: scope.tenantId }
  return {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  }
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : String(value)
}

function parseJsonRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return null
    try {
      const parsed = JSON.parse(trimmed)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null
    } catch {
      return null
    }
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return null
}

function resolveRelationId(ref: unknown): string | null {
  if (!ref) return null
  if (typeof ref === 'string') return ref
  if (typeof ref === 'object' && 'id' in ref && typeof (ref as { id?: unknown }).id === 'string') {
    return (ref as { id: string }).id
  }
  return null
}

/**
 * VAT Directive 2006/112/EC Art. 226 buyer-block allowlist.
 * Rebuilds from scratch rather than copying so email, phone, contact block,
 * and arbitrary extra keys are always stripped.
 */
export function reduceCustomerSnapshotForLegalRetention(
  raw: unknown,
): Record<string, unknown> | null {
  const snapshot = parseJsonRecord(raw)
  if (!snapshot) return null
  const customerRaw = parseJsonRecord(snapshot.customer) ?? snapshot
  const customer: Record<string, unknown> = {}

  if (typeof customerRaw.id === 'string' && customerRaw.id) customer.id = customerRaw.id
  if (typeof customerRaw.kind === 'string' && customerRaw.kind) customer.kind = customerRaw.kind
  if (typeof customerRaw.displayName === 'string' && customerRaw.displayName) {
    customer.displayName = customerRaw.displayName
  }

  const personProfile = parseJsonRecord(customerRaw.personProfile)
  if (personProfile) {
    const reducedPerson: Record<string, unknown> = {}
    if (typeof personProfile.firstName === 'string' && personProfile.firstName) {
      reducedPerson.firstName = personProfile.firstName
    }
    if (typeof personProfile.lastName === 'string' && personProfile.lastName) {
      reducedPerson.lastName = personProfile.lastName
    }
    if (Object.keys(reducedPerson).length > 0) {
      customer.personProfile = reducedPerson
    }
  } else {
    if (typeof customerRaw.firstName === 'string' && customerRaw.firstName) {
      customer.firstName = customerRaw.firstName
    }
    if (typeof customerRaw.lastName === 'string' && customerRaw.lastName) {
      customer.lastName = customerRaw.lastName
    }
  }

  const companyProfile = parseJsonRecord(customerRaw.companyProfile)
  if (companyProfile) {
    if (typeof companyProfile.legalName === 'string' && companyProfile.legalName) {
      customer.companyProfile = { legalName: companyProfile.legalName }
    }
  } else if (typeof customerRaw.legalName === 'string' && customerRaw.legalName) {
    customer.legalName = customerRaw.legalName
  }

  if (Object.keys(customer).length === 0) return null
  return { customer }
}

export function reduceAddressSnapshotForLegalRetention(
  raw: unknown,
): Record<string, unknown> | null {
  const snapshot = parseJsonRecord(raw)
  if (!snapshot) return null
  const reduced: Record<string, unknown> = {}
  for (const key of ADDRESS_ALLOWED_KEYS) {
    const value = snapshot[key]
    if (typeof value === 'string' && value.length > 0) {
      reduced[key] = value
    }
  }
  return Object.keys(reduced).length > 0 ? reduced : null
}

export function reduceTaxInfoForLegalRetention(raw: unknown): Record<string, unknown> | null {
  const snapshot = parseJsonRecord(raw)
  if (!snapshot) return null
  const reduced: Record<string, unknown> = {}
  for (const key of TAX_INFO_ALLOWED_KEYS) {
    if (key in snapshot && snapshot[key] !== undefined && snapshot[key] !== null) {
      reduced[key] = snapshot[key]
    }
  }
  return Object.keys(reduced).length > 0 ? reduced : null
}

function isCommercialPayment(payment: Pick<SalesPayment, 'status'>): boolean {
  const status = typeof payment.status === 'string' ? payment.status.trim().toLowerCase() : ''
  if (!status) return true
  return !NON_COMMERCIAL_PAYMENT_STATUSES.has(status)
}

function computeRetainedUntilDate(
  placedAt: Date | string | null | undefined,
  createdAt: Date | string | null | undefined,
  retentionDays: number | null,
): string | null {
  if (retentionDays === null) return null
  const anchor = placedAt ?? createdAt
  if (!anchor) return null
  const date = anchor instanceof Date ? anchor : new Date(anchor)
  if (Number.isNaN(date.getTime())) return null
  return new Date(date.getTime() + retentionDays * DAY_MS).toISOString().slice(0, 10)
}

function parsePositiveDays(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.floor(raw)
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const num = Number(raw.trim())
    if (Number.isFinite(num) && num > 0) return Math.floor(num)
  }
  return null
}

function groupRetainedEntries(
  table: string,
  dates: Array<string | null>,
  subject: PrivacySubject,
): PrivacyRetainedEntry[] {
  if (dates.length === 0) return []
  const counts = new Map<string, { retainedUntil: string | null; count: number }>()
  for (const retainedUntil of dates) {
    const key = retainedUntil ?? '__null__'
    const current = counts.get(key)
    if (current) {
      current.count += 1
    } else {
      counts.set(key, { retainedUntil, count: 1 })
    }
  }
  return Array.from(counts.values())
    .sort((a, b) => (a.retainedUntil ?? '').localeCompare(b.retainedUntil ?? ''))
    .map((entry) => ({
      table,
      count: entry.count,
      reason: 'legal_retention' as const,
      retainedUntil: entry.retainedUntil,
      subject,
      disposition: 'retained_personal_data' as const,
      requiresRootRef: subject,
    }))
}

function resolveBlockerRetainedUntil(dates: Array<string | null>): string | null {
  if (dates.length === 0 || dates.some((value) => value === null)) return null
  return dates
    .filter((value): value is string => value !== null)
    .sort((a, b) => b.localeCompare(a))[0] ?? null
}

function emptyEraseResult(): PrivacyEraseResult {
  return {
    deleted: 0,
    anonymized: 0,
    retained: [],
    touched: [],
    filesToDelete: [],
    deletedRefs: [],
    anonymizedRefs: [],
    blockers: [],
    tableBreakdown: [],
  }
}

export function createSalesPrivacyHandler(deps: SalesPrivacyHandlerDeps): PrivacyHandler {
  const {
    em,
    customerPersonLookupService,
    shippingCarrierService,
    attachmentService,
    moduleConfigService,
    cache = null,
  } = deps

  const invalidateSalesCacheRefs = async (
    scope: PrivacyScope,
    refs: ReadonlyArray<Pick<PrivacyRecordRef, 'entityType' | 'recordId' | 'organizationId'>>,
    reason: string,
  ): Promise<void> => {
    if (!cache || refs.length === 0) return
    const resourceByEntityType: Record<string, string> = {
      'sales:sales_order': 'sales.order',
      'sales:sales_quote': 'sales.quote',
      'sales:sales_note': 'sales.note',
    }
    const seen = new Set<string>()
    for (const ref of refs) {
      const resource = resourceByEntityType[ref.entityType]
      if (!resource) continue
      const key = `${resource}:${ref.recordId}:${ref.organizationId ?? ''}`
      if (seen.has(key)) continue
      seen.add(key)
      await invalidateCrudCache(
        { resolve: () => cache } as never,
        resource,
        {
          id: ref.recordId,
          organizationId: ref.organizationId ?? scope.organizationId ?? null,
          tenantId: scope.tenantId,
        },
        scope.tenantId,
        reason,
      ).catch((error: unknown) => {
        getTelemetryRuntime()?.reportError(error, {
          module: 'sales',
          code: 'sales.privacy_cache_invalidation_failed',
        })
      })
    }
  }

  const resolveRetentionDays = async (scope: PrivacyScope): Promise<number | null> => {
    if (!moduleConfigService || !scope.tenantId) return null
    const readKey = async (name: string): Promise<unknown> => {
      if (typeof moduleConfigService.getValue === 'function') {
        return moduleConfigService.getValue('sales', name, {
          scope: { tenantId: scope.tenantId },
        })
      }
      if (typeof moduleConfigService.getRecord === 'function') {
        const rec = await moduleConfigService.getRecord('sales', name, {
          tenantId: scope.tenantId,
        })
        return rec?.value ?? null
      }
      return null
    }
    const primary = parsePositiveDays(await readKey('retention.commercialRecordsDays'))
    if (primary !== null) return primary
    return parsePositiveDays(await readKey('sales.retention.commercialRecordsDays'))
  }

  const findSubjectDocuments = async (
    targetEm: EntityManager,
    scope: PrivacyScope,
    personId: string,
    lock = false,
  ): Promise<{ orders: SalesOrder[]; quotes: SalesQuote[]; profileId: string | null }> => {
    if (!scope.tenantId || !UUID_RE.test(personId)) {
      return { orders: [], quotes: [], profileId: null }
    }
    const base = scopeWhere(scope)
    const decryptScope = { tenantId: scope.tenantId, organizationId: scope.organizationId }
    const profileId = customerPersonLookupService
      ? await customerPersonLookupService.getProfileId(scope, personId)
      : null

    const matchClauses: Array<Record<string, unknown>> = [{ customerEntityId: personId }]
    if (profileId && UUID_RE.test(profileId)) {
      matchClauses.push({ customerContactId: profileId })
    }
    const matchFilter = matchClauses.length === 1 ? matchClauses[0] : { $or: matchClauses }

    const [orders, quotes] = await Promise.all([
      findWithDecryption(
        targetEm,
        SalesOrder,
        { ...base, ...matchFilter },
        { orderBy: { createdAt: 'asc', id: 'asc' }, ...(lock ? { lockMode: LockMode.PESSIMISTIC_WRITE } : {}) },
        decryptScope,
      ),
      findWithDecryption(
        targetEm,
        SalesQuote,
        { ...base, ...matchFilter },
        { orderBy: { createdAt: 'asc', id: 'asc' }, ...(lock ? { lockMode: LockMode.PESSIMISTIC_WRITE } : {}) },
        decryptScope,
      ),
    ])
    return { orders, quotes, profileId }
  }

  return {
    async findSubjects(scope: PrivacyScope, lookup: PrivacyLookup): Promise<PrivacySubject[]> {
      if (!scope.tenantId) return []
      const personIds = getLookupValuesByKind(lookup, 'person_id').filter((id) => UUID_RE.test(id))
      if (personIds.length === 0) return []

      const base = scopeWhere(scope)
      const profileToPerson = new Map<string, string>()
      if (customerPersonLookupService?.getProfileIds) {
        const profileIdsByPerson = await customerPersonLookupService.getProfileIds(scope, personIds)
        for (const [personId, profileId] of profileIdsByPerson) {
          if (personIds.includes(personId) && UUID_RE.test(profileId)) profileToPerson.set(profileId, personId)
        }
      } else if (customerPersonLookupService) {
        for (const personId of personIds) {
          const profileId = await customerPersonLookupService.getProfileId(scope, personId)
          if (profileId && UUID_RE.test(profileId)) profileToPerson.set(profileId, personId)
        }
      }

      const profileIds = Array.from(profileToPerson.keys())
      const matchClauses: Array<Record<string, unknown>> = [{ customerEntityId: { $in: personIds } }]
      if (profileIds.length > 0) {
        matchClauses.push({ customerContactId: { $in: profileIds } })
      }
      const matchFilter = matchClauses.length === 1 ? matchClauses[0] : { $or: matchClauses }

      const [orders, quotes] = await Promise.all([
        em.find(SalesOrder, { ...base, ...matchFilter }, { fields: ['customerEntityId', 'customerContactId'] }),
        em.find(SalesQuote, { ...base, ...matchFilter }, { fields: ['customerEntityId', 'customerContactId'] }),
      ])

      const found = new Map<string, PrivacySubject>()
      for (const doc of [...orders, ...quotes]) {
        if (doc.customerEntityId && personIds.includes(doc.customerEntityId)) {
          found.set(doc.customerEntityId, { kind: 'customers:person', id: doc.customerEntityId })
        }
        if (doc.customerContactId) {
          const mappedPerson = profileToPerson.get(doc.customerContactId)
          if (mappedPerson) {
            found.set(mappedPerson, { kind: 'customers:person', id: mappedPerson })
          }
        }
      }
      return Array.from(found.values())
    },

    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      if (!request.subject || request.subject.kind !== 'customers:person') {
        return { sections: [], files: 0 }
      }
      const { orders, quotes } = await findSubjectDocuments(em, request.scope, request.subject.id)
      if (orders.length === 0 && quotes.length === 0) {
        return { sections: [], files: 0 }
      }

      const base = scopeWhere(request.scope)
      const orderIds = orders.map((order) => order.id)
      const quoteIds = quotes.map((quote) => quote.id)

      const [
        orderLines,
        quoteLines,
        invoices,
        creditMemos,
        payments,
        shipments,
        returns,
      ] = await Promise.all([
        orderIds.length > 0 ? em.count(SalesOrderLine, { ...base, order: { $in: orderIds } }) : 0,
        quoteIds.length > 0 ? em.count(SalesQuoteLine, { ...base, quote: { $in: quoteIds } }) : 0,
        orderIds.length > 0 ? em.find(SalesInvoice, { ...base, order: { $in: orderIds } }, { fields: ['id'] }) : [],
        orderIds.length > 0 ? em.find(SalesCreditMemo, { ...base, order: { $in: orderIds } }, { fields: ['id'] }) : [],
        orderIds.length > 0 ? em.count(SalesPayment, { ...base, order: { $in: orderIds } }) : 0,
        orderIds.length > 0 ? em.count(SalesShipment, { ...base, order: { $in: orderIds } }) : 0,
        orderIds.length > 0 ? em.count(SalesReturn, { ...base, order: { $in: orderIds } }) : 0,
      ])

      const invoiceIds = invoices.map((inv) => inv.id)
      const creditMemoIds = creditMemos.map((cm) => cm.id)
      const allContextIds = [...orderIds, ...quoteIds, ...invoiceIds, ...creditMemoIds]
      const docIds = [...orderIds, ...quoteIds]

      const [addresses, notes] = await Promise.all([
        docIds.length > 0
          ? em.count(SalesDocumentAddress, {
              ...base,
              $or: [
                ...(orderIds.length > 0 ? [{ order: { $in: orderIds } }] : []),
                ...(quoteIds.length > 0 ? [{ quote: { $in: quoteIds } }] : []),
                { documentId: { $in: docIds } },
              ],
            })
          : 0,
        allContextIds.length > 0
          ? em.count(SalesNote, {
              ...base,
              $or: [
                ...(orderIds.length > 0 ? [{ order: { $in: orderIds } }] : []),
                ...(quoteIds.length > 0 ? [{ quote: { $in: quoteIds } }] : []),
                { contextId: { $in: allContextIds } },
              ],
            })
          : 0,
      ])

      const sections = [
        ...(orders.length > 0 ? [{ key: 'orders', records: orders.length }] : []),
        ...(quotes.length > 0 ? [{ key: 'quotes', records: quotes.length }] : []),
        ...(orderLines > 0 ? [{ key: 'order_lines', records: orderLines }] : []),
        ...(quoteLines > 0 ? [{ key: 'quote_lines', records: quoteLines }] : []),
        ...(addresses > 0 ? [{ key: 'document_addresses', records: addresses }] : []),
        ...(invoices.length > 0 ? [{ key: 'invoices', records: invoices.length }] : []),
        ...(creditMemos.length > 0 ? [{ key: 'credit_memos', records: creditMemos.length }] : []),
        ...(notes > 0 ? [{ key: 'notes', records: notes }] : []),
        ...(payments > 0 ? [{ key: 'payments', records: payments }] : []),
        ...(shipments > 0 ? [{ key: 'shipments', records: shipments }] : []),
        ...(returns > 0 ? [{ key: 'returns', records: returns }] : []),
      ]

      let files = 0
      let bytes = 0
      if (attachmentService?.listByRecordRefs) {
        const attachmentRefs = [
          ...orderIds.map((recordId) => ({ entityType: 'sales:sales_order', recordId })),
          ...quoteIds.map((recordId) => ({ entityType: 'sales:sales_quote', recordId })),
          ...invoiceIds.map((recordId) => ({ entityType: 'sales:sales_invoice', recordId })),
          ...creditMemoIds.map((recordId) => ({ entityType: 'sales:sales_credit_memo', recordId })),
        ]
        if (attachmentRefs.length > 0) {
          const attachments = await attachmentService.listByRecordRefs(request.scope, attachmentRefs)
          files = attachments.length
          bytes = attachments.reduce((sum, item) => sum + item.fileSize, 0)
        }
      }

      return { sections, files, bytes }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      if (!request.subject || request.subject.kind !== 'customers:person') {
        return { sections: [] }
      }
      const { orders, quotes } = await findSubjectDocuments(em, request.scope, request.subject.id)
      if (orders.length === 0 && quotes.length === 0) {
        return { sections: [] }
      }

      const base = scopeWhere(request.scope)
      const decryptScope = { tenantId: request.scope.tenantId, organizationId: request.scope.organizationId }
      const orderIds = orders.map((order) => order.id)
      const quoteIds = quotes.map((quote) => quote.id)

      const [
        orderLines,
        quoteLines,
        invoices,
        creditMemos,
        payments,
        shipments,
        returns,
      ] = await Promise.all([
        orderIds.length > 0
          ? findWithDecryption(em, SalesOrderLine, { ...base, order: { $in: orderIds } }, undefined, decryptScope)
          : [],
        quoteIds.length > 0
          ? findWithDecryption(em, SalesQuoteLine, { ...base, quote: { $in: quoteIds } }, undefined, decryptScope)
          : [],
        orderIds.length > 0
          ? findWithDecryption(em, SalesInvoice, { ...base, order: { $in: orderIds } }, undefined, decryptScope)
          : [],
        orderIds.length > 0
          ? findWithDecryption(em, SalesCreditMemo, { ...base, order: { $in: orderIds } }, undefined, decryptScope)
          : [],
        orderIds.length > 0
          ? findWithDecryption(em, SalesPayment, { ...base, order: { $in: orderIds } }, undefined, decryptScope)
          : [],
        orderIds.length > 0
          ? findWithDecryption(em, SalesShipment, { ...base, order: { $in: orderIds } }, undefined, decryptScope)
          : [],
        orderIds.length > 0
          ? findWithDecryption(em, SalesReturn, { ...base, order: { $in: orderIds } }, undefined, decryptScope)
          : [],
      ])

      const invoiceIds = invoices.map((inv) => inv.id)
      const creditMemoIds = creditMemos.map((cm) => cm.id)
      const docIds = [...orderIds, ...quoteIds]
      const allContextIds = [...orderIds, ...quoteIds, ...invoiceIds, ...creditMemoIds]

      const [addresses, notes] = await Promise.all([
        docIds.length > 0
          ? findWithDecryption(
              em,
              SalesDocumentAddress,
              {
                ...base,
                $or: [
                  ...(orderIds.length > 0 ? [{ order: { $in: orderIds } }] : []),
                  ...(quoteIds.length > 0 ? [{ quote: { $in: quoteIds } }] : []),
                  { documentId: { $in: docIds } },
                ],
              },
              undefined,
              decryptScope,
            )
          : [],
        allContextIds.length > 0
          ? findWithDecryption(
              em,
              SalesNote,
              {
                ...base,
                $or: [
                  ...(orderIds.length > 0 ? [{ order: { $in: orderIds } }] : []),
                  ...(quoteIds.length > 0 ? [{ quote: { $in: quoteIds } }] : []),
                  { contextId: { $in: allContextIds } },
                ],
              },
              undefined,
              decryptScope,
            )
          : [],
      ])

      const sections: PrivacyExportResult['sections'] = []

      if (orders.length > 0) {
        sections.push({
          key: 'orders',
          records: orders.map((order) => ({
            id: order.id,
            orderNumber: order.orderNumber,
            status: order.status ?? null,
            fulfillmentStatus: order.fulfillmentStatus ?? null,
            paymentStatus: order.paymentStatus ?? null,
            currencyCode: order.currencyCode,
            subtotalNetAmount: order.subtotalNetAmount,
            subtotalGrossAmount: order.subtotalGrossAmount,
            taxTotalAmount: order.taxTotalAmount,
            grandTotalNetAmount: order.grandTotalNetAmount,
            grandTotalGrossAmount: order.grandTotalGrossAmount,
            customerSnapshot: parseJsonRecord(order.customerSnapshot),
            billingAddressSnapshot: parseJsonRecord(order.billingAddressSnapshot),
            shippingAddressSnapshot: parseJsonRecord(order.shippingAddressSnapshot),
            taxInfo: parseJsonRecord(order.taxInfo),
            comments: order.comments ?? null,
            internalNotes: order.internalNotes ?? null,
            externalReference: order.externalReference ?? null,
            customerReference: order.customerReference ?? null,
            placedAt: toIso(order.placedAt),
            createdAt: toIso(order.createdAt),
            updatedAt: toIso(order.updatedAt),
          })),
        })
      }

      if (quotes.length > 0) {
        sections.push({
          key: 'quotes',
          records: quotes.map((quote) => ({
            id: quote.id,
            quoteNumber: quote.quoteNumber,
            status: quote.status ?? null,
            currencyCode: quote.currencyCode,
            grandTotalNetAmount: quote.grandTotalNetAmount,
            grandTotalGrossAmount: quote.grandTotalGrossAmount,
            customerSnapshot: parseJsonRecord(quote.customerSnapshot),
            billingAddressSnapshot: parseJsonRecord(quote.billingAddressSnapshot),
            shippingAddressSnapshot: parseJsonRecord(quote.shippingAddressSnapshot),
            taxInfo: parseJsonRecord(quote.taxInfo),
            comments: quote.comments ?? null,
            externalReference: quote.externalReference ?? null,
            customerReference: quote.customerReference ?? null,
            placedAt: toIso(quote.placedAt),
            createdAt: toIso(quote.createdAt),
            updatedAt: toIso(quote.updatedAt),
          })),
        })
      }

      if (orderLines.length > 0) {
        sections.push({
          key: 'order_lines',
          records: orderLines.map((line) => ({
            id: line.id,
            orderId: resolveRelationId(line.order),
            lineNumber: line.lineNumber,
            name: line.name ?? null,
            description: line.description ?? null,
            comment: line.comment ?? null,
            quantity: line.quantity,
            currencyCode: line.currencyCode,
            totalNetAmount: line.totalNetAmount,
            totalGrossAmount: line.totalGrossAmount,
            configuration: parseJsonRecord(line.configuration),
          })),
        })
      }

      if (quoteLines.length > 0) {
        sections.push({
          key: 'quote_lines',
          records: quoteLines.map((line) => ({
            id: line.id,
            quoteId: resolveRelationId(line.quote),
            lineNumber: line.lineNumber,
            name: line.name ?? null,
            description: line.description ?? null,
            comment: line.comment ?? null,
            quantity: line.quantity,
            currencyCode: line.currencyCode,
            totalNetAmount: line.totalNetAmount,
            totalGrossAmount: line.totalGrossAmount,
            configuration: parseJsonRecord(line.configuration),
          })),
        })
      }

      if (addresses.length > 0) {
        sections.push({
          key: 'document_addresses',
          records: addresses.map((addr) => ({
            id: addr.id,
            documentId: addr.documentId,
            documentKind: addr.documentKind,
            name: addr.name ?? null,
            purpose: addr.purpose ?? null,
            companyName: addr.companyName ?? null,
            addressLine1: addr.addressLine1,
            addressLine2: addr.addressLine2 ?? null,
            buildingNumber: addr.buildingNumber ?? null,
            flatNumber: addr.flatNumber ?? null,
            city: addr.city ?? null,
            region: addr.region ?? null,
            postalCode: addr.postalCode ?? null,
            country: addr.country ?? null,
          })),
        })
      }

      if (invoices.length > 0) {
        sections.push({
          key: 'invoices',
          records: invoices.map((inv) => ({
            id: inv.id,
            orderId: resolveRelationId(inv.order),
            invoiceNumber: inv.invoiceNumber,
            status: inv.status ?? null,
            currencyCode: inv.currencyCode,
            grandTotalNetAmount: inv.grandTotalNetAmount,
            grandTotalGrossAmount: inv.grandTotalGrossAmount,
            issueDate: toIso(inv.issueDate),
            dueDate: toIso(inv.dueDate),
          })),
        })
      }

      if (creditMemos.length > 0) {
        sections.push({
          key: 'credit_memos',
          records: creditMemos.map((cm) => ({
            id: cm.id,
            orderId: resolveRelationId(cm.order),
            creditMemoNumber: cm.creditMemoNumber,
            status: cm.status ?? null,
            reason: cm.reason ?? null,
            currencyCode: cm.currencyCode,
            grandTotalGrossAmount: cm.grandTotalGrossAmount,
            issueDate: toIso(cm.issueDate),
          })),
        })
      }

      if (notes.length > 0) {
        sections.push({
          key: 'notes',
          records: notes.map((note) => ({
            id: note.id,
            contextType: note.contextType,
            contextId: note.contextId,
            body: note.body,
            createdAt: toIso(note.createdAt),
          })),
        })
      }

      if (payments.length > 0) {
        sections.push({
          key: 'payments',
          records: payments.map((payment) => ({
            id: payment.id,
            orderId: resolveRelationId(payment.order),
            paymentReference: payment.paymentReference ?? null,
            status: payment.status ?? null,
            amount: payment.amount,
            currencyCode: payment.currencyCode,
            receivedAt: toIso(payment.receivedAt),
          })),
        })
      }

      if (shipments.length > 0) {
        sections.push({
          key: 'shipments',
          records: shipments.map((shipment) => ({
            id: shipment.id,
            orderId: resolveRelationId(shipment.order),
            shipmentNumber: shipment.shipmentNumber ?? null,
            status: shipment.status ?? null,
            carrierName: shipment.carrierName ?? null,
            trackingNumbers: shipment.trackingNumbers ?? null,
            notes: shipment.notesText ?? null,
            shippedAt: toIso(shipment.shippedAt),
            deliveredAt: toIso(shipment.deliveredAt),
          })),
        })
      }

      if (returns.length > 0) {
        sections.push({
          key: 'returns',
          records: returns.map((ret) => ({
            id: ret.id,
            orderId: resolveRelationId(ret.order),
            returnNumber: ret.returnNumber,
            status: ret.status ?? null,
            reason: ret.reason ?? null,
            notes: ret.notes ?? null,
            returnedAt: toIso(ret.returnedAt),
          })),
        })
      }

      const files: PrivacyExportFileRef[] = []
      if (attachmentService?.listByRecordRefs) {
        const attachmentRefs = [
          ...orderIds.map((recordId) => ({ entityType: 'sales:sales_order', recordId })),
          ...quoteIds.map((recordId) => ({ entityType: 'sales:sales_quote', recordId })),
          ...invoiceIds.map((recordId) => ({ entityType: 'sales:sales_invoice', recordId })),
          ...creditMemoIds.map((recordId) => ({ entityType: 'sales:sales_credit_memo', recordId })),
        ]
        if (attachmentRefs.length > 0) {
          const attachments = await attachmentService.listByRecordRefs(request.scope, attachmentRefs)
          for (const item of attachments) {
            files.push({ attachmentId: item.attachmentId, fileName: item.fileName })
          }
        }
      }

      return { sections, files: files.length > 0 ? files : undefined }
    },

    async eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      const erase = async (ownerTx?: EntityManager): Promise<PrivacyEraseResult> => {
        const ownerEm = ownerTx ?? em
        if (!request.subject || request.subject.kind !== 'customers:person') {
          return emptyEraseResult()
        }

        const subject = request.subject
        const mode = resolveEffectiveEraseMode(opts, 'anonymize')
        const matched = await findSubjectDocuments(ownerEm, request.scope, subject.id, !opts.dryRun && mode === 'hard_delete')
        if (matched.orders.length === 0 && matched.quotes.length === 0) return emptyEraseResult()

        const fallbackToAnonymize = opts.fallbackToAnonymize === true
        const hasOtherParty = (document: SalesOrder | SalesQuote) =>
          Boolean(
            (document.customerEntityId && document.customerEntityId !== subject.id) ||
            (document.customerContactId && document.customerContactId !== matched.profileId),
          )
        const sharedOrders = matched.orders.filter(hasOtherParty)
        const sharedQuotes = matched.quotes.filter(hasOtherParty)
        const orders = matched.orders.filter((order) => !hasOtherParty(order))
        const quotes = matched.quotes.filter((quote) => !hasOtherParty(quote))
        const sharedRetained: PrivacyRetainedEntry[] = [
          { table: 'sales_orders', count: sharedOrders.length },
          { table: 'sales_quotes', count: sharedQuotes.length },
        ].filter((entry) => entry.count > 0).map((entry) => ({
          ...entry,
          reason: 'other_party',
          retainedUntil: null,
          subject,
          disposition: 'retained_personal_data',
          requiresRootRef: subject,
        }))
        const base = scopeWhere(request.scope)
        const decryptScope = { tenantId: request.scope.tenantId, organizationId: request.scope.organizationId }
        const orderIds = orders.map((order) => order.id)
        const quoteIds = quotes.map((quote) => quote.id)

        const [
          invoices,
          payments,
          creditMemos,
          orderLines,
          quoteLines,
          shipments,
          returns,
          retentionDays,
        ] = await Promise.all([
          orderIds.length > 0
            ? findWithDecryption(ownerEm, SalesInvoice, { ...base, order: { $in: orderIds } }, undefined, decryptScope)
            : [],
          orderIds.length > 0
            ? findWithDecryption(ownerEm, SalesPayment, { ...base, order: { $in: orderIds } }, undefined, decryptScope)
            : [],
          orderIds.length > 0
            ? findWithDecryption(ownerEm, SalesCreditMemo, { ...base, order: { $in: orderIds } }, undefined, decryptScope)
            : [],
          orderIds.length > 0
            ? findWithDecryption(ownerEm, SalesOrderLine, { ...base, order: { $in: orderIds } }, undefined, decryptScope)
            : [],
          quoteIds.length > 0
            ? findWithDecryption(ownerEm, SalesQuoteLine, { ...base, quote: { $in: quoteIds } }, undefined, decryptScope)
            : [],
          orderIds.length > 0
            ? findWithDecryption(ownerEm, SalesShipment, { ...base, order: { $in: orderIds } }, undefined, decryptScope)
            : [],
          orderIds.length > 0
            ? findWithDecryption(ownerEm, SalesReturn, { ...base, order: { $in: orderIds } }, undefined, decryptScope)
            : [],
          resolveRetentionDays(request.scope),
        ])

        const invoicedOrderIds = new Set(
          invoices.map((inv) => resolveRelationId(inv.order)).filter((id): id is string => Boolean(id)),
        )
        const paidOrderIds = new Set(
          payments
            .filter((payment) => isCommercialPayment(payment))
            .map((payment) => resolveRelationId(payment.order))
            .filter((id): id is string => Boolean(id)),
        )

        const commercialOrders: SalesOrder[] = []
        const nonCommercialOrders: SalesOrder[] = []
        for (const order of orders) {
          if (invoicedOrderIds.has(order.id) || paidOrderIds.has(order.id)) {
            commercialOrders.push(order)
          } else {
            nonCommercialOrders.push(order)
          }
        }

        const commercialOrderIds = new Set(commercialOrders.map((order) => order.id))
        const nonCommercialOrderIds = nonCommercialOrders.map((order) => order.id)
        const commercialInvoices = invoices.filter((inv) => {
          const oid = resolveRelationId(inv.order)
          return oid !== null && commercialOrderIds.has(oid)
        })

        const orderRetainedUntil = new Map<string, string | null>()
        for (const order of commercialOrders) {
          orderRetainedUntil.set(
            order.id,
            computeRetainedUntilDate(order.placedAt, order.createdAt, retentionDays),
          )
        }

        const linkedOrderIds = new Set(
          [...payments, ...shipments, ...returns, ...creditMemos]
            .map((row) => resolveRelationId(row.order))
            .filter((id): id is string => id !== null),
        )
        if (mode === 'hard_delete' && nonCommercialOrderIds.length > 0) {
          const linkedFilters = { ...base, order: { $in: nonCommercialOrderIds } }
          const [allocations, recurrences, periods] = await Promise.all([
            ownerEm.find(SalesPaymentAllocation, linkedFilters, { fields: ['order'] }),
            ownerEm.find(SalesOrderRecurrence, { ...base, orderId: { $in: nonCommercialOrderIds } }, { fields: ['orderId'] }),
            ownerEm.find(SalesRecurringPeriod, linkedFilters, { fields: ['order'] }),
          ])
          for (const row of [...allocations, ...periods]) {
            const id = resolveRelationId(row.order)
            if (id) linkedOrderIds.add(id)
          }
          for (const recurrence of recurrences) linkedOrderIds.add(recurrence.orderId)
        }

        const linkedOrders = nonCommercialOrders.filter((order) => linkedOrderIds.has(order.id))
        const linkedRetained: PrivacyRetainedEntry[] = mode === 'hard_delete' && linkedOrders.length > 0
          ? [{
              table: 'sales_orders',
              count: linkedOrders.length,
              reason: 'other_party',
              retainedUntil: null,
              subject,
              disposition: 'retained_personal_data',
              requiresRootRef: subject,
            }]
          : []
        const retained: PrivacyRetainedEntry[] = [
          ...groupRetainedEntries(
            'sales_orders',
            commercialOrders.map((order) => orderRetainedUntil.get(order.id) ?? null),
            subject,
          ),
          ...groupRetainedEntries(
            'sales_invoices',
            commercialInvoices.map((inv) => {
              const oid = resolveRelationId(inv.order)
              return oid ? (orderRetainedUntil.get(oid) ?? null) : null
            }),
            subject,
          ),
          ...sharedRetained,
          ...linkedRetained,
        ]

        if (mode === 'hard_delete' && !fallbackToAnonymize && retained.length > 0) {
          const legalBlockers: PrivacyEraseBlocker[] = [
            { table: 'sales_orders', count: commercialOrders.length },
            { table: 'sales_invoices', count: commercialInvoices.length },
          ].filter((entry) => entry.count > 0).map((entry) => ({
            ...entry,
            reason: 'legal_retention',
            subject,
            retainedUntil: resolveBlockerRetainedUntil(
              retained.filter((row) => row.table === entry.table && row.reason === 'legal_retention').map((row) => row.retainedUntil),
            ),
            canFallbackAnonymize: true,
            requiresRootRef: subject,
          }))
          const blockers: PrivacyEraseBlocker[] = [
            ...legalBlockers,
            ...sharedRetained.map(({ table, count }) => ({
              table, count, reason: 'other_party' as const, subject, canFallbackAnonymize: true, requiresRootRef: subject,
            })),
            ...linkedRetained.map(({ table, count }) => ({
              table, count, reason: 'referential_integrity' as const, subject, canFallbackAnonymize: true, requiresRootRef: subject,
            })),
          ]
          return {
            ...emptyEraseResult(),
            blockers,
            tableBreakdown: blockers.map(({ table, count, reason }) => ({ table, action: 'blocked', count, reason })),
          }
        }

        const ordersToDelete = mode === 'hard_delete'
          ? nonCommercialOrders.filter((order) => !linkedOrderIds.has(order.id))
          : []
        const quotesToDelete = mode === 'hard_delete' ? quotes : []
        const deletedOrderIds = new Set(ordersToDelete.map((order) => order.id))
        const deletedQuoteIds = new Set(quotesToDelete.map((quote) => quote.id))
        const ordersToAnonymize = nonCommercialOrders.filter((order) => !deletedOrderIds.has(order.id))
        const quotesToAnonymize = quotes.filter((quote) => !deletedQuoteIds.has(quote.id))
        const hardOrderFilter = { ...base, order: { $in: [...deletedOrderIds] } }
        const hardQuoteFilter = { ...base, quote: { $in: [...deletedQuoteIds] } }
        const [orderAdjustments, quoteAdjustments, quoteRecurrences, tagAssignments] = await Promise.all([
          ordersToDelete.length > 0
            ? ownerEm.find(SalesOrderAdjustment, hardOrderFilter, { fields: ['id', 'organizationId'] })
            : [],
          quotesToDelete.length > 0
            ? ownerEm.find(SalesQuoteAdjustment, hardQuoteFilter, { fields: ['id', 'organizationId'] })
            : [],
          quotesToDelete.length > 0
            ? ownerEm.find(SalesQuoteRecurrence, hardQuoteFilter, { fields: ['id', 'organizationId'] })
            : [],
          ordersToDelete.length > 0 || quotesToDelete.length > 0
            ? ownerEm.find(SalesDocumentTagAssignment, {
                ...base,
                $or: [
                  { order: hardOrderFilter.order },
                  { quote: hardQuoteFilter.quote },
                  { documentId: { $in: [...deletedOrderIds, ...deletedQuoteIds] } },
                ],
              }, { fields: ['id', 'organizationId'] })
            : [],
        ])
        const belongsToDeletedOrder = (line: SalesOrderLine) => deletedOrderIds.has(resolveRelationId(line.order) ?? '')
        const belongsToDeletedQuote = (line: SalesQuoteLine) => deletedQuoteIds.has(resolveRelationId(line.quote) ?? '')
        const deletedOrderLines = orderLines.filter(belongsToDeletedOrder)
        const deletedQuoteLines = quoteLines.filter(belongsToDeletedQuote)

        const invoiceIds = invoices.map((inv) => inv.id)
        const creditMemoIds = creditMemos.map((cm) => cm.id)
        const allDocIds = [...orderIds, ...quoteIds]
        const allContextIds = [...orderIds, ...quoteIds, ...invoiceIds, ...creditMemoIds]

        const [addresses, notes] = await Promise.all([
          allDocIds.length > 0
            ? findWithDecryption(
                ownerEm,
                SalesDocumentAddress,
                {
                  ...base,
                  $or: [
                    ...(orderIds.length > 0 ? [{ order: { $in: orderIds } }] : []),
                    ...(quoteIds.length > 0 ? [{ quote: { $in: quoteIds } }] : []),
                    { documentId: { $in: allDocIds } },
                  ],
                },
                undefined,
                decryptScope,
              )
            : [],
          allContextIds.length > 0
            ? findWithDecryption(
                ownerEm,
                SalesNote,
                {
                  ...base,
                  $or: [
                    ...(orderIds.length > 0 ? [{ order: { $in: orderIds } }] : []),
                    ...(quoteIds.length > 0 ? [{ quote: { $in: quoteIds } }] : []),
                    { contextId: { $in: allContextIds } },
                  ],
                },
                undefined,
                decryptScope,
              )
            : [],
        ])

        const commercialAddresses: SalesDocumentAddress[] = []
        const deletableAddresses: SalesDocumentAddress[] = []
        for (const addr of addresses) {
          const oid = resolveRelationId(addr.order) ?? (addr.documentKind === 'order' ? addr.documentId : null)
          if (oid && commercialOrderIds.has(oid)) {
            commercialAddresses.push(addr)
          } else {
            deletableAddresses.push(addr)
          }
        }

        // Only collect attachments for quotes and non-commercial orders; commercial order files are retained
        const filesToDelete: string[] = []
        if (attachmentService?.listByRecordRefs) {
          const deletableAttachmentRefs = [
            ...nonCommercialOrderIds.map((recordId) => ({ entityType: 'sales:sales_order', recordId })),
            ...quoteIds.map((recordId) => ({ entityType: 'sales:sales_quote', recordId })),
          ]
          if (deletableAttachmentRefs.length > 0) {
            const attachments = await attachmentService.listByRecordRefs(request.scope, deletableAttachmentRefs)
            for (const item of attachments) {
              filesToDelete.push(item.attachmentId)
            }
          }
        }

        const deletedGraphs = [
          { table: 'sales_orders', entityType: 'sales:sales_order', records: ordersToDelete },
          { table: 'sales_quotes', entityType: 'sales:sales_quote', records: quotesToDelete },
          { table: 'sales_order_lines', entityType: 'sales:sales_order_line', records: deletedOrderLines },
          { table: 'sales_quote_lines', entityType: 'sales:sales_quote_line', records: deletedQuoteLines },
          { table: 'sales_order_adjustments', entityType: 'sales:sales_order_adjustment', records: orderAdjustments },
          { table: 'sales_quote_adjustments', entityType: 'sales:sales_quote_adjustment', records: quoteAdjustments },
          { table: 'sales_quote_recurrences', entityType: 'sales:sales_quote_recurrence', records: quoteRecurrences },
          { table: 'sales_document_tag_assignments', entityType: 'sales:sales_document_tag_assignment', records: tagAssignments },
        ]
        const deletedRefs: PrivacyRecordRef[] = [
          ...deletedGraphs.flatMap(({ entityType, records }) => records.map((record) => ({
            entityType,
            recordId: record.id,
            organizationId: record.organizationId ?? null,
          }))),
          ...deletableAddresses.map((addr) => ({
            entityType: 'sales:sales_document_address',
            recordId: addr.id,
            organizationId: addr.organizationId ?? null,
          })),
          ...notes.map((note) => ({
            entityType: 'sales:sales_note',
            recordId: note.id,
            organizationId: note.organizationId ?? null,
          })),
        ]

        const anonymizedRefs: PrivacyRecordRef[] = [
          ...ordersToAnonymize.map((order) => ({
            entityType: 'sales:sales_order',
            recordId: order.id,
            organizationId: order.organizationId ?? null,
          })),
          ...quotesToAnonymize.map((quote) => ({
            entityType: 'sales:sales_quote',
            recordId: quote.id,
            organizationId: quote.organizationId ?? null,
          })),
        ]

        const commercialTouchedRefs: PrivacyRecordRef[] = [
          ...commercialOrders.map((order) => ({
            entityType: 'sales:sales_order',
            recordId: order.id,
            organizationId: order.organizationId ?? null,
          })),
          ...commercialAddresses.map((addr) => ({
            entityType: 'sales:sales_document_address',
            recordId: addr.id,
            organizationId: addr.organizationId ?? null,
          })),
          ...commercialInvoices.map((inv) => ({
            entityType: 'sales:sales_invoice',
            recordId: inv.id,
            organizationId: inv.organizationId ?? null,
          })),
          ...creditMemos.map((cm) => ({
            entityType: 'sales:sales_credit_memo',
            recordId: cm.id,
            organizationId: cm.organizationId ?? null,
          })),
          ...orderLines.filter((line) => !belongsToDeletedOrder(line)).map((line) => ({
            entityType: 'sales:sales_order_line',
            recordId: line.id,
            organizationId: line.organizationId ?? null,
          })),
          ...quoteLines.filter((line) => !belongsToDeletedQuote(line)).map((line) => ({
            entityType: 'sales:sales_quote_line',
            recordId: line.id,
            organizationId: line.organizationId ?? null,
          })),
          ...payments.map((payment) => ({
            entityType: 'sales:sales_payment',
            recordId: payment.id,
            organizationId: payment.organizationId ?? null,
          })),
          ...shipments.map((shipment) => ({
            entityType: 'sales:sales_shipment',
            recordId: shipment.id,
            organizationId: shipment.organizationId ?? null,
          })),
          ...returns.map((ret) => ({
            entityType: 'sales:sales_return',
            recordId: ret.id,
            organizationId: ret.organizationId ?? null,
          })),
        ]

        const tableBreakdown: PrivacyEraseTableBreakdown[] = [
          ...(commercialOrders.length > 0
            ? [{ table: 'sales_orders', action: 'retain' as const, count: commercialOrders.length, reason: 'legal_retention' as const }]
            : []),
          ...(commercialInvoices.length > 0
            ? [{ table: 'sales_invoices', action: 'retain' as const, count: commercialInvoices.length, reason: 'legal_retention' as const }]
            : []),
          ...[...sharedRetained, ...linkedRetained].map(({ table, count, reason }) => ({
            table, action: 'retain' as const, count, reason,
          })),
          ...deletedGraphs.filter(({ records }) => records.length > 0).map(({ table, records }) => ({
            table, action: 'delete' as const, count: records.length,
          })),
          ...(ordersToAnonymize.length > 0
            ? [{ table: 'sales_orders', action: 'anonymize' as const, count: ordersToAnonymize.length }]
            : []),
          ...(quotesToAnonymize.length > 0
            ? [{ table: 'sales_quotes', action: 'anonymize' as const, count: quotesToAnonymize.length }]
            : []),
          ...(deletableAddresses.length > 0
            ? [{ table: 'sales_document_addresses', action: 'delete' as const, count: deletableAddresses.length }]
            : []),
          ...(notes.length > 0
            ? [{ table: 'sales_notes', action: 'delete' as const, count: notes.length }]
            : []),
        ]

        const deletedCount = deletedRefs.length
        const anonymizedCount = anonymizedRefs.length

        if (opts.dryRun) {
          const dryRunCarrierRefs =
            shippingCarrierService && nonCommercialOrderIds.length > 0
              ? await shippingCarrierService.clearForOrders(request.scope, nonCommercialOrderIds, {
                  dryRun: true,
                  em: ownerEm,
                })
              : []
          return {
            deleted: deletedCount,
            anonymized: anonymizedCount,
            retained,
            touched: [...deletedRefs, ...anonymizedRefs, ...commercialTouchedRefs, ...dryRunCarrierRefs],
            filesToDelete,
            deletedRefs,
            anonymizedRefs,
            blockers: [],
            tableBreakdown,
          }
        }

        let carrierTouchedRefs: PrivacyRecordRef[] = []

        const mutate = async (tx: EntityManager) => {
          // 1. Reduce commercial orders to VAT Art. 226 buyer block
          if (commercialOrders.length > 0) {
            const managedCommercial = await findWithDecryption(
              tx,
              SalesOrder,
              { ...base, id: { $in: Array.from(commercialOrderIds) } },
              undefined,
              decryptScope,
            )
            for (const order of managedCommercial) {
              order.customerSnapshot = reduceCustomerSnapshotForLegalRetention(order.customerSnapshot)
              order.billingAddressSnapshot = reduceAddressSnapshotForLegalRetention(order.billingAddressSnapshot)
              order.shippingAddressSnapshot = reduceAddressSnapshotForLegalRetention(order.shippingAddressSnapshot)
              order.taxInfo = reduceTaxInfoForLegalRetention(order.taxInfo)
              order.addressCustomValues = null
              order.comments = null
              order.internalNotes = null
              order.externalReference = null
              order.customerReference = null
              order.metadata = null
            }
          }

          // 2. Anonymize non-commercial orders
          if (ordersToAnonymize.length > 0) {
            const managedNonCommercial = await findWithDecryption(tx, SalesOrder, {
              ...base,
              id: { $in: ordersToAnonymize.map((order) => order.id) },
            }, undefined, decryptScope)
            for (const order of managedNonCommercial) {
              order.customerSnapshot = null
              order.billingAddressSnapshot = null
              order.shippingAddressSnapshot = null
              order.addressCustomValues = null
              order.taxInfo = null
              order.comments = null
              order.internalNotes = null
              order.externalReference = null
              order.customerReference = null
              order.metadata = null
            }
          }

          // 3. Anonymize quotes
          if (quotesToAnonymize.length > 0) {
            const managedQuotes = await findWithDecryption(tx, SalesQuote, {
              ...base,
              id: { $in: quotesToAnonymize.map((quote) => quote.id) },
            }, undefined, decryptScope)
            for (const quote of managedQuotes) {
              quote.customerSnapshot = null
              quote.billingAddressSnapshot = null
              quote.shippingAddressSnapshot = null
              quote.addressCustomValues = null
              quote.taxInfo = null
              quote.comments = null
              quote.externalReference = null
              quote.customerReference = null
              quote.acceptanceToken = null
              quote.metadata = null
            }
          }

          // 4. Null free-text / metadata fields on lines
          const retainedOrderIds = orderIds.filter((id) => !deletedOrderIds.has(id))
          if (retainedOrderIds.length > 0) {
            const managedOrderLines = await findWithDecryption(tx, SalesOrderLine, {
              ...base,
              order: { $in: retainedOrderIds },
            }, undefined, decryptScope)
            for (const line of managedOrderLines) {
              line.description = null
              line.comment = null
              line.configuration = null
              line.metadata = null
            }
          }
          const retainedQuoteIds = quoteIds.filter((id) => !deletedQuoteIds.has(id))
          if (retainedQuoteIds.length > 0) {
            const managedQuoteLines = await findWithDecryption(tx, SalesQuoteLine, {
              ...base,
              quote: { $in: retainedQuoteIds },
            }, undefined, decryptScope)
            for (const line of managedQuoteLines) {
              line.description = null
              line.comment = null
              line.configuration = null
              line.metadata = null
            }
          }

          // 5. Invoices, credit memos, payments, shipments, returns
          if (commercialInvoices.length > 0) {
            const managedInvoices = await findWithDecryption(tx, SalesInvoice, {
              ...base,
              id: { $in: commercialInvoices.map((inv) => inv.id) },
            }, undefined, decryptScope)
            for (const inv of managedInvoices) {
              inv.metadata = null
            }
          }
          if (creditMemoIds.length > 0) {
            const managedMemos = await findWithDecryption(tx, SalesCreditMemo, {
              ...base,
              id: { $in: creditMemoIds },
            }, undefined, decryptScope)
            for (const cm of managedMemos) {
              cm.reason = null
              cm.metadata = null
            }
          }
          if (payments.length > 0) {
            const managedPayments = await findWithDecryption(tx, SalesPayment, {
              ...base,
              id: { $in: payments.map((p) => p.id) },
            }, undefined, decryptScope)
            for (const payment of managedPayments) {
              const oid = resolveRelationId(payment.order)
              payment.metadata = null
              if (!oid || !commercialOrderIds.has(oid)) {
                payment.paymentReference = null
              }
            }
          }
          if (shipments.length > 0) {
            const managedShipments = await findWithDecryption(tx, SalesShipment, {
              ...base,
              id: { $in: shipments.map((s) => s.id) },
            }, undefined, decryptScope)
            for (const shipment of managedShipments) {
              shipment.notesText = null
              shipment.metadata = null
            }
          }
          if (returns.length > 0) {
            const managedReturns = await findWithDecryption(tx, SalesReturn, {
              ...base,
              id: { $in: returns.map((r) => r.id) },
            }, undefined, decryptScope)
            for (const ret of managedReturns) {
              ret.reason = null
              ret.notes = null
            }
          }

          // 6. Strip non-address metadata from commercial document addresses; delete others
          if (commercialAddresses.length > 0) {
            const managedCommercialAddresses = await findWithDecryption(tx, SalesDocumentAddress, {
              ...base,
              id: { $in: commercialAddresses.map((addr) => addr.id) },
            }, undefined, decryptScope)
            for (const addr of managedCommercialAddresses) {
              addr.customerAddressId = null
              addr.purpose = null
              addr.latitude = null
              addr.longitude = null
              addr.customValues = null
            }
          }
          if (deletableAddresses.length > 0) {
            await tx.nativeDelete(SalesDocumentAddress, {
              ...base,
              id: { $in: deletableAddresses.map((addr) => addr.id) },
            })
          }

          // 7. Delete all sales notes for matched documents
          if (notes.length > 0) {
            await tx.nativeDelete(SalesNote, {
              ...base,
              id: { $in: notes.map((note) => note.id) },
            })
          }

          // 8. Clear shipping carrier personal data for non-commercial orders
          if (shippingCarrierService && nonCommercialOrderIds.length > 0) {
            carrierTouchedRefs = await shippingCarrierService.clearForOrders(
              request.scope,
              nonCommercialOrderIds,
              { dryRun: false, em: tx },
            )
          }

          await tx.flush()
          if (tagAssignments.length > 0) {
            await tx.nativeDelete(SalesDocumentTagAssignment, { ...base, id: { $in: tagAssignments.map((tag) => tag.id) } })
          }
          await markErasedDocumentCreationKeys(tx, request.scope.tenantId, 'order', ordersToDelete)
          await markErasedDocumentCreationKeys(tx, request.scope.tenantId, 'quote', quotesToDelete)
          if (ordersToDelete.length > 0) {
            await tx.nativeDelete(SalesOrderAdjustment, hardOrderFilter)
            await tx.nativeDelete(SalesOrderLine, hardOrderFilter)
            await tx.nativeDelete(SalesOrder, { ...base, id: { $in: [...deletedOrderIds] } })
          }
          if (quotesToDelete.length > 0) {
            await tx.nativeDelete(SalesQuoteRecurrence, hardQuoteFilter)
            await tx.nativeDelete(SalesQuoteAdjustment, hardQuoteFilter)
            await tx.nativeDelete(SalesQuoteLine, hardQuoteFilter)
            await tx.nativeDelete(SalesQuote, { ...base, id: { $in: [...deletedQuoteIds] } })
          }
        }

        await mutate(ownerEm)

        return {
          deleted: deletedCount,
          anonymized: anonymizedCount,
          retained,
          touched: [...deletedRefs, ...anonymizedRefs, ...commercialTouchedRefs, ...carrierTouchedRefs],
          filesToDelete,
          deletedRefs,
          anonymizedRefs,
          blockers: [],
          tableBreakdown,
        }
      }

      const withReceipt = opts.dryRun ? undefined : opts.execution?.withReceipt
      const result = withReceipt
        ? await withReceipt('erase', erase)
        : opts.dryRun
          ? await erase()
          : await em.fork().transactional(erase)
      if (!opts.dryRun && !result.blockers?.length && result.touched.length > 0) {
        await invalidateSalesCacheRefs(request.scope, result.touched, 'privacy_erase')
      }
      return result
    },

    async pruneExpired(
      scope: PrivacyScope,
      olderThan: Date,
      opts: { dryRun: boolean; limit: number },
    ): Promise<{ deleted: number; anonymized: number; done: boolean }> {
      if (!scope.tenantId || opts.limit <= 0) {
        return { deleted: 0, anonymized: 0, done: true }
      }
      const base = scopeWhere(scope)
      const decryptScope = { tenantId: scope.tenantId, organizationId: scope.organizationId }

      const candidates = await findWithDecryption(
        em,
        SalesOrder,
        {
          ...base,
          $and: [
            {
              $or: [
                { placedAt: { $lt: olderThan } },
                { placedAt: null, createdAt: { $lt: olderThan } },
              ],
            },
            {
              $or: [
                { customerSnapshot: { $ne: null } },
                { billingAddressSnapshot: { $ne: null } },
                { shippingAddressSnapshot: { $ne: null } },
                { taxInfo: { $ne: null } },
                { customerEntityId: { $ne: null } },
                { customerContactId: { $ne: null } },
              ],
            },
          ],
        },
        { orderBy: { id: 'asc' }, limit: opts.limit + 1 },
        decryptScope,
      )

      const done = candidates.length <= opts.limit
      const batch = candidates.slice(0, opts.limit)
      if (batch.length === 0) {
        return { deleted: 0, anonymized: 0, done: true }
      }

      if (opts.dryRun) {
        return { deleted: 0, anonymized: batch.length, done }
      }

      const orderIds = batch.map((order) => order.id)
      let deletedCount = 0

      await em.fork().transactional(async (tx) => {
        const managedOrders = await findWithDecryption(tx, SalesOrder, { ...base, id: { $in: orderIds } }, undefined, decryptScope)
        for (const order of managedOrders) {
          order.customerEntityId = null
          order.customerContactId = null
          order.customerSnapshot = null
          order.billingAddressSnapshot = null
          order.shippingAddressSnapshot = null
          order.addressCustomValues = null
          order.taxInfo = null
          order.comments = null
          order.internalNotes = null
          order.externalReference = null
          order.customerReference = null
          order.metadata = null
        }

        const [lines, invoices, creditMemos, payments, shipments, returns] = await Promise.all([
          tx.find(SalesOrderLine, { ...base, order: { $in: orderIds } }),
          tx.find(SalesInvoice, { ...base, order: { $in: orderIds } }),
          tx.find(SalesCreditMemo, { ...base, order: { $in: orderIds } }),
          tx.find(SalesPayment, { ...base, order: { $in: orderIds } }),
          tx.find(SalesShipment, { ...base, order: { $in: orderIds } }),
          tx.find(SalesReturn, { ...base, order: { $in: orderIds } }),
        ])

        for (const line of lines) {
          line.description = null
          line.comment = null
          line.configuration = null
          line.metadata = null
        }
        for (const inv of invoices) {
          inv.metadata = null
        }
        for (const cm of creditMemos) {
          cm.reason = null
          cm.metadata = null
        }
        for (const payment of payments) {
          payment.paymentReference = null
          payment.metadata = null
        }
        for (const shipment of shipments) {
          shipment.notesText = null
          shipment.metadata = null
        }
        for (const ret of returns) {
          ret.reason = null
          ret.notes = null
        }

        const invoiceIds = invoices.map((inv) => inv.id)
        const creditMemoIds = creditMemos.map((cm) => cm.id)
        const contextIds = [...orderIds, ...invoiceIds, ...creditMemoIds]

        const deletedAddresses = await tx.nativeDelete(SalesDocumentAddress, {
          ...base,
          $or: [{ order: { $in: orderIds } }, { documentId: { $in: orderIds } }],
        })
        const deletedNotes = await tx.nativeDelete(SalesNote, {
          ...base,
          $or: [{ order: { $in: orderIds } }, { contextId: { $in: contextIds } }],
        })
        deletedCount = deletedAddresses + deletedNotes

        if (shippingCarrierService) {
          await shippingCarrierService.clearForOrders(scope, orderIds, { dryRun: false, em: tx })
        }

        await tx.flush()

        if (attachmentService?.listByRecordRefs && attachmentService?.deleteByIds) {
          const refs = [
            ...orderIds.map((recordId) => ({ entityType: 'sales:sales_order', recordId })),
            ...invoiceIds.map((recordId) => ({ entityType: 'sales:sales_invoice', recordId })),
            ...creditMemoIds.map((recordId) => ({ entityType: 'sales:sales_credit_memo', recordId })),
          ]
          const attachments = await attachmentService.listByRecordRefs(scope, refs)
          const attachmentIds = attachments.map((item) => item.attachmentId)
          if (attachmentIds.length > 0) {
            await attachmentService.deleteByIds(scope, attachmentIds)
          }
        }
      })

      await invalidateSalesCacheRefs(
        scope,
        batch.map((order) => ({
          entityType: 'sales:sales_order',
          recordId: order.id,
          organizationId: order.organizationId ?? scope.organizationId ?? null,
        })),
        'privacy_prune',
      )

      return { deleted: deletedCount, anonymized: batch.length, done }
    },
  }
}
