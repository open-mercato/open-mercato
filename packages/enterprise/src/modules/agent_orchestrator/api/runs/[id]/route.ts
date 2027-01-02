import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import { organizationScopeRequiredResponse } from '@open-mercato/shared/lib/auth/organizationScope'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import type { AttachmentService } from '@open-mercato/core/modules/attachments'
import { resolveRequestOrganizationId } from '../../../lib/requestOrganization'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { AgentRun, AgentRunReview, AgentSpan, AgentToolCall, AgentEvalResult, AgentEvalCase, AgentContextBundle, AgentGuardrailCheck, AgentProposal, type PersistedRunInputAttachment } from '../../../data/entities'
import { resolveRunOtelLink } from '../../../lib/trace/otel/traceLink'
import { loadRunHierarchy } from '../../../lib/trace/runHierarchy'
import { OM_LLM_ATTRIBUTES } from '../../../lib/trace/genAiAttributes'
import { buildIntegritySummary } from '../../../lib/guardrails/integrity/summary'
import { displayNameOf, loadUserDisplayNames, resolveUserDisplayNameAccess } from '../../../lib/identity/userDisplayNames'
import { loadInvokerAcl } from '../../../lib/access/agentInvokeAccess'
import { invokerFromAuth } from '../../../lib/access/invokeDenial'
import { resolveVerifiedApiKeySessionUserId } from '../../../lib/runtime/nativeAttachmentResolver'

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

const logger = createLogger('agent_orchestrator').child({ component: 'run-detail-route' })

async function filterRunInputAttachmentsForViewer(params: {
  container: Awaited<ReturnType<typeof createRequestContainer>>
  auth: NonNullable<AuthContext>
  run: Pick<AgentRun, 'id' | 'tenantId' | 'organizationId' | 'inputAttachments'>
}): Promise<PersistedRunInputAttachment[] | null> {
  const { container, auth, run } = params
  if (!Array.isArray(run.inputAttachments)) {
    return run.inputAttachments ?? null
  }
  if (run.inputAttachments.length === 0) {
    return []
  }
  if (!run.tenantId || !run.organizationId) {
    return []
  }

  try {
    const viewerInvoker = invokerFromAuth(auth)
    const viewerAcl = await loadInvokerAcl(container, viewerInvoker, {
      tenantId: run.tenantId,
      organizationId: run.organizationId,
    })
    if (
      !authorizeFeatures(['attachments.view'], {
        grantedFeatures: viewerAcl.features,
        unrestricted: viewerAcl.isSuperAdmin,
      })
    ) {
      return []
    }

    let attachmentService: AttachmentService | null = null
    try {
      attachmentService = container.resolve<AttachmentService>('attachmentService')
    } catch {
      attachmentService = null
    }
    if (!attachmentService || typeof attachmentService.describeManyAuthorized !== 'function') {
      return []
    }

    let viewerAuth: NonNullable<AuthContext>
    if (auth.isApiKey === true) {
      const keyId =
        typeof auth.keyId === 'string' && auth.keyId.length > 0
          ? auth.keyId
          : auth.sub.startsWith('api_key:')
            ? auth.sub.slice('api_key:'.length)
            : ''
      if (!keyId) return []
      const verifiedSessionUserId = await resolveVerifiedApiKeySessionUserId(
        container,
        keyId,
        run.tenantId,
        run.organizationId,
      )
      const { userId: _discardUnverifiedUserId, ...restAuth } = auth
      viewerAuth = {
        ...restAuth,
        sub: `api_key:${keyId}`,
        isApiKey: true,
        keyId,
        ...(verifiedSessionUserId ? { userId: verifiedSessionUserId } : {}),
        tenantId: run.tenantId,
        orgId: run.organizationId,
      }
    } else {
      const userId = typeof auth.userId === 'string' && auth.userId.length > 0 ? auth.userId : auth.sub
      viewerAuth = {
        ...auth,
        sub: userId,
        userId,
        tenantId: run.tenantId,
        orgId: run.organizationId,
      }
    }

    const authorized = await attachmentService.describeManyAuthorized({
      attachmentIds: run.inputAttachments.map((entry) => entry.attachmentId),
      auth: viewerAuth,
      requirePrivateReadFeature: true,
      onDenied: 'omit',
    })
    const allowedIds = new Set(authorized.map((item) => item.id))
    return run.inputAttachments.filter((entry) => allowedIds.has(entry.attachmentId))
  } catch (err) {
    logger.warn('Failed to filter run inputAttachments for viewer; returning empty list', {
      runId: run.id,
      error: err instanceof Error ? err.message : String(err),
    })
    try {
      getTelemetryRuntime()?.reportError(err, {
        module: 'agent_orchestrator',
        code: 'agent_orchestrator.run_detail_attachments_filter_failed',
        attributes: { runId: run.id },
      })
    } catch {
      // Telemetry reporting must not break fail-closed run detail responses.
    }
    return []
  }
}

function filterSpanAttachmentDigestsForViewer(
  spans: AgentSpan[],
  runInputAttachments: PersistedRunInputAttachment[] | null | undefined,
  filteredInputAttachments: PersistedRunInputAttachment[] | null,
): AgentSpan[] {
  if (!Array.isArray(runInputAttachments)) {
    return spans
  }
  const allowedDigests = new Set(
    (filteredInputAttachments ?? [])
      .map((entry) => entry.sha256)
      .filter((digest): digest is string => typeof digest === 'string' && digest.length > 0),
  )
  const digestsKey = OM_LLM_ATTRIBUTES.inputAttachmentsDigests
  return spans.map((span) => {
    const attrs = span.attributes
    if (!attrs || typeof attrs !== 'object' || !(digestsKey in attrs)) {
      return span
    }
    const rawDigests = (attrs as Record<string, unknown>)[digestsKey]
    if (!Array.isArray(rawDigests)) {
      return span
    }
    const allowed = rawDigests.filter(
      (digest): digest is string => typeof digest === 'string' && allowedDigests.has(digest),
    )
    const nextAttrs: Record<string, unknown> = { ...(attrs as Record<string, unknown>) }
    if (allowed.length > 0) {
      nextAttrs[digestsKey] = allowed
    } else {
      delete nextAttrs[digestsKey]
    }
    return { ...span, attributes: nextAttrs } as AgentSpan
  })
}

