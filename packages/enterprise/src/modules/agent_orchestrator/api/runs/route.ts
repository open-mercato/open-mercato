import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { AgentRun } from '../../data/entities'
import {
  findNotApplicableRunIds,
  findReviewRequestedRunIds,
  type ReviewRequestedRunScope,
} from '../../lib/guardrails/integrity/reviewRequestedRuns'
import {
  LOW_CONFIDENCE_REVIEW_THRESHOLD,
  findReviewedRunIds,
  loadRunReviewStatusMap,
} from '../../lib/guardrails/integrity/reviewAcknowledgement'
import { runIdPrefixRange, runListQuerySchema, runReviewDispositionSchema, runSourceSchema } from '../../data/validators'
import {
  createAgentOrchestratorCrudOpenApi,
  createPagedListResponseSchema,
} from '../openapi'

const ENTITY_TYPE = 'agent_orchestrator:agent_run'

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['agent_orchestrator.trace.view'] },
}

export const metadata = routeMetadata

const NO_RUN_ID = '00000000-0000-0000-0000-000000000000'
const WINDOW_MS: Record<string, number> = {
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
  '90d': 90 * 24 * 60 * 60 * 1000,
}

const crud = makeCrudRoute<never, never, z.infer<typeof runListQuerySchema>>({
  metadata: routeMetadata,
  orm: {
    entity: AgentRun,
    idField: 'id',
    orgField: 'organizationId',
    tenantField: 'tenantId',
  },
  indexer: { entityType: ENTITY_TYPE },
  list: {
    schema: runListQuerySchema,
    entityId: ENTITY_TYPE,
    fields: [
      'id',
      'agent_id',
      'source',
      'status',
      'result_kind',
      'agent_type',
      'input',
      'output',
      'error_message',
      'runtime',
      'external_run_id',
      'model',
      'confidence',
      'eval_score',
      'eval_passed',
      'latency_ms',
      'cost_minor',
      'cost_amount',
      'cost_currency_code',
      'pricing_version_id',
      'usage_detail',
      'cost_breakdown',
      'currency',
      'input_tokens',
      'output_tokens',
      'workflow_instance_id',
      'proposal_id',
      'human_confirmed_at',
      'organization_id',
      'tenant_id',
      'created_at',
      'updated_at',
    ],
    sortFieldMap: {
      agentId: 'agent_id',
      status: 'status',
      resultKind: 'result_kind',
      confidence: 'confidence',
      latencyMs: 'latency_ms',
      costMinor: 'cost_minor',
      costAmount: 'cost_amount',
      evalScore: 'eval_score',
      createdAt: 'created_at',
      updatedAt: 'updated_at',
    },
    defaultSort: { field: 'created_at', dir: 'desc' },
    buildFilters: async (query, ctx) => {
      const filters: Record<string, unknown> = {}
      // Prefix search uses UUID ordering, which matches the hexadecimal prefix range.
      const idRange = !query.id && query.idPrefix ? runIdPrefixRange(query.idPrefix) : undefined
      if (query.id) filters.id = { $eq: query.id }
      else if (idRange) filters.id = { $gte: idRange.from, $lte: idRange.to }
      if (query.agentId) filters.agent_id = { $eq: query.agentId }
      if (query.source) filters.source = { $eq: query.source }
      if (query.status) filters.status = { $eq: query.status }
      if (query.resultKind) filters.result_kind = { $eq: query.resultKind }
      // The DECLARED type, filterable independently of `resultKind`: the two describe
      // different facts and a run may legitimately disagree with its agent's declaration.
      if (query.agentType) filters.agent_type = { $eq: query.agentType }
      if (query.workflowInstanceId) filters.workflow_instance_id = { $eq: query.workflowInstanceId }
      if (query.flagged) filters.flagged_at = { $ne: null }
      const createdAtRange: Record<string, string> = {}
      if (query.window && WINDOW_MS[query.window]) {
        createdAtRange.$gte = new Date(Date.now() - WINDOW_MS[query.window]).toISOString()
      }
      if (query.createdBefore) createdAtRange.$lt = new Date(query.createdBefore).toISOString()
      if (Object.keys(createdAtRange).length > 0) filters.created_at = createdAtRange
      // 'overridden' joins on AgentCorrection, which lands in PR2; until then only
      // the self-contained facets are honored.
      if (query.filter === 'eval-fail') filters.eval_passed = { $eq: false }
      else if (query.filter === 'low-confidence') filters.confidence = { $lt: LOW_CONFIDENCE_REVIEW_THRESHOLD }
      const includeReviewed = query.includeReviewed === true
      const facetRunScope = (): ReviewRequestedRunScope => ({
        tenantId: ctx?.auth?.tenantId,
        organizationIds: ctx?.organizationIds ?? null,
        createdAfter: createdAtRange.$gte ? new Date(createdAtRange.$gte) : null,
        createdBefore: createdAtRange.$lt ? new Date(createdAtRange.$lt) : null,
        agentId: query.agentId ?? null,
        source: query.source ?? null,
        status: query.status ?? null,
        resultKind: query.resultKind ?? null,
        agentType: query.agentType ?? null,
        flagged: query.flagged ?? null,
        includeReviewed,
        runId: query.id,
        runIdRange: idRange ?? undefined,
      })
      if (query.filter === 'needs-review') {
        // The traces-list union facet: failed eval OR low confidence OR an
        // integrity rule that asked for a human (`abstain_or_review` warn).
        // Already-reviewed runs are hidden by default unless `includeReviewed=true`.
        const em = ctx ? (ctx.container.resolve('em') as EntityManager).fork() : null
        const scope = facetRunScope()
        const [reviewRequestedRunIds, reviewedRunIds] = em
          ? await Promise.all([
              findReviewRequestedRunIds(em, scope),
              includeReviewed ? Promise.resolve<string[]>([]) : findReviewedRunIds(em, scope),
            ])
          : [[], []]
        filters.$or = [
          { eval_passed: { $eq: false } },
          { confidence: { $lt: LOW_CONFIDENCE_REVIEW_THRESHOLD } },
          ...(reviewRequestedRunIds.length > 0 ? [{ id: { $in: reviewRequestedRunIds } }] : []),
        ]
        if (!includeReviewed && reviewedRunIds.length > 0) {
          filters.$and = [{ id: { $nin: reviewedRunIds } }]
        }
      } else if (query.filter === 'not-applicable') {
        // Runs whose `abstain_or_review` rule recorded a not-applicable outcome,
        // for sampling abstentions without notifications. ANDed with any id
        // filter above; no match yields an id no run can have.
        const notApplicableRunIds = ctx
          ? await findNotApplicableRunIds((ctx.container.resolve('em') as EntityManager).fork(), facetRunScope())
          : []
        filters.$and = [
          notApplicableRunIds.length > 0 ? { id: { $in: notApplicableRunIds } } : { id: { $eq: NO_RUN_ID } },
        ]
      }
      return filters
    },
  },
  hooks: {
    afterList: async (payload, ctx) => {
      const tenantId = ctx.auth?.tenantId ?? null
      const items = Array.isArray((payload as { items?: unknown }).items)
        ? (payload as { items: Array<Record<string, unknown>> }).items
        : []
      if (!tenantId || items.length === 0) return
      const runIds = items
        .map((item) => (typeof item.id === 'string' ? item.id : null))
        .filter((id): id is string => Boolean(id))
      if (runIds.length === 0) return
      // Fork isolates the batch Kysely read from any CRUD-route EM state.
      const em = (ctx.container.resolve('em') as EntityManager).fork()
      const reviewMap = await loadRunReviewStatusMap(
        em,
        { tenantId, organizationIds: ctx.organizationIds ?? null },
        runIds,
      )
      for (const item of items) {
        const id = typeof item.id === 'string' ? item.id : null
        item.review = id ? (reviewMap.get(id) ?? null) : null
      }
    },
  },
})

