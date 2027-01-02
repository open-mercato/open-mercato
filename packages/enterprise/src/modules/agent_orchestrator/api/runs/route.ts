import { z } from 'zod'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { AgentRun } from '../../data/entities'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  LOW_CONFIDENCE_REVIEW_THRESHOLD,
  loadRunReviewStatusMap,
} from '../../lib/guardrails/integrity/reviewAcknowledgement'
import { loadChildRunCountMap } from '../../lib/trace/runHierarchy'
import {
  readListRows,
  redactRunRows,
  rejectRunContentFilters,
  resolveRunContentCacheScope,
} from '../../lib/access/runContentList'
import { contentRedactedSchema } from '../../lib/access/runContentRedaction'
import {
  runIdPrefixRange,
  runIntegrityOutcomeSchema,
  runListQuerySchema,
  runReviewDispositionSchema,
  runSourceSchema,
} from '../../data/validators'
import {
  createAgentOrchestratorCrudOpenApi,
  createPagedListResponseSchema,
} from '../openapi'

const ENTITY_TYPE = 'agent_orchestrator:agent_run'

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['agent_orchestrator.trace.view'] },
}

export const metadata = routeMetadata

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
    joins: [{
      alias: 'run_reviews',
      table: 'agent_run_reviews',
      from: { field: 'id' },
      to: { field: 'agent_run_id' },
    }],
    entityId: ENTITY_TYPE,
    cacheScope: (_query, ctx) => resolveRunContentCacheScope(ctx),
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
      'parent_run_id',
      'workflow_instance_id',
      'proposal_id',
      'invoker_kind',
      'invoker_user_id',
      'invoker_api_key_id',
      'principal_id',
      'entry_point',
      'channel',
      'correlation_id',
      'definition_hash',
      'capture_level',
      'integrity_outcome',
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
    buildFilters: async (query) => {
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
      const andClauses: Array<Record<string, unknown>> = []
      if (query.parentRunId && query.topLevelOnly === true) {
        andClauses.push(
          { parent_run_id: { $eq: query.parentRunId } },
          { parent_run_id: { $eq: null } },
        )
      } else if (query.parentRunId) {
        filters.parent_run_id = { $eq: query.parentRunId }
      } else if (query.topLevelOnly === true) {
        filters.parent_run_id = { $eq: null }
      }
      if (query.flagged) filters.flagged_at = { $ne: null }
      if (query.entryPoint) filters.entry_point = { $eq: query.entryPoint }
      if (query.correlationId) filters.correlation_id = { $eq: query.correlationId }
      if (query.invokerUserId) filters.invoker_user_id = { $eq: query.invokerUserId }
      if (query.integrityOutcome) filters.integrity_outcome = { $eq: query.integrityOutcome }
      const createdAtRange: Record<string, string> = {}
      if (query.window && WINDOW_MS[query.window]) {
        createdAtRange.$gte = new Date(Date.now() - WINDOW_MS[query.window]).toISOString()
      }
      if (query.createdBefore) createdAtRange.$lt = new Date(query.createdBefore).toISOString()
      if (Object.keys(createdAtRange).length > 0) filters.created_at = createdAtRange
      if (query.filter === 'eval-fail') filters.eval_passed = { $eq: false }
      else if (query.filter === 'low-confidence') filters.confidence = { $lt: LOW_CONFIDENCE_REVIEW_THRESHOLD }
      const isReviewQueue = query.filter === 'needs-review' || query.filter === 'not-applicable'
      if (isReviewQueue && query.includeReviewed !== true) filters['run_reviews.id'] = { $exists: false }
      if (query.filter === 'needs-review') {
        // The traces-list union facet: failed eval OR low confidence OR an
        // integrity rule that asked for a human (run-level `needs_review`).
        filters.$or = [
          { eval_passed: { $eq: false } },
          { confidence: { $lt: LOW_CONFIDENCE_REVIEW_THRESHOLD } },
          { integrity_outcome: { $eq: 'needs_review' } },
        ]
      } else if (query.filter === 'not-applicable') {
        // Runs whose integrity outcome is not-applicable (an abstention), for
        // sampling abstentions without notifications. ANDed with any other filter.
        andClauses.push({ integrity_outcome: { $eq: 'not_applicable' } })
      }
      if (andClauses.length > 0) {
        filters.$and = andClauses
      }
      return filters
    },
  },
  hooks: {
    beforeList: (query) => rejectRunContentFilters('run', query),
    afterList: async (payload, ctx) => {
      const tenantId = ctx.auth?.tenantId ?? null
      const items = readListRows(payload)
      await redactRunRows(ctx, items)
      if (!tenantId || items.length === 0) return
      const runIds = items
        .map((item) => (typeof item.id === 'string' ? item.id : null))
        .filter((id): id is string => Boolean(id))
      if (runIds.length === 0) return
      // Fork isolates the batch Kysely reads from any CRUD-route EM state.
      const em = (ctx.container.resolve('em') as EntityManager).fork()
      const lookupScope = { tenantId, organizationIds: ctx.organizationIds ?? null }
      const [reviewMap, childCountMap] = await Promise.all([
        loadRunReviewStatusMap(em, lookupScope, runIds),
        loadChildRunCountMap(em, lookupScope, runIds),
      ])
      for (const item of items) {
        const id = typeof item.id === 'string' ? item.id : null
        item.review = id ? (reviewMap.get(id) ?? null) : null
        item.parentRunId = typeof item.parent_run_id === 'string' ? item.parent_run_id : null
        item.childRunCount = id ? (childCountMap.get(id) ?? 0) : 0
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
  input: z.unknown().nullable().optional(),
  output: z.unknown().nullable().optional(),
  error_message: z.string().nullable().optional(),
  contentRedacted: contentRedactedSchema,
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
  parent_run_id: z.string().uuid().nullable().optional(),
  parentRunId: z.string().uuid().nullable().optional(),
  childRunCount: z.number().int().nonnegative().optional(),
  workflow_instance_id: z.string().uuid().nullable().optional(),
  proposal_id: z.string().uuid().nullable().optional(),
  invoker_kind: z.string().nullable().optional(),
  invoker_user_id: z.string().uuid().nullable().optional(),
  invoker_api_key_id: z.string().uuid().nullable().optional(),
  principal_id: z.string().uuid().nullable().optional(),
  entry_point: z.string().nullable().optional(),
  channel: z.string().nullable().optional(),
  correlation_id: z.string().nullable().optional(),
  definition_hash: z.string().nullable().optional(),
  capture_level: z.string().nullable().optional(),
  integrity_outcome: runIntegrityOutcomeSchema.nullable().optional(),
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
