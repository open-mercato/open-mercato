import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { requireTenantWideWriteAccess } from '@open-mercato/shared/lib/auth/tenantWideWriteAccess'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import type { OrganizationScope } from '@open-mercato/shared/lib/auth/principal-service'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/core/modules/directory/constants'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { ModuleConfigService } from '@open-mercato/core/modules/configs/lib/module-config-service'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import {
  CATALOG_SETTINGS_MODULE_ID,
  UNIT_PRICE_DISPLAY_ENABLED_DEFAULT,
  UNIT_PRICE_DISPLAY_ENABLED_KEY,
} from '../../lib/settings'
import { tryResolve } from '../../lib/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'

const logger = createLogger('catalog')

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['catalog.products.view'] },
  PUT: { requireAuth: true, requireFeatures: ['catalog.settings.manage'] },
}

const bodySchema = z.object({
  unitPriceDisplayEnabled: z.boolean(),
})

const responseSchema = z.object({
  unitPriceDisplayEnabled: z.boolean(),
})

type SettingsContext = {
  container: Awaited<ReturnType<typeof createRequestContainer>>
  auth: NonNullable<Awaited<ReturnType<typeof getAuthFromRequest>>>
  tenantId: string
  organizationId: string | null
  organizationScope: OrganizationScope
  actorId: string
}

function deriveScopeOrganizationId(scope: OrganizationScope): string | null {
  if (scope.selectedId) return scope.selectedId
  if (Array.isArray(scope.filterIds) && scope.filterIds.length === 1) return scope.filterIds[0]
  if (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 1) return scope.allowedIds[0]
  return null
}

async function resolveSettingsContext(req: Request): Promise<SettingsContext> {
  const container = await createRequestContainer()
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId) {
    throw new CrudHttpError(401, { error: 'Unauthorized' })
  }
  const organizationScope = await resolveOrganizationScopeForRequest({
    container,
    auth,
    request: req,
  })
  const hasEmptyAllowedScope = Array.isArray(organizationScope.allowedIds) && organizationScope.allowedIds.length === 0
  if (hasEmptyAllowedScope) {
    throw new CrudHttpError(403, { error: 'Forbidden' })
  }
  if (organizationScope.selectionRejected) {
    const { translate } = await resolveTranslations()
    const headers = req.method.toUpperCase() === 'GET'
      ? { 'set-cookie': `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax` }
      : undefined
    throw new CrudHttpError(
      422,
      {
        error: translate(
          'directory.errors.organizationSelectionInvalid',
          'Your selected organization is no longer available. Please re-select an organization and try again.',
        ),
        code: 'organization_selection_invalid',
      },
      headers ? { headers } : undefined,
    )
  }
  if (isExplicitlyEmptyOrganizationScope(organizationScope)) {
    throw new CrudHttpError(403, { error: 'Forbidden' })
  }
  const tenantId = organizationScope.tenantId ?? auth.tenantId
  if (!tenantId) {
    throw new CrudHttpError(401, { error: 'Unauthorized' })
  }
  const actorId =
    (typeof auth.sub === 'string' && auth.sub.trim().length > 0 && auth.sub) ||
    (typeof auth.userId === 'string' && auth.userId.trim().length > 0 && auth.userId) ||
    (typeof auth.keyId === 'string' && auth.keyId.trim().length > 0 && auth.keyId) ||
    'system'
  return {
    container,
    auth,
    tenantId,
    organizationId: deriveScopeOrganizationId(organizationScope),
    organizationScope,
    actorId,
  }
}

async function readUnitPriceDisplayEnabled(context: SettingsContext): Promise<boolean> {
  const configService = tryResolve<ModuleConfigService>(context.container, 'moduleConfigService')
  if (!configService) return UNIT_PRICE_DISPLAY_ENABLED_DEFAULT
  const value = await configService.getValue<boolean>(
    CATALOG_SETTINGS_MODULE_ID,
    UNIT_PRICE_DISPLAY_ENABLED_KEY,
    { defaultValue: UNIT_PRICE_DISPLAY_ENABLED_DEFAULT, scope: { tenantId: context.tenantId } },
  )
  return typeof value === 'boolean' ? value : UNIT_PRICE_DISPLAY_ENABLED_DEFAULT
}

