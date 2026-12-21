import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { NextResponse } from 'next/server'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { PaymentGatewayDescriptorService } from '../../../lib/descriptor-service'
import { paymentGatewaysTag } from '../../openapi'

export const metadata = {
  path: '/payment_gateways/providers/[providerKey]',
  GET: { requireAuth: true, requireFeatures: ['payment_gateways.view'] },
}

export async function GET(request: Request, { params }: { params: Promise<{ providerKey: string }> | { providerKey: string } }) {
  const auth = await getAuthFromRequest(request)
  if (!auth?.tenantId || !auth.orgId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const resolvedParams = await params
  const providerKey = resolvedParams?.providerKey?.trim()
  if (!providerKey) {
    return NextResponse.json({ error: 'Provider key is required' }, { status: 400 })
  }
  const container = await createRequestContainer()
  const organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request })
  if (!organizationId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }
  const descriptorService = container.resolve('paymentGatewayDescriptorService') as PaymentGatewayDescriptorService
  try {
    const descriptor = await descriptorService.getResolved(providerKey, {
      organizationId,
      tenantId: auth.tenantId,
    })
    if (!descriptor) {
      return NextResponse.json({ error: 'Provider descriptor not found' }, { status: 404 })
    }
    return NextResponse.json(descriptor)
  } catch (error: unknown) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
    throw error
  }
}

export const openApi = {
  tags: [paymentGatewaysTag],
  summary: 'Get payment gateway descriptor',
  methods: {
    GET: {
      summary: 'Get payment gateway descriptor',
      tags: [paymentGatewaysTag],
      responses: [
        { status: 200, description: 'Provider descriptor' },
        { status: 404, description: 'Provider descriptor not found' },
        { status: 503, description: 'Gateway credentials temporarily unavailable (encryption key outage)' },
      ],
    },
  },
}

export default GET
