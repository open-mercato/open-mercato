import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { badRequest } from '@open-mercato/shared/lib/crud/errors'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  createCrudOpenApiFactory,
  defaultOkResponseSchema,
} from '@open-mercato/shared/lib/openapi/crud'
import { AccessScopeGrant } from '../../data/entities'
import {
  accessScopeGrantCreateSchema,
  accessScopeGrantListQuerySchema,
  accessScopeGrantUpdateSchema,
} from '../../data/validators'
import { accessScopeGrantCrudEvents, snapshotGrant } from '../../commands/grants'

const manageFeatures = ['access_scopes.grants.manage', 'auth.users.edit']

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['access_scopes.grants.view'] },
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
  return typeof candidate === 'string' && candidate.length > 0 ? candidate : null
}

const crud = makeCrudRoute<Record<string, unknown>, Record<string, unknown>, Record<string, unknown>>({
  metadata: routeMetadata,
  orm: {
    entity: AccessScopeGrant,
    idField: 'id',
    orgField: null,
    tenantField: 'tenantId',
    softDeleteField: 'deletedAt',
  },
  events: accessScopeGrantCrudEvents,
  actions: {
    create: {
      commandId: 'access_scopes.grants.create',
      schema: rawBodySchema,
      mapInput: async ({ raw }) => accessScopeGrantCreateSchema.parse(raw ?? {}),
      response: ({ result }) => ({ id: result.id, updatedAt: result.updatedAt }),
      status: 201,
    },
    update: {
      commandId: 'access_scopes.grants.update',
      schema: rawBodySchema,
      mapInput: async ({ raw }) => accessScopeGrantUpdateSchema.parse(raw ?? {}),
      response: ({ result }) => ({ ok: true, updatedAt: result.updatedAt }),
    },
    delete: {
      commandId: 'access_scopes.grants.delete',
      mapInput: async ({ parsed, ctx }) => {
        const id = readDeleteId(parsed, ctx.request)
        if (!id) {
          const { translate } = await resolveTranslations()
          throw badRequest(translate('access_scopes.errors.grantIdRequired', 'Grant id is required.'))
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
  const { translate } = await resolveTranslations()
  if (!auth?.tenantId) {
    return NextResponse.json({ error: translate('access_scopes.errors.tenantRequired', 'Tenant context is required.') }, { status: 400 })
  }
  const url = new URL(req.url)
  const parsed = accessScopeGrantListQuerySchema.safeParse({
    subjectKind: url.searchParams.get('subjectKind') ?? undefined,
    subjectId: url.searchParams.get('subjectId') ?? undefined,
    roleId: url.searchParams.get('roleId') ?? undefined,
  })
  if (!parsed.success) {
    return NextResponse.json({ error: translate('access_scopes.errors.invalidQuery', 'Invalid grant query.') }, { status: 400 })
  }
  const container = await createRequestContainer()
  const em = container.resolve<EntityManager>('em').fork()
  const grants = await em.find(
    AccessScopeGrant,
    {
      tenantId: auth.tenantId,
      subjectKind: parsed.data.subjectKind,
      subjectId: parsed.data.subjectId,
      ...(parsed.data.roleId ? { roleId: parsed.data.roleId } : {}),
      deletedAt: null,
    },
    { orderBy: { createdAt: 'asc', id: 'asc' } },
  )
  return NextResponse.json({ items: grants.map(snapshotGrant) })
}

const grantItemSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().uuid(),
  subjectKind: z.enum(['role_assignment', 'role', 'user']),
  subjectId: z.string().uuid(),
  roleId: z.string().uuid().nullable(),
  featurePatterns: z.array(z.string()).nullable(),
  organizationIds: z.array(z.string()).nullable(),
  includeDescendants: z.boolean(),
  replacesGeneral: z.boolean(),
  restrictions: z.record(z.string(), z.array(z.string())),
  source: z.enum(['manual', 'sso', 'integration']),
  note: z.string().nullable(),
  updatedAt: z.string(),
})

const createOpenApi = createCrudOpenApiFactory({ defaultTag: 'Access Scopes' })

export const openApi = createOpenApi({
  resourceName: 'AccessScopeGrant',
  pluralName: 'AccessScopeGrants',
  description: 'Returns the live access scope grants of one subject in the caller tenant: a role assignment (`subjectId` is the user, `roleId` the role), a role or a user.',
  querySchema: accessScopeGrantListQuerySchema,
  listResponseSchema: z.object({ items: z.array(grantItemSchema) }),
  create: {
    schema: accessScopeGrantCreateSchema,
    responseSchema: z.object({ id: z.string().uuid(), updatedAt: z.string() }),
    description: 'Creates an access scope grant. Rejected with 403 ACCESS_SCOPE_ESCALATION when the grant exceeds the caller own reach.',
  },
  update: {
    schema: accessScopeGrantUpdateSchema,
    responseSchema: z.object({ ok: z.literal(true), updatedAt: z.string() }),
    description: 'Updates an access scope grant (optimistic-locked on updatedAt). Rejected with 403 ACCESS_SCOPE_ESCALATION when the grant exceeds the caller own reach.',
  },
  del: {
    schema: z.object({ id: z.string().uuid() }),
    responseSchema: defaultOkResponseSchema,
    description: 'Soft-deletes an access scope grant identified by `id` (body or query string).',
  },
})
