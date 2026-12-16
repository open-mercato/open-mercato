import { IsolationLevel } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { ActionLog } from '@open-mercato/core/modules/audit_logs/data/entities'
import type { ActionLogService } from '@open-mercato/core/modules/audit_logs/services/actionLogService'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveOrganizationScopeFilter } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CurrencyNotResolvedError, resolveMoney } from '@open-mercato/shared/lib/money'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { E } from '#generated/entities.ids.generated'
import { SalesOrder, SalesOrderLine } from '../../data/entities'
import {
  billingComparisonLineLimit,
  billingComparisonQuote,
  billingComparisonSource,
  billingDifferenceSchema,
  compareBillingTerms,
  signedBillingTermsSchema,
} from '../../lib/billingComparison'
import { findOrderRecurrence, snapshotOrderRecurrence } from '../../lib/recurrenceStore'

const features = ['sales.orders.view', 'sales.quotes.view']
const accessMetadata = { requireAuth: true, requireFeatures: features }
export const metadata = { GET: accessMetadata, POST: accessMetadata }

const querySchema = z.object({ orderId: z.string().uuid() })
const bodySchema = querySchema.extend({ signed: signedBillingTermsSchema })
const unavailableSchema = z.object({ status: z.enum(['quote_unavailable', 'terms_unavailable']) })
const lineReferenceSchema = z.object({ lineNumber: z.number().int(), name: z.string().nullable() })
const previewSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ready'), quote: z.array(lineReferenceSchema), billing: z.array(lineReferenceSchema) }),
  unavailableSchema,
])
const responseSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('compared'), differences: z.array(billingDifferenceSchema) }),
  unavailableSchema,
])

export type BillingComparisonResponse = z.infer<typeof responseSchema>

export type BillingComparisonPreview = z.infer<typeof previewSchema>

function reply(body: BillingComparisonResponse | BillingComparisonPreview) {
  return NextResponse.json(body, { headers: { 'Cache-Control': 'no-store' } })
}

function error(code: string, status: number) {
  return NextResponse.json({ code }, { status, headers: { 'Cache-Control': 'no-store' } })
}

async function loadSources(req: Request, orderId: string) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) return error('unauthorized', 401)
  const { tenantId } = auth

  const container = await createRequestContainer()
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const orgFilter = resolveOrganizationScopeFilter(scope, auth)
  const organizationIds = orgFilter.organizationIds
  const em = container.resolve<EntityManager>('em').fork()
  return em.transactional(async (em) => {
    const order = await findOneWithDecryption(em, SalesOrder, {
      id: orderId,
      tenantId,
      ...(organizationIds ? { organizationId: { $in: organizationIds } } : {}),
      deletedAt: null,
    }, { fields: ['id', 'tenantId', 'organizationId', 'currencyCode', 'discountTotalAmount'] }, {
      tenantId,
      organizationId: orgFilter.rbacOrganizationId ?? undefined,
    })
    if (!order) return error('not_found', 404)

    const documentScope = { tenantId, organizationId: order.organizationId }
    const rbac = container.resolve<RbacService>('rbacService')
    if (!(await rbac.userHasAllFeatures(auth.sub, features, documentScope))) return error('forbidden', 403)

    const access = resolveRouteRecordReadGuard(container, {
      request: req, auth, requiredFeatures: features, effectiveOrganizationId: order.organizationId,
    }, { organizationScope: { allowedOrganizationIds: organizationIds ?? null } })
    if (!(await access.canRead(E.sales.sales_order, order.id, documentScope))) return error('not_found', 404)

    const conversion = await em.findOne(ActionLog, {
      ...documentScope,
      resourceKind: 'sales.order',
      resourceId: order.id,
      commandId: 'sales.quotes.convert_to_order',
      executionState: 'done',
      deletedAt: null,
    }, { fields: ['id'], orderBy: { createdAt: 'desc', id: 'desc' } })
    if (!conversion) return reply({ status: 'quote_unavailable' })

    const history = await container.resolve<ActionLogService>('actionLogService').findResourceHistoryById({
      tenantId: documentScope.tenantId,
      organization: { mode: 'exact', organizationId: documentScope.organizationId },
      resourceKind: 'sales.order',
      resourceId: order.id,
    }, conversion.id)
    const quoteSnapshot = billingComparisonQuote.safeParse(history?.snapshotBefore)
    if (!quoteSnapshot.success) return reply({ status: 'quote_unavailable' })
    const { quote, lines: quoteLines, recurrence: quoteRecurrence } = quoteSnapshot.data
    if (quote.tenantId !== documentScope.tenantId || quote.organizationId !== documentScope.organizationId
      || !(await access.canRead(E.sales.sales_quote, quote.id, documentScope))) {
      return reply({ status: 'quote_unavailable' })
    }

    const [orderLines, orderRecurrence] = await Promise.all([
      findWithDecryption(em, SalesOrderLine, { order: order.id, ...documentScope, deletedAt: null }, {
        fields: ['id', 'lineNumber', 'name', 'quantity', 'quantityUnit', 'currencyCode', 'unitPriceNet', 'discountAmount'],
        orderBy: { lineNumber: 'asc', id: 'asc' },
        limit: billingComparisonLineLimit + 1,
      }, documentScope),
      findOrderRecurrence(em, order),
    ])
    if (orderLines.length > billingComparisonLineLimit) return reply({ status: 'terms_unavailable' })

    const [quoteHeader, orderHeader, readableQuoteLines, readableOrderLines] = await Promise.all([
      access.projectRecord(E.sales.sales_quote, { currencyCode: quote.currencyCode, discountTotalAmount: quote.discountTotalAmount }),
      access.projectRecord(E.sales.sales_order, { currencyCode: order.currencyCode, discountTotalAmount: order.discountTotalAmount }),
      access.readRows(E.sales.sales_quote_line, quoteLines, (line) => line.id, () => quote.organizationId),
      access.readRows(E.sales.sales_order_line, orderLines.map((line) => ({
        id: line.id,
        lineNumber: line.lineNumber,
        name: line.name ?? null,
        quantity: line.quantity,
        quantityUnit: line.quantityUnit ?? null,
        currencyCode: line.currencyCode,
        unitPriceNet: line.unitPriceNet,
        discountAmount: line.discountAmount,
      })), (line) => line.id, () => order.organizationId),
    ])
    if (readableQuoteLines.length !== quoteLines.length || readableOrderLines.length !== orderLines.length) {
      return reply({ status: 'terms_unavailable' })
    }

    const original = billingComparisonSource.safeParse({
      ...quoteHeader,
      lines: readableQuoteLines,
      recurrence: quoteRecurrence,
    })
    const billing = billingComparisonSource.safeParse({
      ...orderHeader,
      lines: readableOrderLines,
      recurrence: orderRecurrence ? snapshotOrderRecurrence(orderRecurrence) : null,
      cancelEffectiveOn: orderRecurrence?.cancelEffectiveOn ?? null,
    })
    const cancellationUnavailable = (orderRecurrence?.status === 'cancelling' || orderRecurrence?.status === 'cancelled')
      && !orderRecurrence.cancelEffectiveOn
    if (cancellationUnavailable || !original.success || !billing.success || [original.data, billing.data].some(({ lines }) =>
      new Set(lines.map((line) => line.lineNumber)).size !== lines.length)) {
      return reply({ status: 'terms_unavailable' })
    }

    return { original: original.data, billing: billing.data, documentScope, container }
  }, { isolationLevel: IsolationLevel.REPEATABLE_READ, readOnly: true })
}

