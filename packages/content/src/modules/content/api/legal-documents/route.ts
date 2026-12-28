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
import { LegalDocument } from '../../data/entities'
import {
  legalDocumentCreateSchema,
  legalDocumentUpdateSchema,
} from '../../data/validators'
import { resolveContentActorScope } from '../../lib/scope'
import {
  contentErrorSchema,
  contentOkSchema,
  legalDocumentListResponseSchema,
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
  kind: z.string().trim().min(1).max(64).optional(),
  status: z.enum(['draft', 'published']).optional(),
  search: z.string().trim().max(200).optional(),
  scope: z.enum(['tenant', 'instance']).optional(),
  includeLocales: z.enum(['true', 'false']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
  sortField: z.enum(['kind', 'version', 'status', 'effectiveAt', 'publishedAt', 'updatedAt', 'createdAt']).optional(),
  sortDir: z.enum(['asc', 'desc']).optional(),
})

const crud = makeCrudRoute<Record<string, unknown>, Record<string, unknown>, Record<string, unknown>>({
  metadata: routeMetadata,
  orm: {
    entity: LegalDocument,
    idField: 'id',
    orgField: null,
    tenantField: null,
    softDeleteField: 'deletedAt',
  },
  indexer: { entityType: 'content:legal_document' },
  actions: {
    create: {
      commandId: 'content.legal_documents.create',
      schema: rawBodySchema,
      mapInput: ({ raw }) => legalDocumentCreateSchema.parse(raw ?? {}),
      response: ({ result }) => ({
        id: String((result as { id?: string })?.id ?? ''),
        version: (result as { version?: number })?.version ?? null,
      }),
      status: 201,
    },
    update: {
      commandId: 'content.legal_documents.update',
      schema: rawBodySchema,
      mapInput: ({ raw }) => legalDocumentUpdateSchema.parse(raw ?? {}),
      response: () => ({ ok: true }),
    },
    delete: {
      commandId: 'content.legal_documents.delete',
      schema: rawBodySchema,
      mapInput: ({ parsed, ctx }) => {
        const url = ctx.request ? new URL(ctx.request.url) : null
        const id =
          (parsed?.body as Record<string, unknown> | undefined)?.id ??
          parsed?.id ??
          (parsed?.query as Record<string, unknown> | undefined)?.id ??
          url?.searchParams.get('id')
        const scope =
          (parsed?.body as Record<string, unknown> | undefined)?.scope ??
          parsed?.scope ??
          (parsed?.query as Record<string, unknown> | undefined)?.scope ??
          url?.searchParams.get('scope') ??
          undefined
        if (!id || typeof id !== 'string') {
          throw new CrudHttpError(400, { error: 'content.legalDocuments.errors.invalidDocumentId' })
        }
        return { id, ...(scope === 'tenant' || scope === 'instance' ? { scope } : {}) }
      },
      response: () => ({ ok: true }),
    },
  },
})

export const { POST, PUT, DELETE } = crud

function serializeLegalDocument(doc: LegalDocument, includeLocales: boolean) {
  return {
    id: doc.id,
    tenantId: doc.tenantId ?? null,
    organizationId: doc.organizationId ?? null,
    kind: doc.kind,
    version: doc.version,
    status: doc.status,
    contentHash: doc.contentHash ?? null,
    effectiveAt: doc.effectiveAt ? doc.effectiveAt.toISOString() : null,
    publishedAt: doc.publishedAt ? doc.publishedAt.toISOString() : null,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
    ...(includeLocales
      ? {
          locales: doc.locales,
          publishedLocales: doc.status === 'published' ? (doc.publishedLocales ?? doc.locales) : null,
        }
      : {}),
  }
}

