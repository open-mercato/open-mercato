import { NextResponse } from 'next/server'
import { z } from 'zod'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { reconciliationResolutionSchema } from '../../../../data/validators'
import { resolvePaymentGatewayTranslator } from '../../../../lib/order-amount-reconciliation'
import { resolveUserFeatures, runPaymentGatewayMutationGuards, runPaymentGatewayMutationGuardAfterSuccess } from '../../../guards'
import { paymentGatewaysTag } from '../../../openapi'

export const metadata = { POST: { requireAuth: true, requireFeatures: ['payment_gateways.refund'] } }

const RECONCILIATION_VALIDATION_FALLBACKS: Record<string, string> = {
  'payment_gateways.errors.amountInvalid': 'Amount must be a valid decimal number within the supported range',
  'payment_gateways.errors.amountMustBePositive': 'Amount must be greater than zero',
}

function buildInvalidReconciliationBody(
  translate: Awaited<ReturnType<typeof resolvePaymentGatewayTranslator>>,
  zodError: z.ZodError,
) {
  const fieldErrors: Record<string, string> = {}
  const details = zodError.issues.map((issue) => {
    const fallback = RECONCILIATION_VALIDATION_FALLBACKS[issue.message] ?? issue.message
    const message = translate(issue.message, fallback)
    const fieldKey = issue.path.map((segment) => String(segment)).join('.')
    if (fieldKey && !fieldErrors[fieldKey]) {
      fieldErrors[fieldKey] = message
    }
    return {
      path: issue.path,
      code: issue.code,
      message,
    }
  })
  return {
    error: translate('payment_gateways.reconciliation.errors.invalidPayload', 'Provide valid, confirmed refund evidence.'),
    ...(Object.keys(fieldErrors).length > 0 ? { fieldErrors } : {}),
    details,
  }
}

export async function POST(request: Request, context: { auth?: AuthContext | null; params: { id: string } | Promise<{ id: string }> }) {
  const translate = await resolvePaymentGatewayTranslator()
  const auth = context.auth === undefined ? await getAuthFromRequest(request) : context.auth
  if (!auth?.tenantId || !auth.sub) return NextResponse.json({ error: translate('payment_gateways.reconciliation.errors.unauthorized') }, { status: 401 })
  const params = z.object({ id: z.string().uuid() }).safeParse(await context.params)
  if (!params.success) return NextResponse.json(buildInvalidReconciliationBody(translate, params.error), { status: 422 })
  const parsed = reconciliationResolutionSchema.safeParse(await readJsonSafe(request))
  if (!parsed.success) return NextResponse.json(buildInvalidReconciliationBody(translate, parsed.error), { status: 422 })
  const container = await createRequestContainer()
  let organizationId: string | null = null
  try {
    organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request })
  } catch (error) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status, headers: error.headers })
    throw error
  }
  if (!organizationId) return NextResponse.json({ error: translate('payment_gateways.reconciliation.errors.unauthorized') }, { status: 401 })
  const mutation = {
    tenantId: auth.tenantId, organizationId, userId: auth.sub,
    resourceKind: 'payment_gateways.payment_operation', resourceId: params.data.id,
    operation: 'update' as const, requestMethod: request.method, requestHeaders: request.headers,
  }
  const guard = await runPaymentGatewayMutationGuards(container, { ...mutation, mutationPayload: parsed.data }, resolveUserFeatures(auth))
  if (!guard.ok) return NextResponse.json(guard.errorBody, { status: guard.errorStatus ?? 422 })
  const evidence = reconciliationResolutionSchema.safeParse(guard.modifiedPayload ?? parsed.data)
  if (!evidence.success) return NextResponse.json(buildInvalidReconciliationBody(translate, evidence.error), { status: 422 })
  try {
    const commandBus = container.resolve<CommandBus>('commandBus')
    const { result } = await commandBus.execute('payment_gateways.reconciliation.resolve', {
      input: { id: params.data.id, evidence: evidence.data },
      ctx: { container, auth, selectedOrganizationId: organizationId, organizationIds: [organizationId], organizationScope: null, request },
    })
    await runPaymentGatewayMutationGuardAfterSuccess(guard.afterSuccessCallbacks, mutation)
    return NextResponse.json(result)
  } catch (error) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
    const rejection = getCommandInterceptorHttpRejection(error)
    if (rejection) return NextResponse.json(rejection.body, { status: rejection.status })
    throw error
  }
}

export const openApi = {
  tags: [paymentGatewaysTag], summary: 'Record confirmed external refund evidence',
  methods: { POST: { summary: 'Resolve a capture reconciliation obligation without invoking the provider', requestBody: { schema: reconciliationResolutionSchema, contentType: 'application/json' }, responses: [
    { status: 200, description: 'Recorded resolution or identical replay' },
    { status: 404, description: 'No scoped obligation' }, { status: 409, description: 'Conflicting evidence or stale version' },
    { status: 422, description: 'Invalid or unconfirmed evidence' },
  ] } },
}