export const GET = crud.GET

const runListItemSchema = z.object({
  id: z.string().uuid(),
  agent_id: z.string(),
  source: runSourceSchema.nullable().optional(),
  status: z.string().nullable().optional(),
  result_kind: z.string().nullable().optional(),
  error_message: z.string().nullable().optional(),
  runtime: z.string().nullable().optional(),
  external_run_id: z.string().nullable().optional(),
  model: z.string().nullable().optional(),
  confidence: z.number().nullable().optional(),
  eval_score: z.number().nullable().optional(),
  eval_passed: z.boolean().nullable().optional(),
  latency_ms: z.number().nullable().optional(),
  cost_minor: z.number().nullable().optional(),
  cost_amount: z.string().nullable().optional(),
  cost_currency_code: z.string().nullable().optional(),
  pricing_version_id: z.string().nullable().optional(),
  usage_detail: z.record(z.string(), z.unknown()).nullable().optional(),
  cost_breakdown: z.record(z.string(), z.unknown()).nullable().optional(),
  currency: z.string().nullable().optional(),
  input_tokens: z.number().nullable().optional(),
  output_tokens: z.number().nullable().optional(),
  workflow_instance_id: z.string().uuid().nullable().optional(),
  proposal_id: z.string().uuid().nullable().optional(),
  human_confirmed_at: z.string().nullable().optional(),
  review: z
    .object({
      disposition: runReviewDispositionSchema,
      reviewedByUserId: z.string().uuid(),
      reviewedAt: z.string(),
    })
    .nullable()
    .optional(),
  organization_id: z.string().uuid().nullable().optional(),
  tenant_id: z.string().uuid().nullable().optional(),
  created_at: z.string().nullable().optional(),
  updated_at: z.string().nullable().optional(),
})

export const openApi = createAgentOrchestratorCrudOpenApi({
  resourceName: 'Run',
  pluralName: 'Runs',
  querySchema: runListQuerySchema,
  listResponseSchema: createPagedListResponseSchema(runListItemSchema),
})
