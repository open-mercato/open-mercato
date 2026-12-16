import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveRequestOrganizationId } from '../../../lib/requestOrganization'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { AgentRun, AgentSpan, AgentToolCall, AgentEvalResult, AgentEvalCase, AgentContextBundle, AgentGuardrailCheck, AgentProposal } from '../../../data/entities'
import { resolveRunOtelLink } from '../../../lib/trace/otel/traceLink'
<<<<<<< HEAD
import { buildIntegritySummary, findRawOutputKey } from '../../../lib/guardrails/integrity/summary'
import { findRunManifestView } from '../../../lib/trace/runManifestView'
import { displayNameOf, loadUserDisplayNames } from '../../../lib/identity/userDisplayNames'
=======
import { buildIntegritySummary } from '../../../lib/guardrails/integrity/summary'
import { displayNameOf, loadUserDisplayNames, resolveUserDisplayNameAccess } from '../../../lib/identity/userDisplayNames'
>>>>>>> 6d17525e81 (fix(security): remediate all 32 canonical security findings across core, enterprise, checkout, events, and CLI (#12644))

/**
 * Full run detail for the trace inspector: the run plus its ordered spans and
 * tool-calls. Org-scoped — a run in another organization returns 404 (never the
 * row), so org B cannot read org A's traces.
 */
export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['agent_orchestrator.trace.view'] },
}

const idSchema = z.string().uuid()

type RouteContext = { params: Promise<{ id: string }> }

const errorSchema = z.object({ error: z.string() })

export async function GET(req: Request, ctx: RouteContext) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { id } = await ctx.params
  const parsedId = idSchema.safeParse(id)
  if (!parsedId.success) return NextResponse.json({ error: 'Run not found' }, { status: 404 })

  const container = await createRequestContainer()
  const organizationId = await resolveRequestOrganizationId({ req, auth, container })
  const scope = { tenantId: auth.tenantId, organizationId: organizationId ?? undefined }
  const decryptionScope = { tenantId: auth.tenantId, organizationId }
  const em = (container.resolve('em') as EntityManager).fork()

  const run = await findOneWithDecryption(
    em,
    AgentRun,
    { id: parsedId.data, ...scope, deletedAt: null },
    undefined,
    decryptionScope,
  )
  if (!run) return NextResponse.json({ error: 'Run not found' }, { status: 404 })

  const [spans, toolCalls, evalResults, contextBundles, guardrailChecks, proposals, goldenCase] = await Promise.all([
    em.find(AgentSpan, { agentRunId: run.id, ...scope }, { orderBy: { sequence: 'asc' } }),
    findWithDecryption(
      em,
      AgentToolCall,
      { agentRunId: run.id, ...scope },
      { orderBy: { createdAt: 'asc' } },
      decryptionScope,
    ),
    // `evidence` is encrypted (output excerpts + judge reasoning).
    findWithDecryption(em, AgentEvalResult, { agentRunId: run.id, ...scope }, { orderBy: { evaluatedAt: 'asc' } }, scope),
    em.find(AgentContextBundle, { agentRunId: run.id, ...scope }, { orderBy: { createdAt: 'desc' }, limit: 1 }),
    em.find(AgentGuardrailCheck, { agentRunId: run.id, ...scope }, { orderBy: { createdAt: 'asc' } }),
    findWithDecryption(
      em,
      AgentProposal,
      { runId: run.id, ...scope, deletedAt: null },
      { orderBy: { createdAt: 'asc' } },
      decryptionScope,
    ),
    // The matched golden case's `expected` powers the trace/playground diff. Only
    // fetched when this run matched one (online golden-match plane). `expected` is encrypted.
    run.goldenCaseId
      ? findOneWithDecryption(em, AgentEvalCase, { id: run.goldenCaseId, ...scope }, undefined, decryptionScope)
      : Promise.resolve(null),
  ])
  const otel = await resolveRunOtelLink({ container, em, run })
<<<<<<< HEAD
  const manifest = findRunManifestView(spans)
  const manifestUserIds = [
    manifest?.['om.invoker']?.userId,
    manifest?.['om.invoker']?.ownerUserId,
    manifest?.['om.principal']?.agentUserId,
    manifest?.['om.principal']?.onBehalfOfUserId,
  ]
  const userNames = await loadUserDisplayNames(em, { tenantId: run.tenantId, organizationId: run.organizationId }, [
    ...proposals.map((proposal) => proposal.dispositionBy),
    ...manifestUserIds,
  ])
=======
  const manifestUserIds = [run.invokerUserId, run.invokerOwnerUserId, run.principalUserId, run.onBehalfOfUserId]
  const displayNameAccess = await resolveUserDisplayNameAccess(container, auth, {
    tenantId: auth.tenantId,
    organizationId: run.organizationId ?? null,
  })
  const userNames =
    displayNameAccess.includeUsers || displayNameAccess.includeApiKeys
      ? await loadUserDisplayNames(
          em,
          { tenantId: run.tenantId, organizationId: run.organizationId },
          [...proposals.map((proposal) => proposal.dispositionByUserId), ...manifestUserIds, review?.reviewedBy],
          displayNameAccess,
        )
      : {}
>>>>>>> 6d17525e81 (fix(security): remediate all 32 canonical security findings across core, enterprise, checkout, events, and CLI (#12644))
  const manifestUserNames = Object.fromEntries(
    manifestUserIds.flatMap((userId) => {
      const name = displayNameOf(userNames, userId)
      return userId && name ? [[userId, name]] : []
    }),
  )

  return NextResponse.json({
    run,
    spans,
    toolCalls,
    evalResults,
    contextBundle: contextBundles[0] ?? null,
    guardrailChecks,
    integrity: buildIntegritySummary(guardrailChecks),
    rawOutputKey: findRawOutputKey(guardrailChecks),
    proposals: proposals.map((proposal) => ({
      ...proposal,
      dispositionByName: displayNameOf(userNames, proposal.dispositionBy),
    })),
    manifestUserNames,
    goldenCase: goldenCase ? { id: goldenCase.id, expected: goldenCase.expected ?? null } : null,
    otel,
  })
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Agent Orchestrator',
  summary: 'Get agent run trace detail',
  methods: {
    GET: {
      summary: 'Get a full agent run with its spans and tool calls',
      description:
        'Returns the run plus its ordered spans, tool-calls, eval results, the assembled context bundle (TDCR), guardrail check verdicts, `integrity` (the output-integrity summary derived from those checks — `outcome` plus one `{ ruleId, kind, result, dropped, repaired }` entry per integrity rule — or null when the run recorded no integrity rule check), `rawOutputKey` (the artifact key of the pre-repair model output, fetchable via GET /runs/{id}/artifact?kind=raw_output, or null when integrity left the output unchanged; never inline content), its proposals (decrypted payloads carrying the persisted rationale, each with `dispositionByName` — the display name of the user in `dispositionBy`, or null for a non-user marker such as `rule:threshold` or an unresolvable id), `manifestUserNames` (display names keyed by the user ids the run.manifest span records as invoker / owner / principal users; ids without a resolvable name are absent), and `otel` — the exported OTel trace id and its tracing-backend link, or null unless the deployment and the tenant export traces and a trace URL template is configured — for the trace inspector. Org-scoped; gated by agent_orchestrator.trace.view.',
      responses: [{ status: 200, description: 'Run trace detail' }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Missing agent_orchestrator.trace.view', schema: errorSchema },
        { status: 404, description: 'Unknown run id', schema: errorSchema },
      ],
    },
  },
}
