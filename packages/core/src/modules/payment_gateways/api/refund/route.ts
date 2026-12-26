import { toRouteErrorResponse } from '@open-mercato/shared/lib/crud/route-error-response'
import { NextResponse } from 'next/server'
import { resolveExactDecimal } from '@open-mercato/shared/lib/decimal'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { refundSchema } from '../../data/validators'
import type { PaymentGatewayService } from '../../lib/gateway-service'
import {
  buildInvalidPayloadBody,
  findAmountPrecisionError,
  resolveTransactionCurrencyCode,
} from '../../lib/amount-precision'
import { paymentGatewaysTag } from '../openapi'
import {
  resolveUserFeatures,
  runPaymentGatewayMutationGuardAfterSuccess,
  runPaymentGatewayMutationGuards,
} from '../guards'

const gatewayTransactionResourceKind = 'payment_gateways.gateway_transaction'

export const metadata = {
  path: '/payment_gateways/refund',
  POST: { requireAuth: true, requireFeatures: ['payment_gateways.refund'] },
}

export async function POST(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId || !auth.orgId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const payload = await readJsonSafe<unknown>(req)
  const parsed = refundSchema.safeParse(payload)
  if (!parsed.success) {
    return NextResponse.json(await buildInvalidPayloadBody(parsed.error), { status: 422 })
  }

  const container = await createRequestContainer()
  const organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request: req })
  if (!organizationId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }
  const scope = { organizationId, tenantId: auth.tenantId }
  const amount = parsed.data.amount === undefined
    ? undefined
    : (resolveExactDecimal((payload as Record<string, unknown> | null)?.amount, parsed.data.amount) ?? parsed.data.amount)
  if (amount !== undefined) {
    const precisionError = await findAmountPrecisionError(container, {
      amount,
      currencyCode: await resolveTransactionCurrencyCode(container, parsed.data.transactionId, scope),
      scope,
    })
    if (precisionError) {
      return NextResponse.json(precisionError, { status: 400 })
    }
  }
  const guardResult = await runPaymentGatewayMutationGuards(
    container,
    {
      tenantId: auth.tenantId,
      organizationId,
      userId: auth.sub ?? '',
      resourceKind: gatewayTransactionResourceKind,
      resourceId: parsed.data.transactionId,
      operation: 'update',
      requestMethod: req.method,
      requestHeaders: req.headers,
      mutationPayload: parsed.data as Record<string, unknown>,
    },
    resolveUserFeatures(auth),
  )
  if (!guardResult.ok) {
    return NextResponse.json(
      guardResult.errorBody ?? { error: 'Operation blocked by guard' },
      { status: guardResult.errorStatus ?? 422 },
    )
  }

  const service = container.resolve('paymentGatewayService') as PaymentGatewayService

  try {
    const transaction = await service.findTransaction(parsed.data.transactionId, scope)
    if (!transaction) {
      const { translate } = await resolveTranslations()
      return NextResponse.json(
        { error: translate('payment_gateways.errors.transactionNotFound', 'Transaction not found') },
        { status: 404 },
      )
    }

    const result = await service.refundPayment(
      parsed.data.transactionId,
      amount,
      parsed.data.reason,
      scope,
      parsed.data.operationId,
    )
    await runPaymentGatewayMutationGuardAfterSuccess(guardResult.afterSuccessCallbacks, {
      tenantId: auth.tenantId,
      organizationId,
      userId: auth.sub ?? '',
      resourceKind: gatewayTransactionResourceKind,
      resourceId: parsed.data.transactionId,
      operation: 'update',
      requestMethod: req.method,
      requestHeaders: req.headers,
    })
    return NextResponse.json(result)
  } catch (err: unknown) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, { status: err.status })
    }
    return toRouteErrorResponse(err, {
      request: req,
      module: 'payment_gateways',
      code: 'payment_gateways.refund_failed',
      status: 502,
    })
  }
}

export const openApi = {
  tags: [paymentGatewaysTag],
  summary: 'Refund a captured payment',
  methods: {
    POST: {
      summary: 'Refund payment',
      tags: [paymentGatewaysTag],
      responses: [
        { status: 200, description: 'Payment refunded' },
        { status: 404, description: 'Transaction not found in the current scope' },
        { status: 400, description: 'Amount has more decimal places than the transaction currency supports' },
        { status: 404, description: 'Transaction not found' },
        { status: 409, description: 'Invalid payment status transition, cumulative refund ceiling exceeded, or conflicting refund operation' },
        { status: 422, description: 'Invalid payload' },
        { status: 502, description: 'Gateway provider error' },
      ],
    },
  },
}
