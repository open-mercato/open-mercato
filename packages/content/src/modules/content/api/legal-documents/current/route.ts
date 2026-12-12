import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { LEGAL_DOCUMENT_BUILT_IN_KINDS, legalDocumentKindSchema } from '../../../data/validators'
import { createLegalDocumentService, type LegalDocumentService } from '../../../lib/service'
import { tryResolve } from '../../../lib/tryResolve'
import { contentErrorSchema } from '../../openapi'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['content.legal_documents.view'] },
}

const querySchema = z.object({
  kinds: z.string().optional(),
  locale: z.string().trim().min(2).max(16).optional(),
})

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const url = new URL(req.url)
  const parsed = querySchema.safeParse({
    kinds: url.searchParams.get('kinds') || undefined,
    locale: url.searchParams.get('locale') || undefined,
  })
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid query parameters', details: parsed.error.flatten() }, { status: 400 })
  }

  const tenantId = typeof auth.tenantId === 'string' && auth.tenantId.trim().length > 0
    ? auth.tenantId.trim()
    : null

  // Scope-exact rule: never fall back to instance rows and never return built-in samples.
  if (!tenantId) {
    return NextResponse.json({ items: [] })
  }

  const rawKinds = parsed.data.kinds
    ? parsed.data.kinds.split(',').map((k) => k.trim()).filter(Boolean)
    : [...LEGAL_DOCUMENT_BUILT_IN_KINDS]

  const validKinds: string[] = []
  for (const kind of rawKinds) {
    const check = legalDocumentKindSchema.safeParse(kind)
    if (check.success && !validKinds.includes(check.data)) {
      validKinds.push(check.data)
    }
  }

  if (validKinds.length === 0) {
    return NextResponse.json({ items: [] })
  }

  const container = await createRequestContainer()
  const service =
    tryResolve<LegalDocumentService>(container, 'legalDocumentService') ??
    createLegalDocumentService(container.resolve('em') as EntityManager, container)

  const items = []
  for (const kind of validKinds) {
    const resolved = await service.resolveCurrent(kind, { tenantId }, parsed.data.locale ?? null)
    if (resolved) {
      items.push({
        id: resolved.id,
        kind: resolved.kind,
        version: resolved.version,
        effectiveAt: resolved.effectiveAt,
        contentHash: resolved.contentHash,
        locale: resolved.locale,
        title: resolved.title,
        markdown: resolved.markdown,
      })
    }
  }

  return NextResponse.json({ items })
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Content',
  summary: 'Resolve current published tenant legal documents',
  methods: {
    GET: {
      summary: 'Get currently effective published legal documents for caller tenant',
      description: 'Resolves tenant-scoped published documents only. Never inherits instance rows and never returns built-in placeholder samples.',
      query: querySchema,
      responses: [
        {
          status: 200,
          description: 'Resolved documents',
          schema: z.object({
            items: z.array(
              z.object({
                id: z.string().uuid(),
                kind: z.string(),
                version: z.number().int(),
                effectiveAt: z.string(),
                contentHash: z.string(),
                locale: z.string(),
                title: z.string(),
                markdown: z.string(),
              }),
            ),
          }),
        },
        { status: 401, description: 'Unauthorized', schema: contentErrorSchema },
      ],
    },
  },
}
