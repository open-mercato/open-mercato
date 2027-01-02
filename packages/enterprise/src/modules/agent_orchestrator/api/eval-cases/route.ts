import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { AgentEvalCase } from '../../data/entities'
import {
  evalCaseCreateSchema,
  evalCaseListQuerySchema,
  evalCaseSourceTypeSchema,
  evalCaseUpdateSchema,
  type EvalCaseCreateInput,
  type EvalCaseUpdateInput,
} from '../../data/validators'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { canonicalInputKey, canonicalJson } from '../../lib/eval/canonicalInputKey'
import { toStoredCaseMocks } from '../../lib/eval/caseMocks'
import {
  createRunContentViewer,
  readEvalCaseSourceFacts,
  resolveEvalCaseContentAccess,
  RunContentForbiddenError,
} from '../../lib/access/runContentAccess'
import {
  createAgentOrchestratorCrudOpenApi,
  createPagedListResponseSchema,
} from '../openapi'

const ENTITY_TYPE = 'agent_orchestrator:agent_eval_case'

/**
 * Metadata-only projection: the encrypted `input`/`expected` (and `assertions`)
 * columns are deliberately NOT selected, so this route needs no decryption path
 * and can never leak case payloads. Payload access stays with the export route.
 */
export const EVAL_CASE_LIST_FIELDS = [
  'id',
  'name',
  'status',
  'source_type',
  'source_id',
  'external_key',
  'agent_definition_id',
  'process_type',
  'mock_count',
  'created_at',
  'updated_at',
] as const

export function buildEvalCaseListFilters(
  query: z.infer<typeof evalCaseListQuerySchema>,
): Record<string, unknown> {
  const filters: Record<string, unknown> = {}
  if (query.status) filters.status = { $eq: query.status }
  if (query.agentDefinitionId) filters.agent_definition_id = { $eq: query.agentDefinitionId }
  if (query.sourceType) filters.source_type = { $eq: query.sourceType }
  return filters
}

