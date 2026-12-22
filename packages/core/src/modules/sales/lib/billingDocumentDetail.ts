import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { CrudHttpError, isCrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { addDecimals, decimalToString } from '@open-mercato/shared/lib/decimal'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { MoneyInput } from '@open-mercato/shared/lib/money'
import { checkFeatureSetsWithLegacy } from '@open-mercato/shared/security/featurePolicy'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveOrganizationScopeFilter } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { E } from '#generated/entities.ids.generated'
import {
  SalesCreditMemo,
  SalesCreditMemoLine,
  SalesInvoice,
  SalesInvoiceLine,
  SalesRecurringPeriod,
} from '../data/entities'
import { loadOrderSummaries, type OrderSummary } from './billingDocuments'

const logger = createLogger('sales').child({ component: 'billing-document-detail' })

const paramsSchema = z.object({ id: z.string().uuid() })

export type BillingDocumentKind = 'invoice' | 'credit_memo'

export type BillingRouteHandlerContext = {
  params?: Promise<{ id?: string }> | { id?: string }
  auth?: AuthContext | null
}

type Scope = { tenantId: string; organizationId: string }

const READ_FEATURES: Record<BillingDocumentKind, { view: string; manage: string }> = {
  invoice: { view: 'sales.invoices.view', manage: 'sales.invoices.manage' },
  credit_memo: { view: 'sales.credit_memos.view', manage: 'sales.credit_memos.manage' },
}

export const billingDetailMetadata = (kind: BillingDocumentKind) => ({
  GET: {
    requireAuth: true,
    requireFeatures: [READ_FEATURES[kind].view],
    legacyRequireFeatures: [[READ_FEATURES[kind].manage]],
  },
})

type BillingLine = SalesInvoiceLine | SalesCreditMemoLine

function money(amount: string | null | undefined, currencyCode: string): MoneyInput {
  return { amount: decimalToString(amount ?? '0'), currencyCode }
}

function isoDate(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null
}

function serializeLine(line: BillingLine) {
  return {
    id: line.id,
    lineNumber: line.lineNumber,
    kind: line.kind,
    name: line.name ?? null,
    sku: line.sku ?? null,
    description: line.description ?? null,
    quantity: line.quantity,
    quantityUnit: line.quantityUnit ?? null,
    taxRate: line.taxRate,
    unitPriceNet: money(line.unitPriceNet, line.currencyCode),
    unitPriceGross: money(line.unitPriceGross, line.currencyCode),
    taxAmount: money(line.taxAmount, line.currencyCode),
    totalNet: money(line.totalNetAmount, line.currencyCode),
    totalGross: money(line.totalGrossAmount, line.currencyCode),
  }
}

function serializeOrder(orderId: string | null, summaries: Map<string, OrderSummary>) {
  if (!orderId) return null
  const summary = summaries.get(orderId)
  if (!summary) return null
  return { id: orderId, orderNumber: summary.orderNumber, customerName: summary.customerName }
}

function serializePeriod(period: SalesRecurringPeriod | null) {
  if (!period) return null
  return { periodIndex: period.periodIndex, periodStart: period.periodStart, periodEnd: period.periodEnd }
}

function refId(value: { id: string } | string | null | undefined): string | null {
  if (!value) return null
  return typeof value === 'string' ? value : value.id
}

type ResolvedRoute = {
  em: EntityManager
  scope: Scope
  canManage: boolean
}

export function canReadBillingDocuments(
  kind: BillingDocumentKind,
  checkAll: (features: string[]) => boolean | Promise<boolean>,
): Promise<boolean> {
  const features = READ_FEATURES[kind]
  return checkFeatureSetsWithLegacy([features.view], [[features.manage]], checkAll)
}

async function resolveBillingDocumentRoute<T extends SalesInvoice | SalesCreditMemo>(
  req: Request,
  handlerContext: BillingRouteHandlerContext,
  kind: BillingDocumentKind,
  entity: new () => T,
): Promise<ResolvedRoute & { document: T }> {
  const { translate } = await resolveTranslations()
  const { id } = paramsSchema.parse((await handlerContext.params) ?? {})
  const auth = handlerContext.auth ?? (await getAuthFromRequest(req))
  if (!auth?.tenantId || !auth.sub) {
    throw new CrudHttpError(401, { error: translate('sales.documents.errors.unauthorized', 'Unauthorized') })
  }
  const container = await createRequestContainer()
  const organizationScope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const orgFilter = resolveOrganizationScopeFilter(organizationScope, auth)
  const em = (container.resolve('em') as EntityManager).fork()
  const document = await findOneWithDecryption(
    em,
    entity,
    { id, tenantId: auth.tenantId, deletedAt: null, ...orgFilter.where } as never,
    {},
    { tenantId: auth.tenantId, organizationId: orgFilter.rbacOrganizationId ?? undefined },
  )
  const missing = () => notFound(translate('sales.billing.errors.notFound', 'Document not found.'))
  if (!document) throw missing()
  const entityId = kind === 'invoice' ? E.sales.sales_invoice : E.sales.sales_credit_memo
  const recordAccess = resolveRouteRecordReadGuard(container, { request: req, auth })
  if (!(await recordAccess.canRead(entityId, document.id))) throw missing()
  const scope = { tenantId: document.tenantId, organizationId: document.organizationId }
  const rbac = container.resolve('rbacService') as RbacService
  const userId = auth.sub
  const check = (required: string[]) => rbac.userHasAllFeatures(userId, required, scope)
  const [canRead, canManage] = await Promise.all([
    canReadBillingDocuments(kind, check),
    check([READ_FEATURES[kind].manage]),
  ])
  if (!canRead) throw missing()
  return { em, scope, canManage, document }
}

