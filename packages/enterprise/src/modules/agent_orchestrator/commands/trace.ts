import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { traceIngestSchema } from '../data/validators'
import { assertTraceIngestOrganization, assertTraceIngestRun } from '../lib/trace/ingestScope'
import { getTraceIngestAuthority } from '../lib/trace/ingestAuthority'
import { ingestTrace, type IngestTraceResult } from '../lib/trace/traceIngestionService'
import { createArtifactResultOffloader } from '../lib/trace/artifactStore'
import { resolveIngestContentCapture } from '../lib/trace/ingestContentCapture'
import { evaluateRun } from '../lib/eval/evalRuntimeService'
import { resolveJudgeSampleRate, shouldSampleForJudge } from '../lib/eval/sampling'
import { AgentEvalAssertion, AgentRun } from '../data/entities'
import { AGENT_ORCHESTRATOR_LLM_JUDGE_QUEUE, getAgentOrchestratorQueue } from '../lib/queue'
import { emitAgentOrchestratorEvent } from '../events'
import { invalidateAgentRunCache } from '../lib/crudCache'
import { createCostCurrencyResolver } from '../lib/pricing/costMoney'

const logger = createLogger('agent_orchestrator').child({ command: 'trace' })

const ingestTraceCommandSchema = z.object({
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid(),
  payload: traceIngestSchema,
})
export type IngestTraceCommandInput = z.infer<typeof ingestTraceCommandSchema>

/**
 * Audited write path for trace ingestion. The HMAC route resolves the verified
 * tenant/org scope and hands the parsed payload here. The command checks
 * organization ownership and validates the selected run before the service
 * upserts it, appends child traces, and emits `run.ingested`.
 */
const ingestTraceCommand: CommandHandler<IngestTraceCommandInput, IngestTraceResult> = {
  id: 'agent_orchestrator.trace.ingest',
  async execute(rawInput, ctx) {
    const input = ingestTraceCommandSchema.parse(rawInput)
    const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
    const authority = getTraceIngestAuthority(ctx)
    if (authority && (authority.tenantId !== scope.tenantId || authority.organizationId !== scope.organizationId)) {
      throw new CrudHttpError(401, { error: 'Trace ingest verification failed' })
    }
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    await assertTraceIngestOrganization(em, scope)
    const result = await ingestTrace(em, scope, input.payload, {
      assertRunScope: (run) => assertTraceIngestRun(
        em, ctx.container, scope, input.payload, run, authority?.source === 'opencode' ? authority.runId : undefined,
      ),
      offloadArtifactResult: createArtifactResultOffloader(ctx.container, scope),
      resolveCostCurrency: createCostCurrencyResolver(ctx.container),
      ...(await resolveIngestContentCapture(ctx.container, scope, input.payload)),
    })
    // The ingest rewrites run status, usage and cost — everything the cached
    // runs list shows — so its tags have to go with it.
    await invalidateAgentRunCache(
      ctx.container,
      { id: result.runId, tenantId: scope.tenantId, organizationId: scope.organizationId },
      'agent_orchestrator.trace.ingest',
    )

    // Inline deterministic evaluation (gate tier). Reuses the same EM; `warn`
    // results never block, a failing `gate` marks the run evalPassed = false.
    const evalResult = await evaluateRun(em, scope, result.runId)

    // Additive (process projection spec): make run-cost rollups joinable to a
    // process. The upserted run row is the source; payload-carried workflowInstanceId
    // (when the trace POST includes one) was already stamped by ingestTrace.
    const ingestedRun = await em.findOne(
      AgentRun,
      { id: result.runId, ...scope },
      { fields: ['id', 'workflowInstanceId'] },
    )

    await emitAgentOrchestratorEvent(
      'agent_orchestrator.run.ingested',
      {
        id: result.runId,
        agentId: input.payload.agentId,
        runtime: input.payload.runtime,
        workflowInstanceId: ingestedRun?.workflowInstanceId ?? null,
        created: result.created,
        spansAppended: result.spansAppended,
        toolCallsAppended: result.toolCallsAppended,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
      },
      { persistent: true },
    )

    // `scored`, not `evaluated`: the latter now counts SKIPPED assertions too, so
    // gating on it would announce an evaluation of a run where nothing was measured.
    if (evalResult.scored > 0) {
      await emitAgentOrchestratorEvent(
        'agent_orchestrator.run.evaluated',
        {
          id: result.runId,
          agentId: input.payload.agentId,
          evaluated: evalResult.evaluated,
          evalPassed: evalResult.evalPassed,
          evalScore: evalResult.evalScore,
          tenantId: input.tenantId,
          organizationId: input.organizationId,
        },
        { persistent: true, ...organizationEventScope(input) },
      )
    }

    // Sampled async llm_judge tier (warn-only). Enqueue only when the agent has
    // enabled llm_judge assertions and this run falls in the sample. Best-effort:
    // a queue failure must not fail ingestion.
    try {
      const judgeAssertions = await em.count(AgentEvalAssertion, {
        ...scope,
        type: 'llm_judge',
        enabled: true,
        deletedAt: null,
        appliesTo: { $in: [input.payload.agentId, '*'] },
      })
      if (judgeAssertions > 0 && shouldSampleForJudge(result.runId, resolveJudgeSampleRate())) {
        await getAgentOrchestratorQueue(AGENT_ORCHESTRATOR_LLM_JUDGE_QUEUE).enqueue({ runId: result.runId, scope })
      }
    } catch (error) {
      logger.warn('failed to enqueue llm_judge job', {
        error: error instanceof Error ? error.message : String(error),
      })
    }

    return result
  },
  buildLog({ ctx, result }) {
    const authority = getTraceIngestAuthority(ctx)
    if (authority?.source !== 'webhook') return
    return {
      replayable: false,
      tenantId: authority.tenantId,
      organizationId: authority.organizationId,
      actorUserId: 'system:trace-ingest-webhook',
      resourceKind: 'agent_orchestrator:agent_run',
      resourceId: result.runId,
      context: { source: 'api' },
    }
  },
}

registerCommand(ingestTraceCommand)
