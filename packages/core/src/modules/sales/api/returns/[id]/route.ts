import { z } from 'zod'
import { decimalToNumber, decimalToString, parseDecimal, toDecimal } from '@open-mercato/shared/lib/decimal'
import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/shared/lib/scope/cookies'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CrudHttpError, forbidden, isCrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { SalesReturn, SalesReturnLine } from '../../../data/entities'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { E } from '#generated/entities.ids.generated'

const logger = createLogger('sales')
const CLEAR_SELECTED_ORG_COOKIE = `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`

type AuthorizedReturnDetailScopeResult =
  | { kind: 'allow'; organizationIds: string[] | null; decryptOrganizationId: string | null }
  | { kind: 'empty' }
  | { kind: 'forbidden' }
  | { kind: 'selection_rejected' }

function normalizeOrganizationId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function normalizeOrganizationIds(values: readonly string[] | null | undefined): string[] | null {
  if (!Array.isArray(values)) return null
  return Array.from(
    new Set(
      values
        .map((value) => normalizeOrganizationId(value))
        .filter((value): value is string => value !== null),
    ),
  )
}

function resolveAuthorizedReturnDetailScope(
  scope: OrganizationScope | null | undefined,
  auth: AuthContext | null | undefined,
): AuthorizedReturnDetailScopeResult {
  if (!scope) {
    return { kind: 'empty' }
  }

  if (scope.selectionRejected === true) {
    if (
      (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 0)
      || (typeof isSelectionRejectedByFeatureScope === 'function' && isSelectionRejectedByFeatureScope(scope))
    ) {
      return { kind: 'forbidden' }
    }
    return { kind: 'selection_rejected' }
  }

  if (isExplicitlyEmptyOrganizationScope(scope)) {
    return { kind: 'empty' }
  }

  const selectedId = normalizeOrganizationId(scope.selectedId)
  const filterIds = normalizeOrganizationIds(scope.filterIds)
  const allowedIds = normalizeOrganizationIds(scope.allowedIds)

  if (
    selectedId
    && (
      (allowedIds !== null && !allowedIds.includes(selectedId))
      || (filterIds !== null && !filterIds.includes(selectedId))
    )
  ) {
    return { kind: 'forbidden' }
  }

  if (
    selectedId === null
    && scope.selectedId === null
    && scope.filterIds === null
    && scope.allowedIds === null
    && (normalizeOrganizationId(scope.tenantId) !== null || auth?.isSuperAdmin === true)
  ) {
    return { kind: 'allow', organizationIds: null, decryptOrganizationId: null }
  }

  const allowedSet = allowedIds !== null ? new Set(allowedIds) : null
  let organizationIds: string[] | null = null

  if (filterIds !== null) {
    organizationIds = allowedSet ? filterIds.filter((id) => allowedSet.has(id)) : filterIds
  } else if (selectedId) {
    organizationIds = [selectedId]
  } else if (allowedIds !== null) {
    organizationIds = allowedIds
  }

  if (!organizationIds || organizationIds.length === 0) {
    return { kind: 'empty' }
  }

  const decryptOrganizationId = selectedId ?? (organizationIds.length === 1 ? organizationIds[0] : null)
  return { kind: 'allow', organizationIds, decryptOrganizationId }
}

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
    const scopeTenantId = normalizeOrganizationId(scope?.tenantId)
    const effectiveTenantId = auth.isSuperAdmin
      ? (scopeTenantId ?? normalizeOrganizationId(auth.tenantId))
      : normalizeOrganizationId(auth.tenantId)
    if (!effectiveTenantId || (!auth.isSuperAdmin && scopeTenantId && scopeTenantId !== effectiveTenantId)) {
      throw notFound(translate('sales.returns.notFound', 'Return not found.'))
    }
    const authorizedScope = resolveAuthorizedReturnDetailScope(scope, auth)

    if (authorizedScope.kind === 'selection_rejected') {
      return NextResponse.json(
        {
          error: translate(
            'directory.errors.organizationSelectionInvalid',
            'Your selected organization is no longer available. Please re-select an organization and try again.',
          ),
          code: 'organization_selection_invalid',
        },
        {
          status: 422,
          headers: { 'set-cookie': CLEAR_SELECTED_ORG_COOKIE },
        },
      )
    }

    if (authorizedScope.kind === 'forbidden') {
      throw forbidden(translate('api.errors.forbidden', 'Forbidden'))
    }

    if (authorizedScope.kind === 'empty') {
      throw notFound(translate('sales.returns.notFound', 'Return not found.'))
    }

    const orgWhere = authorizedScope.organizationIds
      ? { organizationId: { $in: authorizedScope.organizationIds } }
      : {}

    const em = (container.resolve('em') as EntityManager).fork()
    const header = await findOneWithDecryption(
      em,
      SalesReturn,
      { id, deletedAt: null, tenantId: effectiveTenantId, ...orgWhere },
      { populate: ['order'] },
      { tenantId: effectiveTenantId, organizationId: authorizedScope.decryptOrganizationId },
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

    const headerOrganizationId = normalizeOrganizationId(header.organizationId)
    const lineOrgWhere = headerOrganizationId ? { organizationId: headerOrganizationId } : orgWhere
    const lineDecryptOrganizationId = headerOrganizationId ?? authorizedScope.decryptOrganizationId

    const lines = await findWithDecryption(
      em,
      SalesReturnLine,
      { salesReturn: header.id, tenantId: effectiveTenantId, ...lineOrgWhere, deletedAt: null },
      { populate: ['orderLine'] },
      { tenantId: effectiveTenantId, organizationId: lineDecryptOrganizationId },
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
        { status: 403, description: 'Forbidden', schema: z.object({ error: z.string() }) },
        { status: 404, description: 'Not found', schema: z.object({ error: z.string() }) },
        { status: 422, description: 'Selected organization unavailable', schema: z.object({ error: z.string(), code: z.string() }) },
      ],
    },
  },
}

