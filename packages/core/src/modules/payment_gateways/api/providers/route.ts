import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { NextResponse } from 'next/server'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { PaymentGatewayDescriptorService } from '../../lib/descriptor-service'
import { paymentGatewaysTag } from '../openapi'

export const metadata = {
  path: '/payment_gateways/providers',
  GET: { requireAuth: true, requireFeatures: ['payment_gateways.view'] },
}

export async function GET(request: Request) {
  const auth = await getAuthFromRequest(request)
  if (!auth?.tenantId || !auth.orgId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const container = await createRequestContainer()
  const organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request })
  if (!organizationId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }
  const descriptorService = container.resolve('paymentGatewayDescriptorService') as PaymentGatewayDescriptorService
  try {
    const items = await descriptorService.listResolved({
      organizationId,
      tenantId: auth.tenantId,
    })
    return NextResponse.json({ items })
  } catch (error: unknown) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
    throw error
  }
}

export const openApi = {
  tags: [paymentGatewaysTag],
  summary: 'List payment gateway descriptors',
  methods: {
    GET: {
      summary: 'List payment gateway descriptors',
      tags: [paymentGatewaysTag],
      responses: [
        { status: 200, description: 'List of safe payment gateway descriptors' },
        { status: 503, description: 'Gateway credentials temporarily unavailable (encryption key outage)' },
      ],
    },
  },
}

export default GET
