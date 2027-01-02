import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { toRouteErrorResponse } from '@open-mercato/shared/lib/crud/route-error-response'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { SIDEBAR_PREFERENCES_VERSION } from '@open-mercato/shared/modules/navigation/sidebarPreferences'
import {
  deleteSidebarVariant,
  loadSidebarVariant,
  updateSidebarVariant,
  type SidebarVariantRecord,
} from '../../../../services/sidebarPreferencesService'
import {
  sidebarVariantRecordSchema,
  updateSidebarVariantInputSchema,
} from '../../../../data/validators'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'

const logger = createLogger('auth').child({ component: 'sidebar-variants' })

export const metadata = {
  GET: { requireAuth: true },
  PUT: { requireAuth: true, requireFeatures: ['auth.sidebar.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['auth.sidebar.manage'] },
}

const variantResponseSchema = z.object({
  locale: z.string(),
  variant: sidebarVariantRecordSchema,
})

const deleteResponseSchema = z.object({ ok: z.literal(true) })
const errorSchema = z.object({ error: z.string() })

async function resolveSidebarOrganizationId(
  container: Awaited<ReturnType<typeof createRequestContainer>>,
  auth: NonNullable<Awaited<ReturnType<typeof getAuthFromRequest>>>,
  req: Request,
): Promise<{ ok: true; organizationId: string | null } | { ok: false; response: NextResponse }> {
  try {
    const organizationId = await resolveAuthorizedOrganizationIdForRequest({
      container,
      auth,
      request: req,
      allowAllOrganizations: true,
    })
    return { ok: true, organizationId }
  } catch (err) {
    if (isCrudHttpError(err)) {
      return {
        ok: false,
        response: NextResponse.json(err.body, {
          status: err.status,
          ...(err.headers ? { headers: err.headers } : {}),
        }),
      }
    }
    throw err
  }
}

function serializeVariant(record: SidebarVariantRecord) {
  return {
    id: record.id,
    name: record.name,
    isActive: record.isActive,
    settings: {
      version: record.settings.version ?? SIDEBAR_PREFERENCES_VERSION,
      groupOrder: record.settings.groupOrder ?? [],
      groupLabels: record.settings.groupLabels ?? {},
      itemLabels: record.settings.itemLabels ?? {},
      hiddenItems: record.settings.hiddenItems ?? [],
      itemOrder: record.settings.itemOrder ?? {},
    },
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt ? record.updatedAt.toISOString() : null,
  }
}

function extractIdFromUrl(req: Request): string | null {
  const url = new URL(req.url)
  const segments = url.pathname.split('/').filter(Boolean)
  // .../api/auth/sidebar/variants/<id>
  return segments[segments.length - 1] || null
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const effectiveUserId = auth.isApiKey ? auth.userId : auth.sub
  if (!effectiveUserId) return NextResponse.json({ error: 'No user context' }, { status: 403 })

  const id = extractIdFromUrl(req)
  if (!id) return NextResponse.json({ error: 'Invalid id' }, { status: 400 })

  const container = await createRequestContainer()
  const orgScope = await resolveSidebarOrganizationId(container, auth, req)
  if (!orgScope.ok) return orgScope.response
  const organizationId = orgScope.organizationId

  const { locale } = await resolveTranslations()
  const em = container.resolve('em') as EntityManager

  const variant = await loadSidebarVariant(em, {
    userId: effectiveUserId,
    tenantId: auth.tenantId ?? null,
    organizationId,
    locale,
  }, id)

  if (!variant) return NextResponse.json({ error: 'Variant not found' }, { status: 404 })

  return NextResponse.json({ locale, variant: serializeVariant(variant) })
}

export async function PUT(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const effectiveUserId = auth.isApiKey ? auth.userId : auth.sub
  if (!effectiveUserId) return NextResponse.json({ error: 'No user context' }, { status: 403 })

  const id = extractIdFromUrl(req)
  if (!id) return NextResponse.json({ error: 'Invalid id' }, { status: 400 })

  const container = await createRequestContainer()
  const orgScope = await resolveSidebarOrganizationId(container, auth, req)
  if (!orgScope.ok) return orgScope.response
  const organizationId = orgScope.organizationId

  let parsedBody: unknown
  try {
    parsedBody = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  const parsed = updateSidebarVariantInputSchema.safeParse(parsedBody)
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid payload', details: parsed.error.flatten() }, { status: 400 })
  }

  try {
    const { locale } = await resolveTranslations()
    const em = container.resolve('em') as EntityManager

    const variant = await updateSidebarVariant(em, {
      userId: effectiveUserId,
      tenantId: auth.tenantId ?? null,
      organizationId,
      locale,
    }, id, {
      name: parsed.data.name,
      settings: parsed.data.settings ?? null,
      isActive: parsed.data.isActive,
    })

    if (!variant) return NextResponse.json({ error: 'Variant not found' }, { status: 404 })

    return NextResponse.json({ locale, variant: serializeVariant(variant) })
  } catch (err) {
    if (err instanceof Error && err.constructor?.name === 'UniqueConstraintViolationException') {
      return NextResponse.json(
        { error: 'A variant with this name already exists. Choose a different name.', code: 'duplicate_name' },
        { status: 409 },
      )
    }
    logger.error('Sidebar variant update failed', { err })
    return toRouteErrorResponse(err, {
      request: req,
      module: 'auth',
      code: 'auth.sidebar_variant_update_failed',
    })
  }
}

export async function DELETE(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const effectiveUserId = auth.isApiKey ? auth.userId : auth.sub
  if (!effectiveUserId) return NextResponse.json({ error: 'No user context' }, { status: 403 })

  const id = extractIdFromUrl(req)
  if (!id) return NextResponse.json({ error: 'Invalid id' }, { status: 400 })

  const container = await createRequestContainer()
  const orgScope = await resolveSidebarOrganizationId(container, auth, req)
  if (!orgScope.ok) return orgScope.response
  const organizationId = orgScope.organizationId

  const { locale } = await resolveTranslations()
  const em = container.resolve('em') as EntityManager

  const ok = await deleteSidebarVariant(em, {
    userId: effectiveUserId,
    tenantId: auth.tenantId ?? null,
    organizationId,
    locale,
  }, id)

  if (!ok) return NextResponse.json({ error: 'Variant not found' }, { status: 404 })

  return NextResponse.json({ ok: true })
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Authentication & Accounts',
  summary: 'Sidebar variant',
  methods: {
    GET: {
      summary: 'Get a sidebar variant',
      responses: [
        { status: 200, description: 'Variant', schema: variantResponseSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 404, description: 'Variant not found', schema: errorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: errorSchema },
      ],
    },
    PUT: {
      summary: 'Update a sidebar variant',
      description: 'Updates the variant\'s name, settings, and/or isActive flag. Setting `isActive: true` deactivates other variants in the same organization scope (only one active per user/tenant/organization).',
      requestBody: { contentType: 'application/json', schema: updateSidebarVariantInputSchema },
      responses: [
        { status: 200, description: 'Variant updated', schema: variantResponseSchema },
        { status: 400, description: 'Invalid payload', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 404, description: 'Variant not found', schema: errorSchema },
        { status: 409, description: 'Variant name already exists', schema: errorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: errorSchema },
      ],
    },
    DELETE: {
      summary: 'Delete a sidebar variant',
      description: 'Soft-deletes the variant (sets deleted_at).',
      responses: [
        { status: 200, description: 'Variant deleted', schema: deleteResponseSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 404, description: 'Variant not found', schema: errorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: errorSchema },
      ],
    },
  },
}
