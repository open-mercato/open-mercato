import type { EntityManager } from '@mikro-orm/postgresql'
import { reviveSnapshotDates } from '@open-mercato/shared/lib/commands/undo'
import { moneyFromColumns, moneyToColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import { decimalToString } from '@open-mercato/shared/lib/decimal'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { parseDecryptedFieldValue } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { restoreMoney, snapshotMoney, type MoneySnapshot } from '@open-mercato/shared/lib/money'
import { E } from '#generated/entities.ids.generated'
import { CustomerDealLineCreateReceipt, CustomerDealLineItem, type CustomerDeal } from '../data/entities'
import type { QueryIndexEventEntry } from './shared'

export type DealLineSnapshot = Omit<CustomerDealLineItem, 'unitPrice' | 'discountAmount' | 'lineTotal'> & {
  unitPrice: MoneySnapshot
  discountAmount: MoneySnapshot | null
  lineTotal: MoneySnapshot
}
export type DealLineValues = Pick<DealLineSnapshot,
  'name' | 'sku' | 'quantity' | 'unitPrice' | 'discountType' | 'discountPercent' | 'discountAmount' |
  'lineTotal' | 'position' | 'source' | 'productId' | 'variantId'>
export type DealLineReceiptSnapshot = Pick<CustomerDealLineCreateReceipt,
  'id' | 'tenantId' | 'organizationId' | 'dealId' | 'clientMutationId' | 'request' | 'response' | 'createdAt' | 'updatedAt'>
export type DealLineAggregate = { lines: DealLineSnapshot[]; lineReceipts: DealLineReceiptSnapshot[] }

type DealScope = Pick<CustomerDeal, 'id' | 'tenantId' | 'organizationId'>

const lineDates = ['createdAt', 'updatedAt', 'deletedAt'] as const
const receiptDates = ['createdAt', 'updatedAt'] as const

export function dealChildScope(deal: DealScope) {
  return { tenantId: deal.tenantId, organizationId: deal.organizationId, dealId: deal.id }
}

export function dealLineSnapshot(row: CustomerDealLineItem): DealLineSnapshot {
  return {
    id: row.id,
    tenantId: row.tenantId,
    organizationId: row.organizationId,
    dealId: row.dealId,
    source: row.source ?? null,
    productId: row.productId ?? null,
    variantId: row.variantId ?? null,
    name: row.name,
    sku: row.sku ?? null,
    quantity: decimalToString(row.quantity),
    unitPrice: snapshotMoney(moneyFromColumns(row.unitPrice)),
    discountType: row.discountType,
    discountPercent: row.discountPercent == null ? null : decimalToString(row.discountPercent),
    discountAmount: row.discountAmount ? snapshotMoney(moneyFromColumns(row.discountAmount)) : null,
    lineTotal: snapshotMoney(moneyFromColumns(row.lineTotal)),
    position: row.position,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt ?? null,
  }
}

export function dealLineColumns(values: DealLineValues) {
  return {
    name: values.name,
    sku: values.sku ?? null,
    quantity: values.quantity,
    unitPrice: moneyToColumns(restoreMoney(values.unitPrice)),
    discountType: values.discountType,
    discountPercent: values.discountPercent ?? null,
    discountAmount: values.discountAmount ? moneyToColumns(restoreMoney(values.discountAmount)) : null,
    lineTotal: moneyToColumns(restoreMoney(values.lineTotal)),
    position: values.position,
    source: values.source ?? null,
    productId: values.productId ?? null,
    variantId: values.variantId ?? null,
  }
}

function readJson(value: unknown): Record<string, unknown> {
  const parsed = typeof value === 'string' ? parseDecryptedFieldValue(value) : value
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('[internal] Deal line receipt is not readable')
  }
  return Object.fromEntries(Object.entries(parsed))
}

export function dealLineReceiptSnapshot(row: CustomerDealLineCreateReceipt): DealLineReceiptSnapshot {
  return {
    id: row.id,
    tenantId: row.tenantId,
    organizationId: row.organizationId,
    dealId: row.dealId,
    clientMutationId: row.clientMutationId,
    request: readJson(row.request),
    response: readJson(row.response),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

export async function loadDealLineAggregate(em: EntityManager, deal: DealScope): Promise<DealLineAggregate> {
  const scope = dealChildScope(deal)
  const options = { orderBy: { id: 'asc' }, refresh: true } as const
  const lines = await findWithDecryption(em, CustomerDealLineItem, scope, options, scope)
  const receipts = await findWithDecryption(em, CustomerDealLineCreateReceipt, scope, options, scope)
  return { lines: lines.map(dealLineSnapshot), lineReceipts: receipts.map(dealLineReceiptSnapshot) }
}

export async function loadDealLineIndexEntries(em: EntityManager, deal: DealScope): Promise<QueryIndexEventEntry[]> {
  const scope = dealChildScope(deal)
  const rows = await findWithDecryption(em, CustomerDealLineItem, { ...scope, deletedAt: null }, { fields: ['id'] }, scope)
  return rows.map(({ id }) => ({
    entityType: E.customers.customer_deal_line_item, recordId: id,
    tenantId: deal.tenantId, organizationId: deal.organizationId,
  }))
}

export async function hasDealLineRecords(em: EntityManager, deal: DealScope): Promise<boolean> {
  const scope = dealChildScope(deal)
  return await em.count(CustomerDealLineItem, scope) > 0 || await em.count(CustomerDealLineCreateReceipt, scope) > 0
}

export async function removeDealLineRecords(em: EntityManager, deal: DealScope): Promise<void> {
  const scope = dealChildScope(deal)
  await em.nativeDelete(CustomerDealLineCreateReceipt, scope)
  await em.nativeDelete(CustomerDealLineItem, scope)
}

export function restoreDealLineRecords(em: EntityManager, deal: DealScope, aggregate: Partial<DealLineAggregate>): void {
  const scope = dealChildScope(deal)
  for (const snapshot of aggregate.lines ?? []) {
    const { id, createdAt, updatedAt, deletedAt } = reviveSnapshotDates(snapshot, lineDates)
    em.persist(em.create(CustomerDealLineItem, {
      ...scope, ...dealLineColumns(snapshot), id, createdAt, updatedAt, deletedAt,
    }))
  }
  for (const snapshot of aggregate.lineReceipts ?? []) {
    const { id, clientMutationId, request, response, createdAt, updatedAt } = reviveSnapshotDates(snapshot, receiptDates)
    em.persist(em.create(CustomerDealLineCreateReceipt, {
      ...scope, id, clientMutationId, request, response, createdAt, updatedAt,
    }))
  }
}
