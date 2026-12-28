import { toRouteErrorResponse } from '@open-mercato/shared/lib/crud/route-error-response'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { resolveExactDecimal } from '@open-mercato/shared/lib/decimal'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { isTransactionNotFound } from '../../lib/transaction-not-found'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { getStatusSchema } from '../../data/validators'
import type { PaymentGatewayService } from '../../lib/gateway-service'
import { paymentGatewaysTag } from '../openapi'
import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'

const gatewayTransactionResourceKind = 'payment_gateways.gateway_transaction'

export const metadata = {
  path: '/payment_gateways/status',
  GET: { requireAuth: true, requireFeatures: ['payment_gateways.view'] },
  POST: { requireAuth: true, requireFeatures: ['payment_gateways.manage'] },
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId || !auth.orgId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const url = new URL(req.url)
  const transactionId = url.searchParams.get('transactionId')
  if (!transactionId) {
    return NextResponse.json({ error: 'transactionId is required' }, { status: 400 })
  }
  const parsedTransactionId = getStatusSchema.safeParse({ transactionId })
  if (!parsedTransactionId.success) {
    return NextResponse.json({ error: 'Invalid transactionId', details: parsedTransactionId.error.flatten() }, { status: 400 })
  }

  const container = await createRequestContainer()
  const organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request: req })
  if (!organizationId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }
  const service = container.resolve('paymentGatewayService') as PaymentGatewayService

  try {
    const scope = { organizationId, tenantId: auth.tenantId }
    const transaction = await service.findTransaction(transactionId, scope)
    if (!transaction) {
      return NextResponse.json({ error: 'Transaction not found' }, { status: 404 })
    }

    return NextResponse.json({
      transactionId: transaction.id,
      paymentId: transaction.paymentId,
      providerKey: transaction.providerKey,
      sessionId: transaction.providerSessionId,
      status: transaction.unifiedStatus,
      gatewayStatus: transaction.gatewayStatus,
      amount: Number(transaction.amount),
      amountExact: resolveExactDecimal(transaction.amount, null),
      amountReceived: null,
      currencyCode: transaction.currencyCode,
      redirectUrl: transaction.redirectUrl,
      createdAt: transaction.createdAt.toISOString(),
      updatedAt: transaction.updatedAt.toISOString(),
    })
  } catch (err: unknown) {
    return toRouteErrorResponse(err, {
      request: req,
      module: 'payment_gateways',
      code: 'payment_gateways.status_get_failed',
    })
  }
}

export async function POST(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId || !auth.orgId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const payload = await readJsonSafe<unknown>(req)
  const parsed = getStatusSchema.safeParse(payload)
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid payload', details: parsed.error.flatten() }, { status: 422 })
  }

  const container = await createRequestContainer()
  const organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request: req })
  if (!organizationId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }
  const service = container.resolve('paymentGatewayService') as PaymentGatewayService
  const scope = { organizationId, tenantId: auth.tenantId }
  const actorUserId = auth.userId ?? auth.sub
  const { transactionId } = parsed.data

  try {
    const transaction = await service.findTransaction(transactionId, scope)
    if (!transaction) {
      return NextResponse.json({ error: 'Transaction not found' }, { status: 404 })
    }

    const guardResult = await runRouteMutationGuards({
      container,
      req,
      auth: {
        tenantId: auth.tenantId,
        organizationId: scope.organizationId,
        userId: actorUserId,
        featurePrincipalId: auth.sub,
      },
      input: {
        resourceKind: gatewayTransactionResourceKind,
        resourceId: transactionId,
        operation: 'custom',
        mutationPayload: parsed.data,
      },
      legacyOperation: 'custom',
    })
    if (!guardResult.ok) {
      return guardResult.response
    }

    const status = await service.getPaymentStatus(transactionId, scope)

    await guardResult.runAfterSuccess()

    return NextResponse.json({
      transactionId: transaction.id,
      paymentId: transaction.paymentId,
      providerKey: transaction.providerKey,
      sessionId: transaction.providerSessionId,
      status: status.status,
      gatewayStatus: transaction.gatewayStatus,
      amount: status.amount,
      amountExact: resolveExactDecimal(status.amountExact ?? transaction.amount, status.amount),
      amountReceived: status.amountReceived,
      amountReceivedExact: resolveExactDecimal(status.amountReceivedExact ?? transaction.capturedAmount, status.amountReceived),
      currencyCode: status.currencyCode,
      redirectUrl: transaction.redirectUrl,
      createdAt: transaction.createdAt.toISOString(),
      updatedAt: transaction.updatedAt.toISOString(),
    })
  } catch (err: unknown) {
    if (isTransactionNotFound(err)) {
      return NextResponse.json(err.body, { status: err.status })
    }
    if (isEncryptionUnavailableError(err)) return crudHttpErrorResponse(err)
    const authoredError = isCrudHttpError(err) && err.status >= 400 && err.status < 500
    return toRouteErrorResponse(err, {
      request: req,
      module: 'payment_gateways',
      code: 'payment_gateways.status_refresh_failed',
      status: 502,
      body: authoredError ? () => ({ error: err.message }) : undefined,
    })
  }
}

const transactionStatusResponseSchema = z.object({
  transactionId: z.string().uuid(),
  paymentId: z.string().uuid(),
  providerKey: z.string(),
  sessionId: z.string().nullable().optional(),
  status: z.string(),
  gatewayStatus: z.string().nullable().optional(),
  amount: z.number(),
  amountExact: z.string().nullable(),
  currencyCode: z.string(),
  redirectUrl: z.string().nullable().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})

export const openApi = {
  tags: [paymentGatewaysTag],
  summary: 'Payment transaction status',
  methods: {
    GET: {
      summary: 'Get stored transaction status',
      tags: [paymentGatewaysTag],
      responses: [
        { status: 200, description: 'Stored transaction status', schema: transactionStatusResponseSchema.extend({ amountReceived: z.null() }) },
        { status: 400, description: 'Missing or malformed transactionId' },
        { status: 404, description: 'Transaction not found' },
      ],
    },
    POST: {
      summary: 'Refresh transaction status from the provider',
      tags: [paymentGatewaysTag],
      responses: [
        { status: 200, description: 'Refreshed transaction status', schema: transactionStatusResponseSchema.extend({ amountReceived: z.number(), amountReceivedExact: z.string().nullable() }) },
        { status: 401, description: 'Unauthorized' },
        { status: 404, description: 'Transaction not found' },
        { status: 422, description: 'Missing or malformed payload' },
        { status: 502, description: 'Gateway provider error' },
      ],
    },
  },
}
