import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveRequestOrganizationId } from '../../../lib/requestOrganization'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { AgentEvalCase } from '../../../data/entities'
import {
  createRunContentViewer,
  readEvalCaseSourceFacts,
  resolveEvalCaseContentAccess,
} from '../../../lib/access/runContentAccess'
import { contentRedactedSchema, redactRunContent } from '../../../lib/access/runContentRedaction'
import { agentOrchestratorTag } from '../../openapi'

/**
 * The ONLY route that exposes a case's payload.
 *
 * The list route is a deliberate metadata-only projection so it can never leak
 * `input`/`expected` in bulk; those columns are encrypted at rest and are read
 * here through `findOneWithDecryption`, one record at a time, behind
 * `eval.manage`. Without this route the workbench could not show an author what a
 * case actually contains. A case drafted from a run keeps that run's content rule.
 */
export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['agent_orchestrator.eval.manage'] },
}

const errorSchema = z.object({ error: z.string() })

type RouteContext = { params: Promise<{ id: string }> }

export async function GET(req: Request, ctx: RouteContext) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!auth.tenantId) return NextResponse.json({ error: 'Tenant context required' }, { status: 400 })

  const { id } = await ctx.params
  if (!z.string().uuid().safeParse(id).success) {
    return NextResponse.json({ error: 'Invalid eval case id' }, { status: 400 })
  }

  const container = await createRequestContainer()
  const organizationId = await resolveRequestOrganizationId({ req, auth, container })
  if (!organizationId) return NextResponse.json({ error: 'Tenant context required' }, { status: 400 })
  const em = (container.resolve('em') as EntityManager).fork()
  const scope = { tenantId: auth.tenantId, organizationId }

  const evalCase = await findOneWithDecryption(
    em,
    AgentEvalCase,
    { id, ...scope, deletedAt: null },
    undefined,
    scope,
  )
  // Org-scoped 404: a cross-tenant id must not be distinguishable from a missing one.
  if (!evalCase) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  const visibleCases = await resolveEvalCaseContentAccess(
    em,
    createRunContentViewer(container, auth, auth.tenantId),
    [readEvalCaseSourceFacts(evalCase)],
  )

  const body = {
    id: evalCase.id,
    name: evalCase.name ?? null,
    status: evalCase.status,
    source_type: evalCase.sourceType,
    source_id: evalCase.sourceId ?? null,
    external_key: evalCase.externalKey ?? null,
    agent_definition_id: evalCase.agentDefinitionId,
    process_type: evalCase.processType ?? null,
    input: evalCase.input ?? null,
    expected: evalCase.expected ?? null,
    assertions: evalCase.assertions ?? null,
    mocks: evalCase.mocks ?? null,
    mock_count: evalCase.mockCount,
    approved_by_user_id: evalCase.approvedByUserId ?? null,
    created_at: evalCase.createdAt.toISOString(),
    updated_at: evalCase.updatedAt.toISOString(),
  }
  return NextResponse.json(redactRunContent('evalCase', body, visibleCases.has(evalCase.id)))
}

const responseSchema = z
  .object({
    id: z.string().uuid(),
    input: z.unknown().nullable(),
    expected: z.unknown().nullable(),
    assertions: z.unknown().nullable(),
    mocks: z.unknown().nullable(),
    contentRedacted: contentRedactedSchema,
  })
  .passthrough()

export const openApi: OpenApiRouteDoc = {
  tag: agentOrchestratorTag,
  summary: 'Get an eval case with its payload',
  methods: {
    GET: {
      summary: 'Full eval case including the decrypted input, expected value and tool mocks',
      description:
        'The only endpoint that returns a case payload. `input`, `expected` and `mocks` are encrypted at rest and decrypted per record here; the list route projects metadata only and never exposes them. For a case drafted from a run the payload is null and `contentRedacted` is true unless the caller started that run or holds agent_orchestrator.trace.view_content. Returns `updatedAt` for optimistic locking. Cross-tenant ids return 404. Gated by agent_orchestrator.eval.manage.',
      responses: [{ status: 200, description: 'The eval case', schema: responseSchema }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Missing agent_orchestrator.eval.manage', schema: errorSchema },
        { status: 404, description: 'Eval case not found (or cross-tenant)', schema: errorSchema },
      ],
    },
  },
}
