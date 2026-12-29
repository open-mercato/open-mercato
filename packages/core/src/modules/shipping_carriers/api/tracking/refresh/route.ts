import { NextResponse } from 'next/server'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { isCarrierShipmentNotFoundError, type ShippingCarrierService } from '../../../lib/shipping-service'
import { shippingCarrierUpstreamErrorResponse } from '../../../lib/upstream-error-response'
import { trackingRefreshSchema } from '../../../data/validators'
import { shippingCarriersTag } from '../../openapi'

export const metadata = {
  path: '/shipping-carriers/tracking/refresh',
  POST: { requireAuth: true, requireFeatures: ['shipping_carriers.manage'] },
}

export async function POST(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId || !auth.orgId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const payload = await readJsonSafe<unknown>(req)
  const parsed = trackingRefreshSchema.safeParse(payload)
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid payload', details: parsed.error.flatten() }, { status: 422 })
  }
  const container = await createRequestContainer()
  const organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request: req })
  if (!organizationId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }
  const service = container.resolve('shippingCarrierService') as ShippingCarrierService
  try {
    const tracking = await service.refreshTracking({
      ...parsed.data,
      organizationId,
      tenantId: auth.tenantId,
    })
    return NextResponse.json(tracking)
  } catch (error: unknown) {
    if (isCarrierShipmentNotFoundError(error)) {
      const { translate } = await resolveTranslations()
      return NextResponse.json({ error: translate('shipping_carriers.errors.shipmentNotFound', 'Shipment not found') }, { status: 404 })
    }
    return shippingCarrierUpstreamErrorResponse('tracking.refresh', error)
  }
}

export const openApi = {
  tags: [shippingCarriersTag],
  summary: 'Refresh tracking',
  methods: {
    POST: {
      summary: 'Refresh tracking and persist the latest shipment status',
      tags: [shippingCarriersTag],
      responses: [
        { status: 200, description: 'Tracking refreshed and shipment status persisted' },
        { status: 404, description: 'Shipment not found' },
        { status: 422, description: 'Validation failed or unknown shipping provider' },
        { status: 502, description: 'Provider upstream error' },
      ],
    },
  },
}