export async function GET(req: Request, { auth }: { auth: AuthContext }) {
  if (!auth) {
    return NextResponse.json({ error: await localizedContentError('content.legalDocuments.errors.unauthorized') }, { status: 401 })
  }

  const url = new URL(req.url)
  const parsed = listQuerySchema.safeParse({
    id: url.searchParams.get('id') || undefined,
    kind: url.searchParams.get('kind') || undefined,
    status: url.searchParams.get('status') || undefined,
    search: url.searchParams.get('search') || undefined,
    scope: url.searchParams.get('scope') || undefined,
    includeLocales: url.searchParams.get('includeLocales') || undefined,
    page: url.searchParams.get('page') || undefined,
    pageSize: url.searchParams.get('pageSize') || undefined,
    sortField: url.searchParams.get('sortField') || undefined,
    sortDir: url.searchParams.get('sortDir') || undefined,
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
    scope = await resolveContentActorScope(container, auth, {
      requestedScope: parsed.data.scope ?? null,
    })
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(translateCrudErrorBody(err.body, await resolveContentTranslation()), { status: err.status })
    }
    throw err
  }

  const em = container.resolve<EntityManager>('em')
  const where: FilterQuery<LegalDocument> = {
    tenantId: scope.tenantId,
    deletedAt: null,
    ...(parsed.data.id ? { id: parsed.data.id } : {}),
    ...(parsed.data.kind ? { kind: parsed.data.kind.toLowerCase() } : {}),
    ...(parsed.data.status ? { status: parsed.data.status } : {}),
    ...(parsed.data.search ? { kind: { $ilike: `%${escapeLikePattern(parsed.data.search)}%` } } : {}),
  }

  const sortField = parsed.data.sortField ?? 'updatedAt'
  const sortDir = parsed.data.sortDir ?? 'desc'
  const offset = (parsed.data.page - 1) * parsed.data.pageSize

  const [rows, total] = await em.findAndCount(LegalDocument, where, {
    orderBy: [{ [sortField]: sortDir }, { version: 'desc' }],
    limit: parsed.data.pageSize,
    offset,
  })

  const includeLocales = Boolean(parsed.data.id) || parsed.data.includeLocales === 'true'
  const totalPages = Math.max(1, Math.ceil(total / parsed.data.pageSize))

  return NextResponse.json({
    items: rows.map((row) => serializeLegalDocument(row, includeLocales)),
    total,
    page: parsed.data.page,
    pageSize: parsed.data.pageSize,
    totalPages,
    isInstanceScope: scope.isInstanceScope,
    canManagePublicAccess: scope.canManagePublicAccess,
  })
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Content',
  summary: 'Tenant and instance legal document versions',
  methods: {
    GET: {
      summary: 'List or fetch legal document versions',
      description: 'Returns paginated legal document versions scoped to the caller tenant (or instance scope for superadmins). Detail fetches (`?id=`) include authored and published locale maps.',
      query: listQuerySchema,
      responses: [
        { status: 200, description: 'Legal documents list', schema: legalDocumentListResponseSchema },
        { status: 400, description: 'Invalid query', schema: contentErrorSchema },
        { status: 401, description: 'Unauthorized', schema: contentErrorSchema },
        { status: 403, description: 'Forbidden', schema: contentErrorSchema },
      ],
    },
    POST: {
      summary: 'Create a legal document draft',
      requestBody: { schema: legalDocumentCreateSchema },
      responses: [
        { status: 201, description: 'Draft created', schema: z.object({ id: z.string().uuid(), version: z.number().int().nullable() }) },
        { status: 403, description: 'Forbidden (requires tenant-wide manage access or operator instance scope)', schema: contentErrorSchema },
        { status: 409, description: 'Version conflict', schema: contentErrorSchema },
        { status: 422, description: 'Validation failed', schema: contentErrorSchema },
      ],
    },
    PUT: {
      summary: 'Update a draft legal document',
      requestBody: { schema: legalDocumentUpdateSchema },
      responses: [
        { status: 200, description: 'Draft updated', schema: contentOkSchema },
        { status: 403, description: 'Forbidden (requires tenant-wide manage access or operator instance scope)', schema: contentErrorSchema },
        { status: 404, description: 'Not found', schema: contentErrorSchema },
        { status: 409, description: 'Published document immutable or optimistic lock conflict', schema: contentErrorSchema },
      ],
    },
    DELETE: {
      summary: 'Soft-delete a draft legal document',
      responses: [
        { status: 200, description: 'Draft deleted', schema: contentOkSchema },
        { status: 403, description: 'Forbidden (requires tenant-wide manage access or operator instance scope)', schema: contentErrorSchema },
        { status: 404, description: 'Not found', schema: contentErrorSchema },
        { status: 409, description: 'Published document immutable', schema: contentErrorSchema },
      ],
    },
  },
}
