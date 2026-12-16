import { NextResponse } from 'next/server'
import { z } from 'zod'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { calendarOrganizationId } from '../../lib/organization'
import { listCalendarProviderCatalog } from '../../lib/provider-catalog'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['calendar_sync.connect'] },
}

const providerCatalogItemSchema = z.object({
  providerKey: z.string(),
  suiteLabelKey: z.string(),
  labelKey: z.string(),
  icon: z.string().nullable().optional(),
  integrationId: z.string(),
  availability: z.enum(['ready', 'setup_required', 'forbidden']),
})

export async function GET(req: Request) {
  try {
    const auth = await getAuthFromRequest(req)
    if (!auth?.tenantId || !auth.sub) {
      throw new CrudHttpError(401, { error: (await resolveTranslations()).t('calendar_sync.errors.unauthorized') })
    }
    const container = await createRequestContainer()
    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    if (scope.selectionRejected || (scope.tenantId && scope.tenantId !== auth.tenantId)) {
      throw new CrudHttpError(400, { error: (await resolveTranslations()).t('calendar_sync.errors.organizationRequired') })
    }
    const organizationId = calendarOrganizationId(scope, auth) ?? scope.selectedId ?? auth.orgId ?? null

    const items = await listCalendarProviderCatalog({
      container,
      tenantId: auth.tenantId,
      organizationId,
      userId: auth.sub,
      checkUserConnectPermission: true,
    })

    return NextResponse.json(
      { items },
      { headers: { 'Cache-Control': 'no-store' } },
    )
  } catch (err) {
    if (isCrudHttpError(err)) return crudHttpErrorResponse(err)
    return NextResponse.json(
      { error: (await resolveTranslations()).t('calendar_sync.errors.loadProvidersFailed') },
      { status: 500 },
    )
  }
}

export const openApi = {
  tags: ['Calendar Sync'],
  summary: 'List eligible calendar providers for the caller',
  methods: {
    GET: {
      summary: 'List available calendar providers and their connect availability',
      responses: [
        {
          status: 200,
          description: 'Eligible calendar providers (never includes credentials)',
          schema: z.object({
            items: z.array(providerCatalogItemSchema),
          }),
        },
        { status: 400, description: 'Invalid organization scope' },
        { status: 401, description: 'Unauthorized' },
      ],
    },
  },
}

export default GET
