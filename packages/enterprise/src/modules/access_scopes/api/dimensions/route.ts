import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { isUuid } from '@open-mercato/shared/lib/crud/ids'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { badRequest } from '@open-mercato/shared/lib/crud/errors'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  createCrudOpenApiFactory,
  defaultOkResponseSchema,
} from '@open-mercato/shared/lib/openapi/crud'
import { AccessScopeDimension } from '../../data/entities'
import {
  accessScopeDimensionCreateSchema,
  accessScopeDimensionItemSchema,
  accessScopeDimensionUpdateSchema,
} from '../../data/validators'
import { listAllDimensions } from '../../services/dimensionCatalog'
import '../../commands/dimensions'

const manageFeatures = ['access_scopes.dimensions.manage']

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['access_scopes.dimensions.view'] },
  POST: { requireAuth: true, requireFeatures: manageFeatures },
  PUT: { requireAuth: true, requireFeatures: manageFeatures },
  DELETE: { requireAuth: true, requireFeatures: manageFeatures },
}

export const metadata = routeMetadata

const rawBodySchema = z.object({}).passthrough()

function readDeleteId(parsed: unknown, request: Request | undefined): string | null {
  const record = parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {}
  const body = record.body && typeof record.body === 'object' ? record.body as Record<string, unknown> : {}
  const query = record.query && typeof record.query === 'object' ? record.query as Record<string, unknown> : {}
  const candidate = record.id ?? body.id ?? query.id ?? (request ? new URL(request.url).searchParams.get('id') : null)
  return isUuid(candidate) ? candidate : null
}

const crud = makeCrudRoute<Record<string, unknown>, Record<string, unknown>, Record<string, unknown>>({
  metadata: routeMetadata,
  orm: {
    entity: AccessScopeDimension,
    idField: 'id',
    orgField: null,
    tenantField: 'tenantId',
    softDeleteField: 'deletedAt',
  },
  actions: {
    create: {
      commandId: 'access_scopes.dimensions.create',
      schema: rawBodySchema,
      mapInput: async ({ raw }) => accessScopeDimensionCreateSchema.parse(raw ?? {}),
      response: ({ result }) => ({ id: result.id, updatedAt: result.updatedAt }),
      status: 201,
    },
    update: {
      commandId: 'access_scopes.dimensions.update',
      schema: rawBodySchema,
      mapInput: async ({ raw }) => accessScopeDimensionUpdateSchema.parse(raw ?? {}),
      response: ({ result }) => ({ ok: true, updatedAt: result.updatedAt }),
    },
    delete: {
      commandId: 'access_scopes.dimensions.delete',
      mapInput: async ({ parsed, ctx }) => {
        const id = readDeleteId(parsed, ctx.request)
        if (!id) {
          const { translate } = await resolveTranslations()
          throw badRequest(translate('access_scopes.errors.dimensionIdRequired', 'Dimension id is required.'))
        }
        return { id }
      },
      response: () => ({ ok: true }),
    },
  },
})

export const { POST, PUT, DELETE } = crud

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('access_scopes.errors.tenantRequired', 'Tenant context is required.') }, { status: 400 })
  }
  const container = await createRequestContainer()
  const em = container.resolve<EntityManager>('em').fork()
  return NextResponse.json({ items: await listAllDimensions(em, auth.tenantId) })
}

const createOpenApi = createCrudOpenApiFactory({ defaultTag: 'Access Scopes' })

export const openApi = createOpenApi({
  resourceName: 'AccessScopeDimension',
  pluralName: 'AccessScopeDimensions',
  description: 'Lists code-declared dimensions (read-only) and the admin-defined `custom.*` dimensions of the caller tenant. Admin-defined dimensions are assignable in grant restrictions but not enforced automatically; custom code reads them through the `accessScope.valuesOf(code, subject, options?)` DI helper.',
  listResponseSchema: z.object({ items: z.array(accessScopeDimensionItemSchema) }),
  create: {
    schema: accessScopeDimensionCreateSchema,
    responseSchema: z.object({ id: z.string().uuid(), updatedAt: z.string() }),
    description: 'Creates an admin-defined dimension. The code must start with `custom.` and be unique in the tenant (409 ACCESS_SCOPE_DIMENSION_CODE_TAKEN).',
  },
  update: {
    schema: accessScopeDimensionUpdateSchema,
    responseSchema: z.object({ ok: z.literal(true), updatedAt: z.string() }),
    description: 'Updates the label, value source, dictionary or multi-value flag of an admin-defined dimension (optimistic-locked on updatedAt). The code is immutable.',
  },
  del: {
    schema: z.object({ id: z.string().uuid() }),
    responseSchema: defaultOkResponseSchema,
    description: 'Soft-deletes an admin-defined dimension. Rejected with 409 ACCESS_SCOPE_DIMENSION_IN_USE while grants restrict by it.',
  },
})
