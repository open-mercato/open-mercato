import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { legalDocumentPublishSchema } from '../../../../data/validators'
import { resolveContentActorScope } from '../../../../lib/scope'
import { createLegalDocumentService, type LegalDocumentService } from '../../../../lib/service'
import { tryResolve } from '../../../../lib/tryResolve'
import { contentErrorSchema } from '../../../openapi'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['content.legal_documents.manage'] },
}

const uuidSchema = z.string().uuid()

export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> | { id: string } },
) {
  const auth = await getAuthFromRequest(req)
  if (!auth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const resolvedParams = await context.params
  const idCheck = uuidSchema.safeParse(resolvedParams?.id)
  if (!idCheck.success) {
    return NextResponse.json({ error: 'Invalid legal document id' }, { status: 400 })
  }
  const id = idCheck.data

  let rawBody: unknown = {}
  const contentLength = req.headers.get('content-length')
  const hasJsonContentType = (req.headers.get('content-type') ?? '').toLowerCase().includes('application/json')
  if (hasJsonContentType || (contentLength && contentLength !== '0')) {
    try {
      const text = await req.text()
      if (text.trim().length > 0) {
        rawBody = JSON.parse(text)
      }
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
    }
  }

  const parsed = legalDocumentPublishSchema.safeParse(rawBody)
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Validation failed', details: parsed.error.flatten() },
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
      return NextResponse.json(err.body, { status: err.status })
    }
    throw err
  }

  const guardResult = await runRouteMutationGuards({
    container,
    req,
    auth: {
      userId: auth.sub,
      tenantId: scope.tenantId ?? '__instance__',
      organizationId: auth.orgId ?? null,
    },
    input: {
      resourceKind: 'content.legal_document',
      resourceId: id,
      operation: 'update',
      mutationPayload: parsed.data as Record<string, unknown>,
    },
  })
  if (!guardResult.ok) {
    return guardResult.response
  }

  const effectivePayload = guardResult.modifiedPayload
    ? legalDocumentPublishSchema.safeParse(guardResult.modifiedPayload)
    : parsed
  if (!effectivePayload.success) {
    return NextResponse.json(
      { error: 'Validation failed', details: effectivePayload.error.flatten() },
      { status: 400 },
    )
  }

  const expectedUpdatedAt =
    req.headers.get('If-Match') ||
    req.headers.get('x-om-ext-optimistic-lock-expected-updated-at') ||
    effectivePayload.data.expectedUpdatedAt ||
    undefined

  const service =
    tryResolve<LegalDocumentService>(container, 'legalDocumentService') ??
    createLegalDocumentService(container.resolve('em') as EntityManager, container)

  try {
    const published = await service.publish({
      id,
      tenantId: scope.tenantId,
      effectiveAt: effectivePayload.data.effectiveAt ? new Date(effectivePayload.data.effectiveAt) : null,
      expectedUpdatedAt,
      request: req,
    })

    await guardResult.runAfterSuccess(published.id)

    return NextResponse.json({
      ok: true,
      id: published.id,
      kind: published.kind,
      version: published.version,
      status: published.status,
      contentHash: published.contentHash,
      effectiveAt: published.effectiveAt ? published.effectiveAt.toISOString() : null,
      publishedAt: published.publishedAt ? published.publishedAt.toISOString() : null,
      updatedAt: published.updatedAt.toISOString(),
    })
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, { status: err.status })
    }
    throw err
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Content',
  summary: 'Publish a draft legal document',
  methods: {
    POST: {
      summary: 'Publish a draft legal document version',
      description: 'Bakes configured controller-identity tokens into an immutable snapshot, computes the canonical SHA-256 content hash, and emits `content.legal_document.published`. Not undoable.',
      requestBody: { schema: legalDocumentPublishSchema },
      responses: [
        {
          status: 200,
          description: 'Document published',
          schema: z.object({
            ok: z.boolean(),
            id: z.string().uuid(),
            kind: z.string(),
            version: z.number().int(),
            status: z.literal('published'),
            contentHash: z.string().nullable(),
            effectiveAt: z.string().nullable(),
            publishedAt: z.string().nullable(),
            updatedAt: z.string(),
          }),
        },
        { status: 404, description: 'Document not found', schema: contentErrorSchema },
        { status: 409, description: 'Already published or optimistic lock conflict', schema: contentErrorSchema },
        { status: 422, description: 'No locale content', schema: contentErrorSchema },
      ],
    },
  },
}
