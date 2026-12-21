import { NextResponse } from 'next/server'
import { localizedContentError, localizedValidationError, resolveContentTranslation } from '../../lib/localizedErrors'
import { z } from 'zod'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { CrudHttpError, isCrudHttpError, translateCrudErrorBody } from '@open-mercato/shared/lib/crud/errors'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { escapeLikePattern } from '@open-mercato/shared/lib/db/escapeLikePattern'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { LegalDocumentDomain } from '../../data/entities'
import {
  legalDocumentDomainCreateSchema,
  legalDocumentDomainUpdateSchema,
} from '../../data/validators'
import { resolveContentActorScope } from '../../lib/scope'
import {
  contentErrorSchema,
  contentOkSchema,
  legalDocumentDomainListResponseSchema,
} from '../openapi'

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['content.legal_documents.view'] },
  POST: { requireAuth: true, requireFeatures: ['content.legal_documents.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['content.legal_documents.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['content.legal_documents.manage'] },
}

export const metadata = routeMetadata

const rawBodySchema = z.object({}).passthrough()

const listQuerySchema = z.object({
  id: z.string().uuid().optional(),
  tenantId: z.string().uuid().optional(),
  search: z.string().trim().max(255).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
})

const crud = makeCrudRoute<Record<string, unknown>, Record<string, unknown>, Record<string, unknown>>({
  metadata: routeMetadata,
  orm: {
    entity: LegalDocumentDomain,
    idField: 'id',
    orgField: null,
    tenantField: null,
    softDeleteField: 'deletedAt',
  },
  indexer: { entityType: 'content:legal_document_domain' },
  actions: {
    create: {
      commandId: 'content.legal_document_domains.create',
      schema: rawBodySchema,
      mapInput: ({ raw }) => legalDocumentDomainCreateSchema.parse(raw ?? {}),
      response: ({ result }) => ({
        id: String((result as { id?: string })?.id ?? ''),
        hostname: (result as { hostname?: string })?.hostname ?? '',
      }),
      status: 201,
    },
    update: {
      commandId: 'content.legal_document_domains.update',
      schema: rawBodySchema,
      mapInput: ({ raw }) => legalDocumentDomainUpdateSchema.parse(raw ?? {}),
      response: () => ({ ok: true }),
    },
    delete: {
      commandId: 'content.legal_document_domains.delete',
      schema: rawBodySchema,
      mapInput: ({ parsed, ctx }) => {
        const url = ctx.request ? new URL(ctx.request.url) : null
        const id =
          (parsed?.body as Record<string, unknown> | undefined)?.id ??
          parsed?.id ??
          (parsed?.query as Record<string, unknown> | undefined)?.id ??
          url?.searchParams.get('id')
        if (!id || typeof id !== 'string') {
          throw new CrudHttpError(400, { error: 'content.legalDocumentDomains.errors.invalidBindingId' })
        }
        return { id }
      },
      response: () => ({ ok: true }),
    },
  },
})

export const { POST, PUT, DELETE } = crud

export async function GET(req: Request, { auth }: { auth: AuthContext }) {
  if (!auth) {
    return NextResponse.json({ error: await localizedContentError('content.legalDocuments.errors.unauthorized') }, { status: 401 })
  }

  const url = new URL(req.url)
  const parsed = listQuerySchema.safeParse({
    id: url.searchParams.get('id') || undefined,
    tenantId: url.searchParams.get('tenantId') || undefined,
    search: url.searchParams.get('search') || undefined,
    page: url.searchParams.get('page') || undefined,
    pageSize: url.searchParams.get('pageSize') || undefined,
  })
  if (!parsed.success) {
    return NextResponse.json(
      await localizedValidationError('content.legalDocuments.errors.invalidQuery', parsed.error),
      { status: 400 },
    )
  }

  const container = await createRequestContainer()
  let scope
  try {
    scope = await resolveContentActorScope(container, auth)
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(translateCrudErrorBody(err.body, await resolveContentTranslation()), { status: err.status })
    }
    throw err
  }

  const em = container.resolve<EntityManager>('em')
  const where: FilterQuery<LegalDocumentDomain> = {
    deletedAt: null,
    ...(parsed.data.id ? { id: parsed.data.id } : {}),
    ...(parsed.data.search ? { hostname: { $ilike: `%${escapeLikePattern(parsed.data.search)}%` } } : {}),
  }

  if (scope.canManagePublicAccess) {
    if (parsed.data.tenantId) {
      where.tenantId = parsed.data.tenantId
    }
  } else {
    // Tenant-scoped actor sees only rows for its own tenant (read-only).
    where.tenantId = scope.tenantId!
  }

  const offset = (parsed.data.page - 1) * parsed.data.pageSize
  const [rows, total] = await em.findAndCount(LegalDocumentDomain, where, {
    orderBy: { hostname: 'asc' },
    limit: parsed.data.pageSize,
    offset,
  })

  return NextResponse.json({
    items: rows.map((row) => ({
      id: row.id,
      hostname: row.hostname,
      tenantId: row.tenantId,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    })),
    total,
    page: parsed.data.page,
    pageSize: parsed.data.pageSize,
    totalPages: Math.max(1, Math.ceil(total / parsed.data.pageSize)),
    canManage: scope.canManagePublicAccess,
  })
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Content',
  summary: 'Public legal-document hostname bindings',
  methods: {
    GET: {
      summary: 'List legal document hostname bindings',
      description: 'Instance-scope operators see all bindings; tenant-scoped actors see only their own tenant bindings read-only.',
      query: listQuerySchema,
      responses: [
        { status: 200, description: 'Domain bindings', schema: legalDocumentDomainListResponseSchema },
        { status: 401, description: 'Unauthorized', schema: contentErrorSchema },
      ],
    },
    POST: {
      summary: 'Bind a hostname to a tenant for public legal pages',
      requestBody: { schema: legalDocumentDomainCreateSchema },
      responses: [
        { status: 201, description: 'Binding created', schema: z.object({ id: z.string().uuid(), hostname: z.string() }) },
        { status: 403, description: 'Forbidden (operator instance scope required)', schema: contentErrorSchema },
        { status: 409, description: 'Duplicate hostname', schema: contentErrorSchema },
        { status: 422, description: 'Invalid or platform hostname', schema: contentErrorSchema },
      ],
    },
    PUT: {
      summary: 'Update a hostname binding',
      requestBody: { schema: legalDocumentDomainUpdateSchema },
      responses: [
        { status: 200, description: 'Binding updated', schema: contentOkSchema },
        { status: 403, description: 'Forbidden', schema: contentErrorSchema },
        { status: 409, description: 'Duplicate hostname or optimistic lock conflict', schema: contentErrorSchema },
        { status: 422, description: 'Invalid or platform hostname', schema: contentErrorSchema },
      ],
    },
    DELETE: {
      summary: 'Remove a hostname binding',
      responses: [
        { status: 200, description: 'Binding removed', schema: contentOkSchema },
        { status: 403, description: 'Forbidden', schema: contentErrorSchema },
        { status: 404, description: 'Not found', schema: contentErrorSchema },
      ],
    },
  },
}
