import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { NextResponse } from 'next/server'
import { resolveExactDecimal } from '@open-mercato/shared/lib/decimal'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createSessionSchema } from '../../data/validators'
import type { PaymentGatewayService } from '../../lib/gateway-service'
import { buildInvalidPayloadBody, findAmountPrecisionError } from '../../lib/amount-precision'
import { paymentGatewaysTag } from '../openapi'
import {
  resolveUserFeatures,
  runPaymentGatewayMutationGuardAfterSuccess,
  runPaymentGatewayMutationGuards,
} from '../guards'

const gatewayTransactionResourceKind = 'payment_gateways.gateway_transaction'

export const metadata = {
  path: '/payment_gateways/sessions',
  POST: { requireAuth: true, requireFeatures: ['payment_gateways.manage'] },
}

export async function POST(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId || !auth.orgId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const payload = await readJsonSafe<unknown>(req)
  const parsed = createSessionSchema.safeParse(payload)
  if (!parsed.success) {
    return NextResponse.json(await buildInvalidPayloadBody(parsed.error), { status: 422 })
  }

  const amountExact = resolveExactDecimal((payload as Record<string, unknown> | null)?.amount, parsed.data.amount) ?? undefined
  const container = await createRequestContainer()
  const organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request: req })
  if (!organizationId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }
  const precisionError = await findAmountPrecisionError(container, {
    amount: amountExact ?? parsed.data.amount,
    currencyCode: parsed.data.currencyCode,
    scope: { organizationId, tenantId: auth.tenantId },
  })
  if (precisionError) {
    return NextResponse.json(precisionError, { status: 400 })
  }
  const guardResult = await runPaymentGatewayMutationGuards(
    container,
    {
      tenantId: auth.tenantId,
      organizationId,
      userId: auth.sub ?? '',
      resourceKind: gatewayTransactionResourceKind,
      resourceId: null,
      operation: 'create',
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
    const { transaction, session } = await service.createPaymentSession({
      providerKey: parsed.data.providerKey,
      paymentId: crypto.randomUUID(),
      orderId: parsed.data.orderId,
      amount: parsed.data.amount,
      amountExact,
      currencyCode: parsed.data.currencyCode,
      captureMethod: parsed.data.captureMethod,
      description: parsed.data.description,
      successUrl: parsed.data.successUrl,
      cancelUrl: parsed.data.cancelUrl,
      metadata: parsed.data.metadata,
      presentation: parsed.data.presentation,
      organizationId,
      tenantId: auth.tenantId,
    })

    const redirectUrl = session.redirectUrl
      ?? (session.clientSession?.type === 'redirect' ? session.clientSession.redirectUrl : null)

    await runPaymentGatewayMutationGuardAfterSuccess(guardResult.afterSuccessCallbacks, {
      tenantId: auth.tenantId,
      organizationId,
      userId: auth.sub ?? '',
      resourceKind: gatewayTransactionResourceKind,
      resourceId: transaction.id,
      operation: 'create',
      requestMethod: req.method,
      requestHeaders: req.headers,
    })

    return NextResponse.json({
      transactionId: transaction.id,
      sessionId: session.sessionId,
      providerKey: transaction.providerKey,
      clientSecret: session.clientSecret,
      redirectUrl,
      providerData: session.providerData ?? null,
      clientSession: session.clientSession ?? null,
      status: session.status,
      paymentId: transaction.paymentId,
    }, { status: 201 })
  } catch (err: unknown) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, { status: err.status })
    }
    return NextResponse.json({ error: 'Failed to create payment session' }, { status: 502 })
  }
}

export const openApi = {
  tags: [paymentGatewaysTag],
  summary: 'Create a payment session via a gateway provider',
  methods: {
    POST: {
      summary: 'Create payment session',
      tags: [paymentGatewaysTag],
      responses: [
        { status: 201, description: 'Payment session created' },
        { status: 400, description: 'Amount has more decimal places than the currency supports' },
        { status: 409, description: 'Amount or currency does not match the referenced order' },
        { status: 422, description: 'Invalid payload or unknown provider' },
        { status: 502, description: 'Gateway provider error' },
      ],
    },
  },
}