export async function loadInvoiceDetail(req: Request, handlerContext: BillingRouteHandlerContext) {
  const { em, scope, canManage, document: invoice } = await resolveBillingDocumentRoute(req, handlerContext, 'invoice', SalesInvoice)
  const orderId = refId(invoice.order)
  const [lines, creditMemos, period, orders] = await Promise.all([
    findWithDecryption(em, SalesInvoiceLine, { invoice: invoice.id, ...scope }, { orderBy: { lineNumber: 'asc' } }, scope),
    findWithDecryption(
      em,
      SalesCreditMemo,
      { invoice: invoice.id, deletedAt: null, ...scope },
      { fields: ['id', 'creditMemoNumber', 'issueDate', 'status', 'grandTotalGrossAmount', 'currencyCode'], orderBy: { createdAt: 'asc' } },
      scope,
    ),
    findOneWithDecryption(em, SalesRecurringPeriod, { invoice: invoice.id, ...scope }, {}, scope),
    loadOrderSummaries(em, orderId ? [orderId] : [], scope, scope),
  ])
  const currency = invoice.currencyCode
  const credited = creditMemos.reduce((sum, memo) => decimalToString(addDecimals(sum, memo.grandTotalGrossAmount ?? '0')), '0')
  return {
    invoice: {
      id: invoice.id,
      invoiceNumber: invoice.invoiceNumber,
      status: invoice.status ?? null,
      statusEntryId: invoice.statusEntryId ?? null,
      issueDate: isoDate(invoice.issueDate),
      dueDate: isoDate(invoice.dueDate),
      currencyCode: currency,
      organizationId: invoice.organizationId,
      tenantId: invoice.tenantId,
      createdAt: isoDate(invoice.createdAt),
      updatedAt: isoDate(invoice.updatedAt),
    },
    lines: lines.map(serializeLine),
    creditMemos: creditMemos.map((memo) => ({
      id: memo.id,
      creditMemoNumber: memo.creditMemoNumber,
      issueDate: isoDate(memo.issueDate),
      status: memo.status ?? null,
      total: money(memo.grandTotalGrossAmount, memo.currencyCode),
    })),
    order: serializeOrder(orderId, orders),
    totals: {
      subtotalNet: money(invoice.subtotalNetAmount, currency),
      discount: money(invoice.discountTotalAmount, currency),
      tax: money(invoice.taxTotalAmount, currency),
      grandTotalNet: money(invoice.grandTotalNetAmount, currency),
      grandTotalGross: money(invoice.grandTotalGrossAmount, currency),
      credited: money(credited, currency),
      paid: money(invoice.paidTotalAmount, currency),
      outstanding: money(invoice.outstandingAmount, currency),
    },
    recurringPeriod: serializePeriod(period),
    protected: period !== null,
    canManage,
    updatedAt: isoDate(invoice.updatedAt),
  }
}

export async function loadCreditMemoDetail(req: Request, handlerContext: BillingRouteHandlerContext) {
  const { em, scope, canManage, document: creditMemo } = await resolveBillingDocumentRoute(req, handlerContext, 'credit_memo', SalesCreditMemo)
  const orderId = refId(creditMemo.order)
  const invoiceId = refId(creditMemo.invoice)
  const [lines, invoice, period, orders] = await Promise.all([
    findWithDecryption(em, SalesCreditMemoLine, { creditMemo: creditMemo.id, ...scope }, { orderBy: { lineNumber: 'asc' } }, scope),
    invoiceId
      ? findOneWithDecryption(em, SalesInvoice, { id: invoiceId, deletedAt: null, ...scope }, { fields: ['id', 'invoiceNumber'] }, scope)
      : Promise.resolve(null),
    findOneWithDecryption(em, SalesRecurringPeriod, { creditMemo: creditMemo.id, ...scope }, {}, scope),
    loadOrderSummaries(em, orderId ? [orderId] : [], scope, scope),
  ])
  const currency = creditMemo.currencyCode
  return {
    creditMemo: {
      id: creditMemo.id,
      creditMemoNumber: creditMemo.creditMemoNumber,
      status: creditMemo.status ?? null,
      statusEntryId: creditMemo.statusEntryId ?? null,
      reason: creditMemo.reason ?? null,
      issueDate: isoDate(creditMemo.issueDate),
      currencyCode: currency,
      organizationId: creditMemo.organizationId,
      tenantId: creditMemo.tenantId,
      createdAt: isoDate(creditMemo.createdAt),
      updatedAt: isoDate(creditMemo.updatedAt),
    },
    lines: lines.map(serializeLine),
    invoice: invoice ? { id: invoice.id, invoiceNumber: invoice.invoiceNumber } : null,
    order: serializeOrder(orderId, orders),
    totals: {
      subtotalNet: money(creditMemo.subtotalNetAmount, currency),
      tax: money(creditMemo.taxTotalAmount, currency),
      grandTotalNet: money(creditMemo.grandTotalNetAmount, currency),
      grandTotalGross: money(creditMemo.grandTotalGrossAmount, currency),
    },
    recurringPeriod: serializePeriod(period),
    protected: period !== null,
    canManage,
    updatedAt: isoDate(creditMemo.updatedAt),
  }
}

export async function billingRouteError(error: unknown, code: string): Promise<Response> {
  if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
  const { translate } = await resolveTranslations()
  if (error instanceof z.ZodError) {
    return NextResponse.json({ error: translate('sales.billing.errors.notFound', 'Document not found.') }, { status: 404 })
  }
  logger.error('Billing document route failed', { code, err: error })
  reportTelemetryError(error, { module: 'sales', code })
  return NextResponse.json({ error: translate('sales.billing.errors.unexpected', 'Something went wrong. Try again.') }, { status: 500 })
}
