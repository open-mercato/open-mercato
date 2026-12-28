import { NextResponse } from 'next/server'
import { z } from 'zod'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import {
  isExplicitlyEmptyOrganizationScope,
  resolveActiveOrganizationId,
} from '@open-mercato/shared/lib/auth/organizationScope'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveOrganizationScopeFilter } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { calendarOrganizationId } from '../../lib/organization'
import { listCalendarProviderCatalog } from '../../lib/provider-catalog'

const logger = createLogger('calendar_sync').child({ component: 'api:providers' })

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

export async function GET(req: Request, context?: { auth?: AuthContext }) {
  try {
    const auth = context?.auth ?? await getAuthFromRequest(req)
    if (!auth?.tenantId || !auth.sub) {
      throw new CrudHttpError(401, { error: (await resolveTranslations()).t('calendar_sync.errors.unauthorized') })
    }
    const container = await createRequestContainer()
    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    if (scope.selectionRejected || (scope.tenantId && scope.tenantId !== auth.tenantId)) {
      throw new CrudHttpError(400, { error: (await resolveTranslations()).t('calendar_sync.errors.organizationRequired') })
    }
    const orgFilter = resolveOrganizationScopeFilter(scope, auth)
    if (isExplicitlyEmptyOrganizationScope(scope) || (orgFilter.organizationIds !== undefined && orgFilter.organizationIds.length === 0)) {
      return NextResponse.json(
        { items: [] },
        { headers: { 'Cache-Control': 'no-store' } },
      )
    }
    let organizationId = calendarOrganizationId(scope, auth)
    if (!organizationId) {
      const activeOrgId = resolveActiveOrganizationId(
        auth as { orgId?: string | null; actorOrgId?: unknown; tenantId?: string | null; actorTenantId?: unknown },
      )
      if (
        activeOrgId &&
        (!scope.filterIds || scope.filterIds.includes(activeOrgId)) &&
        (!scope.allowedIds || scope.allowedIds.includes(activeOrgId))
      ) {
        organizationId = activeOrgId
      }
    }

    const items = await listCalendarProviderCatalog({
      container,
      tenantId: auth.tenantId,
      organizationId,
      organizationIds: orgFilter.organizationIds,
      userId: auth.sub,
      checkUserConnectPermission: true,
    })

    return NextResponse.json(
      { items },
      { headers: { 'Cache-Control': 'no-store' } },
    )
  } catch (err) {
    if (isCrudHttpError(err)) return crudHttpErrorResponse(err)
    logger.error('Failed to list calendar provider catalog', { err })
    getTelemetryRuntime()?.reportError(err, {
      module: 'calendar_sync',
      code: 'calendar_sync.providers.load_failed',
    })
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