export async function GET(req: Request, ctx: RouteContext) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { id } = await ctx.params
  const parsedId = idSchema.safeParse(id)
  if (!parsedId.success) return NextResponse.json({ error: 'Run not found' }, { status: 404 })

  const container = await createRequestContainer()
  const organizationId = await resolveRequestOrganizationId({ req, auth, container })
  if (!organizationId && !isSuperAdminAuth(auth)) {
    return organizationScopeRequiredResponse()
  }
  const scope = organizationId
    ? { tenantId: auth.tenantId, organizationId }
    : { tenantId: auth.tenantId }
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

  const [spans, toolCalls, evalResults, contextBundles, guardrailChecks, proposals, goldenCase, review, hierarchy] = await Promise.all([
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
    findOneWithDecryption(
      em,
      AgentRunReview,
      { agentRunId: run.id, ...scope },
      undefined,
      decryptionScope,
    ),
    loadRunHierarchy(em, run),
  ])
  const otel = await resolveRunOtelLink({ container, em, run })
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
  const manifestUserNames = Object.fromEntries(
    manifestUserIds.flatMap((userId) => {
      const name = displayNameOf(userNames, userId)
      return userId && name ? [[userId, name]] : []
    }),
  )

  const filteredInputAttachments = await filterRunInputAttachmentsForViewer({
    container,
    auth,
    run,
  })
  const filteredSpans = filterSpanAttachmentDigestsForViewer(spans, run.inputAttachments, filteredInputAttachments)
  const serializedRun = {
    ...run,
    inputAttachments: filteredInputAttachments,
  }

  return NextResponse.json({
    run: serializedRun,
    spans: filteredSpans,
    toolCalls,
    evalResults,
    contextBundle: contextBundles[0] ?? null,
    guardrailChecks,
    integrity: buildIntegritySummary(guardrailChecks),
    rawOutputKey: run.rawOutputKey ?? null,
    review:
      review && review.agentRunId && review.disposition && review.reviewedBy
        ? {
            id: review.id,
            agentRunId: review.agentRunId,
            disposition: review.disposition,
            note: review.note ?? null,
            reviewedByUserId: review.reviewedBy,
            reviewedByName: displayNameOf(userNames, review.reviewedBy),
            reviewedAt: review.reviewedAt instanceof Date ? review.reviewedAt.toISOString() : String(review.reviewedAt),
          }
        : null,
    proposals: proposals.map((proposal) => ({
      ...proposal,
      dispositionByName: displayNameOf(userNames, proposal.dispositionByUserId),
    })),
    manifestUserNames,
    goldenCase: goldenCase ? { id: goldenCase.id, expected: goldenCase.expected ?? null } : null,
    otel,
    parentRun: hierarchy.parentRun,
    childRuns: hierarchy.childRuns,
    workflowRuns: hierarchy.workflowRuns,
  })
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Agent Orchestrator',
  summary: 'Get agent run trace detail',
  methods: {
    GET: {
      summary: 'Get a full agent run with its spans and tool calls',
      description:
        'Returns the run (with `inputAttachments` live-filtered against the viewer\'s `attachments.view` and per-attachment owner/parent policies, failing closed to `[]` when denied, revoked, deleted, or unavailable; `null` when the run had no attachments) plus its ordered spans, tool-calls, eval results, the assembled context bundle (TDCR), guardrail check verdicts, `integrity` (the output-integrity summary derived from those checks — `outcome` plus one `{ ruleId, kind, result, dropped, repaired }` entry per integrity rule — or null when the run recorded no integrity rule check), `rawOutputKey` (the run\'s `raw_output_key` — the artifact key of the pre-repair model output, fetchable via GET /runs/{id}/artifact?kind=raw_output, or null when integrity left the output unchanged; never inline content), `review` (the persisted human review acknowledgement `{ id, agentRunId, disposition, note, reviewedByUserId, reviewedByName, reviewedAt }` or null when unreviewed), its proposals (decrypted payloads carrying the persisted rationale, each with `dispositionByName` — the display name of the user in `dispositionByUserId`, or null for a rule verdict (`dispositionRule`) or an unresolvable id), `manifestUserNames` (display names keyed by the run\'s `invoker_user_id`, `invoker_owner_user_id`, `principal_user_id` and `on_behalf_of_user_id` columns; ids without a resolvable name are absent), `otel` (the exported OTel trace id and its tracing-backend link, or null unless exported and configured), and run hierarchy summaries (`parentRun` when delegated from a parent run, `childRuns` ordered by start time ascending, and `workflowRuns` for all runs sharing `workflowInstanceId` ordered by start time ascending; all strictly tenant+org-scoped and omitting encrypted payloads) for the trace inspector. Org-scoped; gated by agent_orchestrator.trace.view.',
      responses: [{ status: 200, description: 'Run trace detail' }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Missing agent_orchestrator.trace.view', schema: errorSchema },
        { status: 404, description: 'Unknown run id', schema: errorSchema },
      ],
    },
  },
}