async function GET(req: Request) {
  try {
    const context = await resolveSettingsContext(req)
    const unitPriceDisplayEnabled = await readUnitPriceDisplayEnabled(context)
    return NextResponse.json({ unitPriceDisplayEnabled })
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, { status: err.status, ...(err.headers ? { headers: err.headers } : {}) })
    }
    logger.error('catalog.settings.GET Unexpected error', { err })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

async function PUT(req: Request) {
  try {
    const context = await resolveSettingsContext(req)
    await requireTenantWideWriteAccess({
      container: context.container,
      userId: context.auth.sub,
      tenantId: context.tenantId,
      features: ['catalog.settings.manage'],
    })
    let body = bodySchema.parse(await req.json())

    const configService = tryResolve<ModuleConfigService>(context.container, 'moduleConfigService')
    if (!configService) {
      const { translate } = await resolveTranslations()
      return NextResponse.json(
        {
          error: translate(
            'catalog.settings.errors.storageUnavailable',
            'Catalog settings cannot be saved because the configs module is not enabled.',
          ),
        },
        { status: 503 },
      )
    }

    const guardResult = await runRouteMutationGuards({
      container: context.container,
      req,
      auth: {
        tenantId: context.tenantId,
        organizationId: context.organizationId,
        organizationScope: context.organizationScope,
        userId: context.actorId,
      },
      input: {
        resourceKind: 'catalog.settings',
        resourceId: UNIT_PRICE_DISPLAY_ENABLED_KEY,
        operation: 'custom',
        mutationPayload: { unitPriceDisplayEnabled: body.unitPriceDisplayEnabled },
      },
      legacyOperation: 'custom',
    })
    if (!guardResult.ok) {
      return guardResult.response
    }
    if (guardResult.modifiedPayload) {
      body = bodySchema.parse(guardResult.modifiedPayload)
    }

    await configService.setValue(
      CATALOG_SETTINGS_MODULE_ID,
      UNIT_PRICE_DISPLAY_ENABLED_KEY,
      body.unitPriceDisplayEnabled,
      { tenantId: context.tenantId },
    )

    await guardResult.runAfterSuccess()

    return NextResponse.json({ unitPriceDisplayEnabled: body.unitPriceDisplayEnabled })
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, { status: err.status, ...(err.headers ? { headers: err.headers } : {}) })
    }
    if (err instanceof z.ZodError) {
      return NextResponse.json({ error: 'Invalid request', details: err.issues }, { status: 400 })
    }
    logger.error('catalog.settings.PUT Unexpected error', { err })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

const getDoc: OpenApiMethodDoc = {
  summary: 'Read catalog settings',
  tags: ['Catalog'],
  responses: [
    { status: 200, description: 'Catalog settings', schema: responseSchema },
  ],
  errors: [
    { status: 401, description: 'Unauthorized' },
    { status: 403, description: 'Forbidden' },
    { status: 422, description: 'Selected organization is no longer available' },
  ],
}

const putDoc: OpenApiMethodDoc = {
  summary: 'Update catalog settings',
  tags: ['Catalog'],
  requestBody: { schema: bodySchema },
  responses: [
    { status: 200, description: 'Updated catalog settings', schema: responseSchema },
  ],
  errors: [
    { status: 400, description: 'Invalid request body' },
    { status: 401, description: 'Unauthorized' },
    { status: 403, description: 'Forbidden' },
    { status: 422, description: 'Selected organization is no longer available' },
    { status: 503, description: 'Settings storage unavailable (configs module disabled)' },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Catalog',
  summary: 'Catalog module settings',
  methods: {
    GET: getDoc,
    PUT: putDoc,
  },
}

export { GET, PUT }
