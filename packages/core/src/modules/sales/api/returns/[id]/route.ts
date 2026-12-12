import { z } from 'zod'
import { decimalToNumber, decimalToString, parseDecimal, toDecimal } from '@open-mercato/shared/lib/decimal'
import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveOrganizationScopeFilter } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CrudHttpError, isCrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { SalesReturn, SalesReturnLine } from '../../../data/entities'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { E } from '#generated/entities.ids.generated'

const logger = createLogger('sales')

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['sales.returns.view'] },
}

const paramsSchema = z.object({ id: z.string().uuid() })

export async function GET(req: Request, ctx: { params: { id: string } }) {
  try {
    const { id } = paramsSchema.parse(ctx.params ?? {})
    const container = await createRequestContainer()
    const auth = await getAuthFromRequest(req)
    const { translate } = await resolveTranslations()

    if (!auth || !auth.tenantId) {
      throw new CrudHttpError(401, { error: translate('sales.documents.errors.unauthorized', 'Unauthorized') })
    }

    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    // Scope by the caller's visible organizations. Under "All organizations"
    // (super-admin) `where` is empty and `rbacOrganizationId` is null, so the
    // return is fetched by its tenant-unique id instead of 400-ing; restricted
    // callers keep their `filterIds` `$in` guard.
    const orgFilter = resolveOrganizationScopeFilter(scope, auth)
    const decryptionOrganizationId = orgFilter.rbacOrganizationId ?? undefined

    const em = (container.resolve('em') as EntityManager).fork()
    const header = await findOneWithDecryption(
      em,
      SalesReturn,
      { id, deletedAt: null, tenantId: auth.tenantId, ...orgFilter.where },
      { populate: ['order'] },
      { tenantId: auth.tenantId, organizationId: decryptionOrganizationId },
    )
    if (!header || !header.order) {
      throw notFound(translate('sales.returns.notFound', 'Return not found.'))
    }
    const recordAccess = resolveRouteRecordReadGuard(container, { request: req, auth })
    const headerOrderId = typeof header.order === 'string' ? header.order : header.order.id
    if (
      !(await recordAccess.canRead(E.sales.sales_return, header.id))
      || !(await recordAccess.canRead(E.sales.sales_order, headerOrderId))
    ) {
      throw notFound(translate('sales.returns.notFound', 'Return not found.'))
    }

    const lines = await findWithDecryption(
      em,
      SalesReturnLine,
      { salesReturn: header.id, deletedAt: null },
      { populate: ['orderLine'] },
      { tenantId: auth.tenantId, organizationId: decryptionOrganizationId },
    )

    const totals = lines.reduce(
      (acc, line) => ({
        net: acc.net.plus(parseDecimal(line.totalNetAmount) ?? 0),
        gross: acc.gross.plus(parseDecimal(line.totalGrossAmount) ?? 0),
      }),
      { net: toDecimal(0), gross: toDecimal(0) },
    )

    const returnRecord = await recordAccess.projectRecord(E.sales.sales_return, {
      id: header.id,
      orderId: headerOrderId,
      returnNumber: header.returnNumber,
      statusEntryId: header.statusEntryId ?? null,
      status: header.status ?? null,
      reason: header.reason ?? null,
      notes: header.notes ?? null,
      returnedAt: header.returnedAt ? header.returnedAt.toISOString() : null,
      createdAt: header.createdAt ? header.createdAt.toISOString() : null,
      updatedAt: header.updatedAt ? header.updatedAt.toISOString() : null,
      totalNetAmount: decimalToNumber(totals.net),
      totalNetAmountExact: decimalToString(totals.net),
      totalGrossAmount: decimalToNumber(totals.gross),
      totalGrossAmountExact: decimalToString(totals.gross),
    })

    return NextResponse.json({
      return: returnRecord,
      lines: lines.map((line) => ({
        id: line.id,
        orderLineId: typeof line.orderLine === 'string' ? line.orderLine : line.orderLine?.id ?? null,
        quantityReturned: line.quantityReturned,
        unitPriceNet: line.unitPriceNet,
        unitPriceGross: line.unitPriceGross,
        totalNetAmount: line.totalNetAmount,
        totalGrossAmount: line.totalGrossAmount,
      })),
    })
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, { status: err.status })
    }
    logger.error('sales.returns.get failed', { err })
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('sales.returns.error', 'Failed to load return.') }, { status: 400 })
  }
}

const returnLineSchema = z.object({
  id: z.string().uuid(),
  orderLineId: z.string().uuid().nullable(),
  quantityReturned: z.string(),
  unitPriceNet: z.string(),
  unitPriceGross: z.string(),
  totalNetAmount: z.string(),
  totalGrossAmount: z.string(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Sales',
  summary: 'Get a return',
  pathParams: paramsSchema,
  methods: {
    GET: {
      summary: 'Get return details',
      responses: [
        {
          status: 200,
          description: 'Return details',
          schema: z.object({
            return: z.object({
              id: z.string().uuid(),
              orderId: z.string().uuid(),
              returnNumber: z.string(),
              statusEntryId: z.string().uuid().nullable(),
              status: z.string().nullable(),
              reason: z.string().nullable(),
              notes: z.string().nullable(),
              returnedAt: z.string().nullable(),
              createdAt: z.string().nullable(),
              updatedAt: z.string().nullable(),
              totalNetAmount: z.number(),
              totalNetAmountExact: z.string(),
              totalGrossAmount: z.number(),
              totalGrossAmountExact: z.string(),
            }),
            lines: z.array(returnLineSchema),
          }),
        },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 404, description: 'Not found', schema: z.object({ error: z.string() }) },
      ],
    },
  },
}

