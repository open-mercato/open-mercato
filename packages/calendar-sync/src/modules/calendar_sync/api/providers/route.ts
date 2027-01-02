import { NextResponse } from 'next/server'
import { z } from 'zod'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { resolveActiveOrganizationId } from '@open-mercato/shared/lib/auth/organizationScope'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import {
  buildCrudErrorResponse,
  createScopeTranslate,
  isUnrestrictedAllOrganizationsScope,
  normalizeScopeId,
  resolveAuthorizedMultiOrgScope,
} from '../../lib/authorizedOrgScope'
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
  const translate = createScopeTranslate(await resolveTranslations())
  try {
    const auth = context?.auth ?? await getAuthFromRequest(req)
    const userId = normalizeScopeId(auth?.sub)
    if (!auth || !userId || (!isSuperAdminAuth(auth) && !normalizeScopeId(auth.tenantId))) {
      throw new CrudHttpError(401, { error: translate('calendar_sync.errors.unauthorized', 'Unauthorized') })
    }
    const container = await createRequestContainer()
    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    const resolved = resolveAuthorizedMultiOrgScope({
      scope,
      auth,
      request: req,
      translate,
      emptyScopeBehavior: 'empty',
    })
    if (resolved.isEmpty) {
      return NextResponse.json(
        { items: [] },
        { headers: { 'Cache-Control': 'no-store' } },
      )
    }

    let organizationId = resolved.selectedOrganizationId
      ?? (resolved.organizationIds && resolved.organizationIds.length === 1 ? resolved.organizationIds[0] : null)
    if (!organizationId && isSuperAdminAuth(auth) && isUnrestrictedAllOrganizationsScope(scope)) {
      const activeOrgId = resolveActiveOrganizationId(
        auth as { orgId?: string | null; actorOrgId?: unknown; tenantId?: string | null; actorTenantId?: unknown },
      )
      if (activeOrgId) {
        organizationId = activeOrgId
      }
    }

    const items = await listCalendarProviderCatalog({
      container,
      tenantId: resolved.tenantId,
      organizationId,
      organizationIds: resolved.organizationIds ?? undefined,
      userId,
      checkUserConnectPermission: true,
    })

    return NextResponse.json(
      { items },
      { headers: { 'Cache-Control': 'no-store' } },
    )
  } catch (err) {
    if (isCrudHttpError(err)) return buildCrudErrorResponse(err, { 'Cache-Control': 'no-store' })
    logger.error('Failed to list calendar provider catalog', { err })
    getTelemetryRuntime()?.reportError(err, {
      module: 'calendar_sync',
      code: 'calendar_sync.providers.load_failed',
    })
    return NextResponse.json(
      { error: translate('calendar_sync.errors.loadProvidersFailed', 'Failed to load available calendar providers.') },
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