function normalizeEvalCaseName(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * A hand-authored case: `manual`, with no source row to point at. Its golden-match
 * key is computed now, so a live run reproducing the input is recognized from the
 * moment the case exists. Authored cases still start as `draft`.
 */
export function buildManualEvalCase(
  input: EvalCaseCreateInput,
  scope: { tenantId: string; organizationId: string },
) {
  return {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    sourceType: 'manual' as const,
    sourceId: null,
    name: normalizeEvalCaseName(input.name),
    agentDefinitionId: input.agentDefinitionId,
    processType: input.processType ?? null,
    input: input.input ?? null,
    inputKey: canonicalInputKey(input.input ?? {}),
    expected: input.expected ?? null,
    assertions: input.assertions ?? null,
    ...toStoredCaseMocks(input.mocks),
    status: 'draft' as const,
  }
}

/** Applies an edit; a new `input` recomputes the golden-match key in the same write. */
export function applyEvalCaseUpdate(row: AgentEvalCase, input: EvalCaseUpdateInput): void {
  const storedMocks = input.mocks === undefined ? null : toStoredCaseMocks(input.mocks)
  const mocksChanged = storedMocks !== null && canonicalJson(storedMocks.mocks) !== canonicalJson(row.mocks ?? null)
  const contentChanged =
    mocksChanged ||
    (input.agentDefinitionId !== undefined && input.agentDefinitionId !== row.agentDefinitionId) ||
    (input.input !== undefined && JSON.stringify(input.input ?? null) !== JSON.stringify(row.input ?? null)) ||
    (input.expected !== undefined && JSON.stringify(input.expected ?? null) !== JSON.stringify(row.expected ?? null)) ||
    (input.assertions !== undefined && JSON.stringify(input.assertions ?? null) !== JSON.stringify(row.assertions ?? null))

  if (input.name !== undefined) row.name = normalizeEvalCaseName(input.name)
  if (input.agentDefinitionId !== undefined) row.agentDefinitionId = input.agentDefinitionId
  if (input.processType !== undefined) row.processType = input.processType ?? null
  if (input.input !== undefined) {
    row.input = input.input ?? null
    row.inputKey = canonicalInputKey(input.input ?? {})
  }
  if (input.expected !== undefined) row.expected = input.expected ?? null
  if (input.assertions !== undefined) row.assertions = input.assertions ?? null
  if (storedMocks && mocksChanged) {
    row.mocks = storedMocks.mocks
    row.mockCount = storedMocks.mockCount
  }

  // Rewriting what an APPROVED case asserts demotes it back to draft. Without
  // this, someone whose change is failing the gate could edit the blocking
  // case's `expected` to match the new behaviour — the row would stay
  // `approved`, keep the original reviewer's `approvedByUserId`, and remain
  // eligible for the next gate run. Metadata-only edits do not demote.
  if (contentChanged && row.status === 'approved') {
    row.status = 'draft'
    row.approvedByUserId = null
  }
}

/**
 * Editing the payload of a case needs the right to read it: the demotion to
 * `draft` would otherwise tell the editor whether a guessed value equals the
 * hidden one. Names and other metadata stay editable.
 */
export async function assertEvalCasePayloadEditable(
  ctx: CrudCtx,
  evalCase: AgentEvalCase,
  input: EvalCaseUpdateInput,
): Promise<void> {
  const touchesPayload = [input.input, input.expected, input.assertions, input.mocks].some((value) => value !== undefined)
  if (!touchesPayload) return
  const tenantId = ctx.auth?.tenantId
  if (!ctx.auth || !tenantId) throw new RunContentForbiddenError()
  const em = (ctx.container.resolve('em') as EntityManager).fork()
  const visible = await resolveEvalCaseContentAccess(em, createRunContentViewer(ctx.container, ctx.auth, tenantId), [
    readEvalCaseSourceFacts(evalCase),
  ])
  if (!visible.has(evalCase.id)) throw new RunContentForbiddenError()
}

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['agent_orchestrator.eval.manage'] },
  POST: { requireAuth: true, requireFeatures: ['agent_orchestrator.eval.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['agent_orchestrator.eval.manage'] },
}

export const metadata = routeMetadata

const crud = makeCrudRoute<EvalCaseCreateInput, EvalCaseUpdateInput, z.infer<typeof evalCaseListQuerySchema>>({
  metadata: routeMetadata,
  orm: {
    entity: AgentEvalCase,
    idField: 'id',
    orgField: 'organizationId',
    tenantField: 'tenantId',
    softDeleteField: 'deletedAt',
  },
  indexer: { entityType: ENTITY_TYPE },
  list: {
    schema: evalCaseListQuerySchema,
    entityId: ENTITY_TYPE,
    fields: [...EVAL_CASE_LIST_FIELDS],
    sortFieldMap: {
      name: 'name',
      status: 'status',
      agent: 'agent_definition_id',
      sourceType: 'source_type',
      createdAt: 'created_at',
      updatedAt: 'updated_at',
    },
    defaultSort: { field: 'created_at', dir: 'desc' },
    buildFilters: async (query) => buildEvalCaseListFilters(query),
  },
  create: {
    schema: evalCaseCreateSchema,
    mapToEntity: (input, ctx) => {
      const organizationId = ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null
      const tenantId = ctx.auth?.tenantId ?? null
      if (!organizationId || !tenantId) {
        throw new CrudHttpError(400, { error: '[internal] organization and tenant context required' })
      }
      return buildManualEvalCase(input, { tenantId, organizationId })
    },
    response: (entity) => ({ id: String((entity as { id: string }).id) }),
  },
  update: {
    schema: evalCaseUpdateSchema,
    getId: (input) => input.id,
    applyToEntity: async (entity, input, ctx) => {
      await assertEvalCasePayloadEditable(ctx, entity as AgentEvalCase, input)
      applyEvalCaseUpdate(entity as AgentEvalCase, input)
    },
    response: (entity) => {
      const updatedAt = (entity as AgentEvalCase).updatedAt
      return { ok: true, updatedAt: updatedAt instanceof Date ? updatedAt.toISOString() : null }
    },
  },
})

export const GET = crud.GET
export const POST = crud.POST
export const PUT = crud.PUT

const evalCaseListItemSchema = z.object({
  id: z.string().uuid(),
  name: z.string().nullable().optional(),
  status: z.string(),
  source_type: evalCaseSourceTypeSchema,
  source_id: z.string().uuid().nullable().optional(),
  external_key: z.string().nullable().optional(),
  agent_definition_id: z.string(),
  process_type: z.string().nullable().optional(),
  mock_count: z.number().int(),
  created_at: z.string().nullable().optional(),
  updated_at: z.string().nullable().optional(),
})

export const openApi = createAgentOrchestratorCrudOpenApi({
  resourceName: 'Eval case',
  pluralName: 'Eval cases',
  querySchema: evalCaseListQuerySchema,
  listResponseSchema: createPagedListResponseSchema(evalCaseListItemSchema),
})
