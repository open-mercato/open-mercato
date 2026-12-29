import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { NextResponse } from 'next/server'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { ShippingCarrierService } from '../../lib/shipping-service'
import { shippingCarrierUpstreamErrorResponse } from '../../lib/upstream-error-response'
import { searchDropOffPointsQuerySchema } from '../../data/validators'
import { shippingCarriersTag } from '../openapi'

export const metadata = {
  path: '/shipping-carriers/points',
  GET: { requireAuth: true, requireFeatures: ['shipping_carriers.view'] },
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId || !auth.orgId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const url = new URL(req.url)
  const parsed = searchDropOffPointsQuerySchema.safeParse({
    providerKey: url.searchParams.get('providerKey'),
    query: url.searchParams.get('query') ?? undefined,
    type: url.searchParams.get('type') ?? undefined,
    postCode: url.searchParams.get('postCode') ?? undefined,
  })
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid query', details: parsed.error.flatten() }, { status: 422 })
  }
  const container = await createRequestContainer()
  const organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request: req })
  if (!organizationId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }
  const service = container.resolve('shippingCarrierService') as ShippingCarrierService
  try {
    const points = await service.searchDropOffPoints({
      ...parsed.data,
      organizationId,
      tenantId: auth.tenantId,
    })
    return NextResponse.json({ points })
  } catch (error: unknown) {
    return shippingCarrierUpstreamErrorResponse('points.search', error)
  }
}

export const openApi = {
  tags: [shippingCarriersTag],
  summary: 'Search drop-off points',
  methods: {
    GET: {
      summary: 'Search carrier drop-off points (lockers, POP points)',
      tags: [shippingCarriersTag],
      responses: [
        { status: 200, description: 'Points returned' },
        { status: 422, description: 'Validation failed or unknown shipping provider' },
        { status: 502, description: 'Provider upstream error or unsupported' },
      ],
    },
  },
}
