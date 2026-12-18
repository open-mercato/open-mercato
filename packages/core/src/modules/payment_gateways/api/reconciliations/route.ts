import { NextResponse } from 'next/server'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { buildQueryParams } from '@open-mercato/shared/lib/crud/query-params'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { EntityManager } from '@mikro-orm/postgresql'
import { listReconciliationsSchema } from '../../data/validators'
import { listReconciliations } from '../../lib/reconciliation'
import { resolvePaymentGatewayTranslator } from '../../lib/order-amount-reconciliation'
import { paymentGatewaysTag } from '../openapi'

export const metadata = { GET: { requireAuth: true, requireFeatures: ['payment_gateways.view'] } }

export async function GET(request: Request, context?: { auth?: AuthContext | null }) {
  const translate = await resolvePaymentGatewayTranslator()
  const auth = context?.auth === undefined ? await getAuthFromRequest(request) : context.auth
  if (!auth?.tenantId) return NextResponse.json({ error: translate('payment_gateways.reconciliation.errors.unauthorized') }, { status: 401 })
  const query = listReconciliationsSchema.safeParse(buildQueryParams(new URL(request.url).searchParams))
  if (!query.success) return NextResponse.json({ error: translate('payment_gateways.reconciliation.errors.invalidPayload') }, { status: 422 })
  const container = await createRequestContainer()
  let organizationId: string | null = null
  try {
    organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request })
  } catch (error) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status, headers: error.headers })
    throw error
  }
  if (!organizationId) return NextResponse.json({ error: translate('payment_gateways.reconciliation.errors.unauthorized') }, { status: 401 })
  return NextResponse.json(await listReconciliations(container.resolve<EntityManager>('em'), {
    tenantId: auth.tenantId, organizationId,
  }, query.data))
}

export const openApi = {
  tags: [paymentGatewaysTag], summary: 'List capture reconciliation obligations',
  methods: { GET: { summary: 'List capture reconciliation obligations', query: listReconciliationsSchema, responses: [{ status: 200, description: 'Scoped reconciliation worklist' }] } },
}
