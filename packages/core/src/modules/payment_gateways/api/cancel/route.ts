import { toRouteErrorResponse } from '@open-mercato/shared/lib/crud/route-error-response'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { NextResponse } from 'next/server'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { cancelSchema } from '../../data/validators'
import type { PaymentGatewayService } from '../../lib/gateway-service'
import { paymentGatewaysTag } from '../openapi'
import {
  resolveUserFeatures,
  runPaymentGatewayMutationGuardAfterSuccess,
  runPaymentGatewayMutationGuards,
} from '../guards'

const gatewayTransactionResourceKind = 'payment_gateways.gateway_transaction'

export const metadata = {
  path: '/payment_gateways/cancel',
  POST: { requireAuth: true, requireFeatures: ['payment_gateways.manage'] },
}

export async function POST(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId || !auth.orgId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const payload = await readJsonSafe<unknown>(req)
  const parsed = cancelSchema.safeParse(payload)
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid payload', details: parsed.error.flatten() }, { status: 422 })
  }

  const container = await createRequestContainer()
  const organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request: req })
  if (!organizationId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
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
    const result = await service.cancelPayment(
      parsed.data.transactionId,
      parsed.data.reason,
      { organizationId, tenantId: auth.tenantId },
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
      code: 'payment_gateways.cancel_failed',
      status: 502,
    })
  }
}

export const openApi = {
  tags: [paymentGatewaysTag],
  summary: 'Cancel/void an authorized payment',
  methods: {
    POST: {
      summary: 'Cancel payment',
      tags: [paymentGatewaysTag],
      responses: [
        { status: 200, description: 'Payment cancelled' },
        { status: 404, description: 'Transaction not found in the current scope' },
        { status: 409, description: 'Invalid payment status transition, or the payment already has captured funds (payment_cancel_captured_funds)' },
        { status: 422, description: 'Invalid payload' },
        { status: 502, description: 'Gateway provider error' },
      ],
    },
  },
}
