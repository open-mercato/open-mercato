import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { pricingWatchedModelSchema } from '../../../data/validators'
import { unwatchModel, watchModel } from '../../../lib/pricing/watchedModels'
import { resolveRequestOrganizationId } from '../../../lib/requestOrganization'
import { agentOrchestratorTag } from '../../openapi'

/**
 * The organization's watched models in the price catalog: POST stars a
 * provider/model so the default "Tracked" view keeps it, DELETE removes the star.
 * Both are idempotent.
 */

type HandlerContext = { auth?: AuthContext | null }
export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['agent_orchestrator.pricing.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['agent_orchestrator.pricing.manage'] },
}

const uuidSchema = z.string().uuid()

async function resolveScope(req: Request, handlerCtx: HandlerContext) {
  const auth = handlerCtx.auth ?? null
  if (!auth) return { error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }
  if (!auth.tenantId) return { error: NextResponse.json({ error: 'A tenant scope is required' }, { status: 400 }) }
  const container = await createRequestContainer()
  const organizationId = await resolveRequestOrganizationId({ req, auth, container })
  if (!organizationId) return { error: NextResponse.json({ error: 'An organization scope is required' }, { status: 400 }) }
  const em = (container.resolve('em') as EntityManager).fork()
  const candidate = auth.userId ?? auth.sub
  const userId = uuidSchema.safeParse(candidate).success ? candidate : null
  return { em, userId, scope: { tenantId: auth.tenantId, organizationId } }
}

export async function POST(req: Request, handlerCtx: HandlerContext = {}) {
  const body = pricingWatchedModelSchema.safeParse(await readJsonSafe(req, null))
  if (!body.success) return NextResponse.json({ error: 'Invalid body', details: body.error.issues }, { status: 400 })
  const resolved = await resolveScope(req, handlerCtx)
  if ('error' in resolved) return resolved.error
  await watchModel(resolved.em, resolved.scope, body.data, resolved.userId)
  return NextResponse.json({ ok: true, watched: true })
}

export async function DELETE(req: Request, handlerCtx: HandlerContext = {}) {
  const url = new URL(req.url)
  const query = pricingWatchedModelSchema.safeParse(Object.fromEntries(url.searchParams))
  if (!query.success) return NextResponse.json({ error: 'Invalid query', details: query.error.issues }, { status: 400 })
  const resolved = await resolveScope(req, handlerCtx)
  if ('error' in resolved) return resolved.error
  await unwatchModel(resolved.em, resolved.scope, query.data)
  return NextResponse.json({ ok: true, watched: false })
}

const resultSchema = z.object({ ok: z.boolean(), watched: z.boolean() })
const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: agentOrchestratorTag,
  summary: 'Watched models in the price catalog',
  methods: {
    POST: {
      summary: 'Watch a model',
      description: 'Adds the provider/model to the organization’s watched list, which the Tracked catalog view always shows. Idempotent. Gated by agent_orchestrator.pricing.manage.',
      requestBody: { contentType: 'application/json', schema: pricingWatchedModelSchema },
      responses: [{ status: 200, description: 'Watched', schema: resultSchema }],
      errors: [
        { status: 400, description: 'Invalid body or missing scope', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
      ],
    },
    DELETE: {
      summary: 'Stop watching a model',
      description: 'Removes the provider/model from the organization’s watched list. Idempotent. Gated by agent_orchestrator.pricing.manage.',
      query: pricingWatchedModelSchema,
      responses: [{ status: 200, description: 'No longer watched', schema: resultSchema }],
      errors: [
        { status: 400, description: 'Invalid query or missing scope', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
      ],
    },
  },
}