export async function GET(req: Request) {
  const query = querySchema.safeParse(Object.fromEntries(new URL(req.url).searchParams))
  if (!query.success) return error('invalid_order', 400)
  const sources = await loadSources(req, query.data.orderId)
  if (sources instanceof Response) return sources

  const reference = ({ lineNumber, name }: z.infer<typeof lineReferenceSchema>) => ({ lineNumber, name })
  return reply({ status: 'ready', quote: sources.original.lines.map(reference), billing: sources.billing.lines.map(reference) })
}

export async function POST(req: Request) {
  const body = bodySchema.safeParse(await req.json().catch(() => null))
  if (!body.success) return error('invalid_signed_terms', 400)
  const sources = await loadSources(req, body.data.orderId)
  if (sources instanceof Response) return sources
  const { original, billing, documentScope, container } = sources
  const { signed } = body.data
  const codes = new Set([
    signed.currencyCode,
    original.currencyCode,
    billing.currencyCode,
    ...signed.lines.map((line) => line.unitPrice.currencyCode),
    ...original.lines.map((line) => line.currencyCode),
    ...billing.lines.map((line) => line.currencyCode),
  ])
  try {
    const currencies = new Map(await Promise.all(Array.from(codes, async (currencyCode) => {
      const { currency } = await resolveMoney(container, documentScope, { amount: '0', currencyCode })
      return [currencyCode, currency] as const
    })))
    return reply({ status: 'compared', differences: compareBillingTerms(original, signed, billing, currencies) })
  } catch (err) {
    if (err instanceof CurrencyNotResolvedError) return error('currency_unavailable', 422)
    throw err
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Sales',
  summary: 'Compare quote, signed terms, and order billing basis',
  methods: {
    GET: {
      summary: 'List quote and order line references for signed-term entry',
      query: querySchema,
      responses: [
        { status: 200, description: 'Line references or unavailable source', schema: previewSchema },
        { status: 400, description: 'Invalid order ID', schema: z.object({ code: z.string() }) },
        { status: 401, description: 'Unauthorized', schema: z.object({ code: z.string() }) },
        { status: 403, description: 'Forbidden', schema: z.object({ code: z.string() }) },
        { status: 404, description: 'Order not found', schema: z.object({ code: z.string() }) },
      ],
    },
    POST: {
      summary: 'Compare billing terms without saving the signed terms',
      requestBody: { schema: bodySchema },
      responses: [
        { status: 200, description: 'Differences or unavailable source', schema: responseSchema },
        ...[
          [400, 'Invalid signed terms'], [401, 'Unauthorized'], [403, 'Forbidden'],
          [404, 'Order not found'], [422, 'Currency unavailable'],
        ].map(([status, description]) => ({
          status: Number(status), description: String(description), schema: z.object({ code: z.string() }),
        })),
      ],
    },
  },
}
