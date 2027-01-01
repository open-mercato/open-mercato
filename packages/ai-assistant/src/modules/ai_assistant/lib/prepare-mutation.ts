import { createLogger } from '@open-mercato/shared/lib/logger'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createHash } from 'node:crypto'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AiAgentDefinition, AiAgentMutationPolicy } from './ai-agent-definition'
import type { AiChatRequestContext, AiUiPart } from './attachment-bridge-types'
import type {
  AiToolDefinition,
  AiToolFieldDiffDisplayHints,
  AiToolLoadBeforeRecord,
  AiToolLoadBeforeSingleRecord,
  McpToolContext,
} from './types'
import { resolveEffectiveMutationPolicy } from './agent-policy'
import { AiPendingActionRepository } from '../data/repositories/AiPendingActionRepository'
import type { AiPendingAction } from '../data/entities'
import {
  AI_RAW_TOOL_AGENT_ID,
  hasMeaningfulFieldDiff,
  hasMeaningfulRecordDiffs,
  resolveMcpPendingActionTtlSeconds,
  resolvePendingActionOperation,
  type AiPendingActionChannel,
  type AiPendingActionFieldDiff,
  type AiPendingActionOperation,
  type AiPendingActionRecordDiff,
} from './pending-action-types'
import { notifyPendingActionAwaitingApproval } from './pending-action-notify'
import { readToolAttachmentIds } from './tool-input'

const logger = createLogger('ai_assistant')

/**
 * Structured error raised by {@link prepareMutation}. Callers (today the
 * agent-runtime tool wrapper installed by `resolveAiAgentTools`) turn this
 * into a tool-call failure that the model surfaces back to the user without
 * leaking internals. The runtime NEVER reaches this helper when the agent
 * is declared read-only — the policy gate rejects the tool call upstream —
 * but we keep the fail-closed check as a defensive guard.
 */
export class AiMutationPreparationError extends Error {
  constructor(
    public readonly code:
      | 'not_a_mutation_tool'
      | 'read_only_agent'
      | 'tenant_scope_missing'
      | 'container_missing'
      | 'em_missing'
      | 'requester_unresolved'
      | 'empty_preview',
    message: string,
  ) {
    super(message)
    this.name = 'AiMutationPreparationError'
  }
}

export class RawToolPreviewRefusal extends Error {}

export interface PrepareMutationInput {
  agent: AiAgentDefinition
  tool: AiToolDefinition
  toolCallArgs: Record<string, unknown>
  conversationId?: string | null
  /**
   * Optional downgrade the caller already resolved (mirror of
   * `resolveAiAgentTools({ mutationPolicyOverride })`). When omitted, the
   * agent's code-declared policy stands alone.
   */
  mutationPolicyOverride?: AiAgentMutationPolicy | null
  /**
   * Surface the agent run was invoked through. Defaults to `'agent'`; an
   * agent run on behalf of an MCP / tools-api caller stamps its rows with
   * that channel so approvers can see where the write came from.
   */
  channel?: AiPendingActionChannel
  apiKeyId?: string | null
  correlationId?: string | null
  /**
   * Deterministic clock hook for tests. Defaults to `new Date()`.
   */
  now?: Date
}

export interface PrepareMutationContext extends AiChatRequestContext {
  container: AwilixContainer
}

export interface PrepareMutationResult {
  uiPart: AiUiPart
  pendingAction: AiPendingAction
  /**
   * True when `pendingAction` is an existing row the repository returned
   * as-is (still `pending`, or `confirmed`/`executing` because the
   * mutation already ran) instead of a freshly inserted row.
   */
  reused: boolean
}

const MUTATION_PREVIEW_CARD_COMPONENT_ID = 'mutation-preview-card'

function assertTenantScope(ctx: { tenantId: string | null }): string {
  if (!ctx.tenantId) {
    throw new AiMutationPreparationError(
      'tenant_scope_missing',
      'prepareMutation requires a tenant-scoped request context.',
    )
  }
  return ctx.tenantId
}

function resolveEm(container: AwilixContainer): EntityManager {
  if (!container) {
    throw new AiMutationPreparationError(
      'container_missing',
      'prepareMutation requires an Awilix container to resolve the EntityManager.',
    )
  }
  let em: EntityManager | null = null
  try {
    em = container.resolve<EntityManager>('em')
  } catch {
    em = null
  }
  if (!em) {
    throw new AiMutationPreparationError(
      'em_missing',
      'prepareMutation could not resolve "em" from the container.',
    )
  }
  return em
}

function toolHandlerContext(ctx: PrepareMutationContext): McpToolContext {
  return {
    tenantId: ctx.tenantId,
    organizationId: ctx.organizationId,
    userId: ctx.userId,
    ...(ctx.principalApiKeyId ? { principalApiKeyId: ctx.principalApiKeyId } : {}),
    ...(ctx.principalApiKeyId && ctx.apiKeyUserId ? { apiKeyUserId: ctx.apiKeyUserId } : {}),
    container: ctx.container,
    userFeatures: ctx.features,
    isSuperAdmin: ctx.isSuperAdmin,
  }
}

function safeStringify(value: unknown): string {
  const seen = new WeakSet<object>()
  return JSON.stringify(value, (_key, raw) => {
    if (raw && typeof raw === 'object') {
      if (seen.has(raw as object)) return '[Circular]'
      seen.add(raw as object)
      if (Array.isArray(raw)) return raw
      const entries = Object.entries(raw as Record<string, unknown>)
      entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      return entries.reduce<Record<string, unknown>>((acc, [k, v]) => {
        acc[k] = v
        return acc
      }, {})
    }
    return raw
  })
}

/**
 * Hashes `(tenantId, orgId, agentId, conversationId, toolName, normalizedInput)`
 * into a stable SHA-256 digest so that retries of the same tool call with the
 * same payload collapse to a single `AiPendingAction` row inside the TTL
 * window. The input is normalized through `safeStringify` to make object key
 * order irrelevant (spec §8 rule `idempotencyKey prevents double-submission`).
 * Attachments are NOT included — the attachment set is captured separately on
 * the pending row so that re-uploading the same file set with a different
 * tool-call object never accidentally collides.
 *
 * When `userId` is supplied it joins the hash, so two users proposing the
 * same call in a shared conversation get separate rows (each resolvable only
 * by its creator). Omitting it keeps the previous digest.
 */
export function computeMutationIdempotencyKey(input: {
  tenantId: string
  organizationId: string | null
  agentId: string
  conversationId: string | null
  toolName: string
  normalizedInput: Record<string, unknown>
  userId?: string | null
}): string {
  const canonical = safeStringify({
    tenant: input.tenantId,
    org: input.organizationId ?? null,
    agent: input.agentId,
    conversation: input.conversationId ?? null,
    tool: input.toolName,
    input: input.normalizedInput ?? {},
    ...(input.userId ? { user: input.userId } : {}),
  })
  return createHash('sha256').update(canonical).digest('hex')
}

function computeFieldDiff(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  display?: AiToolFieldDiffDisplayHints,
  options?: { keys?: Iterable<string> },
): AiPendingActionFieldDiff[] {
  const diff: AiPendingActionFieldDiff[] = []
  const keys = options?.keys
    ? new Set<string>(options.keys)
    : new Set<string>([
        ...Object.keys(before ?? {}),
        ...Object.keys(after ?? {}),
      ])
  for (const field of keys) {
    const beforeValue = before ? before[field] : undefined
    const afterValue = after ? after[field] : undefined
    if (!Object.is(beforeValue, afterValue) && safeStringify(beforeValue) !== safeStringify(afterValue)) {
      const fieldLabel = display?.fieldLabels?.[field]
      const beforeDisplay = display?.before?.[field]
      const afterDisplay = display?.after?.[field]
      diff.push({
        field,
        ...(fieldLabel !== undefined ? { fieldLabel } : {}),
        before: beforeValue,
        after: afterValue,
        ...(beforeDisplay !== undefined ? { beforeDisplay } : {}),
        ...(afterDisplay !== undefined ? { afterDisplay } : {}),
      })
    }
  }
  return diff
}

function readArgsRecord(args: unknown): Record<string, unknown> {
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    return args as Record<string, unknown>
  }
  return {}
}

function extractPatchFromArgs(input: unknown): Record<string, unknown> {
  const args = readArgsRecord(input)
  const raw = args?.patch
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>
  }
  // Fall back: treat the whole args object (minus well-known envelope keys)
  // as the patch. This preserves compatibility with tools whose schema is
  // flat (`{ productId, name }`) rather than nested (`{ productId, patch }`).
  const envelope = new Set([
    'id',
    'recordId',
    'productId',
    'mediaId',
    'operation',
    'commentId',
    'activityId',
    'personId',
    'companyId',
    'records',
    'attachmentIds',
    '_sessionToken',
  ])
  const reduced: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(args ?? {})) {
    if (envelope.has(key)) continue
    reduced[key] = value
  }
  return reduced
}

function matchBatchPatch(input: unknown, recordId: string): Record<string, unknown> {
  const rawList = readArgsRecord(input).records
  if (Array.isArray(rawList)) {
    const match = rawList.find((entry) => {
      if (!entry || typeof entry !== 'object') return false
      const candidate = entry as Record<string, unknown>
      return candidate.recordId === recordId || candidate.id === recordId
    })
    if (match && typeof match === 'object') {
      const patch = (match as Record<string, unknown>).patch
      if (patch && typeof patch === 'object' && !Array.isArray(patch)) {
        return patch as Record<string, unknown>
      }
      const envelope = new Set(['recordId', 'id'])
      const reduced: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(match as Record<string, unknown>)) {
        if (envelope.has(key)) continue
        reduced[key] = value
      }
      return reduced
    }
  }
  return {}
}

function readOperationFromInput(input: unknown, batchRecordId?: string): string | null {
  const args = readArgsRecord(input)
  if (batchRecordId !== undefined) {
    const rawList = args.records
    if (Array.isArray(rawList)) {
      const match = rawList.find((entry) => {
        if (!entry || typeof entry !== 'object') return false
        const candidate = entry as Record<string, unknown>
        return candidate.recordId === batchRecordId || candidate.id === batchRecordId
      })
      if (match && typeof match === 'object') {
        const entryOp = (match as Record<string, unknown>).operation
        if (typeof entryOp === 'string' && entryOp.trim().length > 0) {
          return entryOp.trim().toLowerCase()
        }
      }
    }
  }
  const topOp = args.operation
  return typeof topOp === 'string' && topOp.trim().length > 0 ? topOp.trim().toLowerCase() : null
}

function isDeletePreviewOperation(
  snapshot: AiToolLoadBeforeSingleRecord,
  input: unknown,
  batchRecordId?: string,
): boolean {
  const explicit = typeof snapshot.operation === 'string' ? snapshot.operation.trim().toLowerCase() : null
  const op = explicit || readOperationFromInput(input, batchRecordId)
  return op === 'delete' || op === 'remove' || op === 'destroy'
}

export function resolvePreviewFieldDiff(
  snapshot: AiToolLoadBeforeSingleRecord,
  input: unknown,
  batchRecordId?: string,
): AiPendingActionFieldDiff[] {
  if (snapshot.after == null && isDeletePreviewOperation(snapshot, input, batchRecordId)) {
    const removedAfter: Record<string, null> = {}
    for (const key of Object.keys(snapshot.before ?? {})) {
      removedAfter[key] = null
    }
    return computeFieldDiff(snapshot.before, removedAfter, snapshot.display)
  }
  const patch = snapshot.after ?? (batchRecordId === undefined
    ? extractPatchFromArgs(input)
    : matchBatchPatch(input, batchRecordId))
  return computeFieldDiff(
    snapshot.before,
    patch,
    snapshot.display,
    snapshot.after != null ? undefined : { keys: Object.keys(patch) },
  )
}

export function matchesPreviewedValues(
  previewed: AiPendingActionFieldDiff[],
  current: AiPendingActionFieldDiff[],
): boolean {
  const normalize = (entries: AiPendingActionFieldDiff[]) =>
    Object.fromEntries(
      entries.map(({ field, before, after }) => [
        field,
        after == null ? { before, after } : { after },
      ]),
    )
  return safeStringify(normalize(previewed)) === safeStringify(normalize(current))
}

async function buildSingleRecordDiff(
  tool: AiToolDefinition,
  toolCallArgs: unknown,
  handlerContext: McpToolContext,
  resolverInput: unknown = toolCallArgs,
): Promise<{
  fieldDiff: AiPendingActionFieldDiff[]
  targetEntityType: string | null
  targetRecordId: string | null
  recordVersion: string | null
  sideEffectsSummary: string | null
  operation: AiPendingActionOperation | null
}> {
  const resolver = tool.loadBeforeRecord
  if (!resolver) {
    logger.warn('prepareMutation: tool declared isMutation=true without loadBeforeRecord resolver; refusing empty preview', { toolName: tool.name })
    return {
      fieldDiff: [],
      targetEntityType: null,
      targetRecordId: null,
      recordVersion: null,
      sideEffectsSummary: null,
      operation: null,
    }
  }
  const before: AiToolLoadBeforeSingleRecord | null = await resolver(
    resolverInput as never,
    handlerContext,
  )
  if (!before) {
    return {
      fieldDiff: [],
      targetEntityType: null,
      targetRecordId: null,
      recordVersion: null,
      sideEffectsSummary: null,
      operation: null,
    }
  }
  const fieldDiff = resolvePreviewFieldDiff(before, toolCallArgs)
  const operation = resolvePendingActionOperation({
    operation: before.operation,
    toolName: tool.name,
    normalizedInput: readArgsRecord(toolCallArgs),
    fieldDiff,
  })
  return {
    fieldDiff,
    targetEntityType: before.entityType,
    targetRecordId: before.recordId,
    recordVersion: before.recordVersion,
    sideEffectsSummary: null,
    operation,
  }
}

async function buildBatchRecords(
  tool: AiToolDefinition,
  toolCallArgs: unknown,
  handlerContext: McpToolContext,
  resolverInput: unknown = toolCallArgs,
): Promise<{
  records: AiPendingActionRecordDiff[] | null
  targetEntityType: string | null
  sideEffectsSummary: string | null
  operation: AiPendingActionOperation | null
}> {
  const resolver = tool.loadBeforeRecords
  if (!resolver) {
    logger.warn('prepareMutation: bulk tool declared isMutation=true without loadBeforeRecords resolver; refusing empty preview', { toolName: tool.name })
    return {
      records: null,
      targetEntityType: null,
      sideEffectsSummary: null,
      operation: null,
    }
  }
  const rows: AiToolLoadBeforeRecord[] = await resolver(
    resolverInput as never,
    handlerContext,
  )
  if (!Array.isArray(rows) || rows.length === 0) {
    return {
      records: null,
      targetEntityType: null,
      sideEffectsSummary: null,
      operation: null,
    }
  }
  const diffs: AiPendingActionRecordDiff[] = rows.map((row) => ({
    recordId: row.recordId,
    entityType: row.entityType,
    label: row.label,
    fieldDiff: resolvePreviewFieldDiff(row, toolCallArgs, row.recordId),
    recordVersion: row.recordVersion ?? null,
  }))
  const [firstEntity] = rows
  const operation = resolvePendingActionOperation({
    operation: firstEntity?.operation,
    toolName: tool.name,
    normalizedInput: readArgsRecord(toolCallArgs),
    records: diffs,
  })
  return {
    records: diffs,
    targetEntityType: firstEntity ? firstEntity.entityType : null,
    sideEffectsSummary: null,
    operation,
  }
}

type MutationPreview = {
  fieldDiff: AiPendingActionFieldDiff[]
  records: AiPendingActionRecordDiff[] | null
  targetEntityType: string | null
  targetRecordId: string | null
  recordVersion: string | null
  sideEffectsSummary: string | null
  operation: AiPendingActionOperation | null
}

function hasNonEmptyPreview(tool: AiToolDefinition, preview: MutationPreview): boolean {
  return tool.isBulk === true
    ? hasMeaningfulRecordDiffs(preview.records)
    : hasMeaningfulFieldDiff(preview.fieldDiff)
}

function assertNonEmptyPreview(tool: AiToolDefinition, preview: MutationPreview): void {
  if (!hasNonEmptyPreview(tool, preview)) {
    throw new AiMutationPreparationError(
      'empty_preview',
      `Tool "${tool.name}" produced an empty approval preview; refusing to create an approval request without concrete changes.`,
    )
  }
}

function buildMutationPreviewUiPart(
  pendingAction: AiPendingAction,
  options: {
    operation?: AiPendingActionOperation | null
    normalizedInput: Record<string, unknown>
  },
): AiUiPart {
  return {
    componentId: MUTATION_PREVIEW_CARD_COMPONENT_ID,
    props: {
      pendingActionId: pendingAction.id,
      expiresAt: pendingAction.expiresAt.toISOString(),
      toolName: pendingAction.toolName,
      operation: options.operation ?? resolvePendingActionOperation({
        toolName: pendingAction.toolName,
        normalizedInput: options.normalizedInput,
        fieldDiff: pendingAction.fieldDiff,
        records: pendingAction.records,
      }),
      ...(pendingAction.targetEntityType ? { targetEntityType: pendingAction.targetEntityType } : {}),
      ...(pendingAction.targetRecordId ? { targetRecordId: pendingAction.targetRecordId } : {}),
      ...(pendingAction.records
        ? { records: pendingAction.records }
        : { fieldDiff: pendingAction.fieldDiff }),
      ...(pendingAction.sideEffectsSummary ? { sideEffectsSummary: pendingAction.sideEffectsSummary } : {}),
    },
  }
}

async function buildMutationPreview(
  tool: AiToolDefinition,
  toolCallArgs: unknown,
  handlerContext: McpToolContext,
  resolverInput: unknown = toolCallArgs,
): Promise<MutationPreview> {
  const scopedHandlerContext = { ...handlerContext, tool }
  if (tool.isBulk === true) {
    const batch = await buildBatchRecords(tool, toolCallArgs, scopedHandlerContext, resolverInput)
    return {
      fieldDiff: [],
      records: batch.records,
      targetEntityType: batch.targetEntityType,
      targetRecordId: null,
      recordVersion: null,
      sideEffectsSummary: batch.sideEffectsSummary,
      operation: batch.operation,
    }
  }
  const single = await buildSingleRecordDiff(tool, toolCallArgs, scopedHandlerContext, resolverInput)
  return {
    fieldDiff: single.fieldDiff,
    records: null,
    targetEntityType: single.targetEntityType,
    targetRecordId: single.targetRecordId,
    recordVersion: single.recordVersion,
    sideEffectsSummary: single.sideEffectsSummary,
    operation: single.operation,
  }
}

/**
 * Intercepts a mutation tool call and turns it into an `AiPendingAction` +
 * `mutation-preview-card` UI part (spec Phase 3 WS-C §9). The caller MUST
 * have already confirmed the agent's effective `mutationPolicy` is NOT
 * `read-only`; this helper repeats the check defensively because skipping it
 * would be a policy-bypass.
 *
 * The tool handler is NEVER invoked by this function — the write is
 * short-circuited and only runs from the Step 5.8 confirm route. See the
 * unit test `does not call the tool handler` for the guard.
 */
export async function prepareMutation(
  input: PrepareMutationInput,
  ctx: PrepareMutationContext,
): Promise<PrepareMutationResult> {
  const { agent, tool } = input
  if (tool.isMutation !== true) {
    throw new AiMutationPreparationError(
      'not_a_mutation_tool',
      `Tool "${tool.name}" is not a mutation tool; prepareMutation should not be invoked.`,
    )
  }
  const effectivePolicy = resolveEffectiveMutationPolicy(
    agent.mutationPolicy,
    input.mutationPolicyOverride ?? null,
    agent.id,
  )
  if (effectivePolicy === 'read-only') {
    throw new AiMutationPreparationError(
      'read_only_agent',
      `Agent "${agent.id}" has effective mutationPolicy=read-only; mutation tool "${tool.name}" cannot be prepared.`,
    )
  }

  const tenantId = assertTenantScope(ctx)
  const em = resolveEm(ctx.container)
  const repo = new AiPendingActionRepository(em)

  const normalizedInput = input.toolCallArgs ?? {}
  const previewInput = tool.inputSchema.parse(normalizedInput)
  const conversationId = input.conversationId ?? null
  const idempotencyKey = computeMutationIdempotencyKey({
    tenantId,
    organizationId: ctx.organizationId ?? null,
    agentId: agent.id,
    conversationId,
    toolName: tool.name,
    normalizedInput,
    userId: ctx.userId,
  })
  const preview = await buildMutationPreview(tool, previewInput, {
    ...toolHandlerContext(ctx),
    apiKeyId: input.apiKeyId,
  }, tool.approvalInput === 'parsed' ? previewInput : normalizedInput)
  if (!hasNonEmptyPreview(tool, preview)) {
    const reusedExecuted = typeof repo.findReusableExecuted === 'function'
      ? await repo.findReusableExecuted(
          idempotencyKey,
          { tenantId, organizationId: ctx.organizationId ?? null, userId: ctx.userId },
          { isRawToolRow: false, now: input.now },
        )
      : null
    if (reusedExecuted) {
      return {
        uiPart: buildMutationPreviewUiPart(reusedExecuted, {
          operation: preview.operation,
          normalizedInput,
        }),
        pendingAction: reusedExecuted,
        reused: true,
      }
    }
    assertNonEmptyPreview(tool, preview)
  }
  const {
    fieldDiff,
    records,
    targetEntityType,
    targetRecordId,
    recordVersion,
    sideEffectsSummary,
    operation,
  } = preview

  const { row: pendingAction, created } = await repo.createOrReuse(
    {
      agentId: agent.id,
      toolName: tool.name,
      idempotencyKey,
      createdByUserId: ctx.userId,
      normalizedInput,
      conversationId,
      targetEntityType,
      targetRecordId,
      fieldDiff,
      records,
      sideEffectsSummary,
      recordVersion,
      attachmentIds: [...new Set(readToolAttachmentIds(previewInput))],
      channel: input.channel ?? 'agent',
      apiKeyId: input.apiKeyId ?? null,
      correlationId: input.correlationId ?? null,
      now: input.now,
    },
    {
      tenantId,
      organizationId: ctx.organizationId ?? null,
      userId: ctx.userId,
    },
  )
  if (created) {
    await notifyPendingActionAwaitingApproval(ctx.container, pendingAction, {
      tenantId,
      organizationId: ctx.organizationId ?? null,
    })
  }

  const uiPart = buildMutationPreviewUiPart(pendingAction, {
    operation,
    normalizedInput,
  })

  return { uiPart, pendingAction, reused: !created }
}

export const MUTATION_PREVIEW_CARD_COMPONENT = MUTATION_PREVIEW_CARD_COMPONENT_ID

export type RawToolMutationChannel = 'mcp' | 'tools-api'

export interface PrepareRawToolMutationInput {
  tool: AiToolDefinition
  toolCallArgs: Record<string, unknown>
  channel: RawToolMutationChannel
  requesterUserId: string | null
  apiKeyId: string | null
  correlationId: string | null
  now?: Date
}

export interface RawToolMutationSummary {
  toolName: string
  targetEntityType: string | null
  targetRecordId: string | null
  recordCount: number
}

export interface PrepareRawToolMutationResult {
  pendingAction: AiPendingAction
  summary: RawToolMutationSummary
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function resolveRequesterUserId(candidate: string | null): string {
  if (typeof candidate === 'string' && UUID_PATTERN.test(candidate)) return candidate
  throw new AiMutationPreparationError(
    'requester_unresolved',
    'No user could be resolved as the requester of this mutation; refusing to queue it for approval.',
  )
}

/**
 * Hashes `(tenantId, orgId, channel, requester, apiKeyId, toolName, normalizedInput)` so
 * repeating the identical raw tool call while its pending row is still
 * `pending` collapses onto that row instead of queueing a duplicate.
 */
export function computeRawToolIdempotencyKey(input: {
  tenantId: string
  organizationId: string | null
  channel: RawToolMutationChannel
  requesterUserId: string
  apiKeyId: string | null
  toolName: string
  normalizedInput: Record<string, unknown>
}): string {
  const canonical = safeStringify({
    tenant: input.tenantId,
    org: input.organizationId ?? null,
    agent: AI_RAW_TOOL_AGENT_ID,
    channel: input.channel,
    requester: input.requesterUserId,
    apiKey: input.apiKeyId ?? null,
    tool: input.toolName,
    input: input.normalizedInput ?? {},
  })
  return createHash('sha256').update(canonical).digest('hex')
}

/**
 * Queues a raw MCP / `/tools/execute` mutation call as an `AiPendingAction`
 * (agent id {@link AI_RAW_TOOL_AGENT_ID}) instead of running it. The tool
 * handler is NEVER invoked here; the write only runs after an approver
 * confirms the row. Fails closed with `requester_unresolved` when no user id
 * can be attributed to the call.
 */
export async function prepareRawToolMutation(
  input: PrepareRawToolMutationInput,
  ctx: McpToolContext,
): Promise<PrepareRawToolMutationResult> {
  const { tool } = input
  if (tool.isMutation !== true) {
    throw new AiMutationPreparationError(
      'not_a_mutation_tool',
      `Tool "${tool.name}" is not a mutation tool; prepareRawToolMutation should not be invoked.`,
    )
  }
  const requesterUserId = resolveRequesterUserId(input.requesterUserId)
  const tenantId = assertTenantScope(ctx)
  const em = resolveEm(ctx.container)
  const repo = new AiPendingActionRepository(em)
  const organizationId = ctx.organizationId ?? null
  const normalizedInput = input.toolCallArgs ?? {}

  const idempotencyKey = computeRawToolIdempotencyKey({
    tenantId,
    organizationId,
    channel: input.channel,
    requesterUserId,
    apiKeyId: input.apiKeyId ?? null,
    toolName: tool.name,
    normalizedInput,
  })

  const preview = await buildMutationPreview(tool, normalizedInput, {
    ...ctx,
    apiKeyId: input.apiKeyId ?? ctx.apiKeyId,
  }).catch((error: unknown) => {
    if (isCrudHttpError(error) && error.status >= 400 && error.status < 500) {
      const message: unknown = error.body.error
      if (typeof message === 'string' && message.trim() && !message.trimStart().startsWith('[internal]')) {
        throw new RawToolPreviewRefusal(message)
      }
    }
    throw error
  })
  if (!hasNonEmptyPreview(tool, preview)) {
    const reusedExecuted = typeof repo.findReusableExecuted === 'function'
      ? await repo.findReusableExecuted(
          idempotencyKey,
          { tenantId, organizationId, userId: requesterUserId },
          { isRawToolRow: true, now: input.now },
        )
      : null
    if (reusedExecuted) {
      const reusedRecords = Array.isArray(reusedExecuted.records) ? reusedExecuted.records : null
      return {
        pendingAction: reusedExecuted,
        summary: {
          toolName: tool.name,
          targetEntityType: reusedExecuted.targetEntityType ?? null,
          targetRecordId: reusedExecuted.targetRecordId ?? null,
          recordCount: reusedRecords ? reusedRecords.length : 1,
        },
      }
    }
    assertNonEmptyPreview(tool, preview)
  }

  const { row: pendingAction, created } = await repo.createOrReuse(
    {
      agentId: AI_RAW_TOOL_AGENT_ID,
      toolName: tool.name,
      idempotencyKey,
      createdByUserId: requesterUserId,
      normalizedInput,
      conversationId: null,
      targetEntityType: preview.targetEntityType,
      targetRecordId: preview.targetRecordId,
      fieldDiff: preview.fieldDiff,
      records: preview.records,
      sideEffectsSummary: preview.sideEffectsSummary,
      recordVersion: preview.recordVersion,
      attachmentIds: [...new Set(readToolAttachmentIds(normalizedInput))],
      channel: input.channel,
      apiKeyId: input.apiKeyId ?? null,
      correlationId: input.correlationId ?? null,
      ttlSeconds: resolveMcpPendingActionTtlSeconds(),
      now: input.now,
    },
    {
      tenantId,
      organizationId,
      userId: requesterUserId,
    },
  )
  if (created) {
    await notifyPendingActionAwaitingApproval(ctx.container, pendingAction, {
      tenantId,
      organizationId,
    })
  }

  const pendingRecords = Array.isArray(pendingAction.records) ? pendingAction.records : null
  return {
    pendingAction,
    summary: {
      toolName: tool.name,
      targetEntityType: pendingAction.targetEntityType ?? null,
      targetRecordId: pendingAction.targetRecordId ?? null,
      recordCount: pendingRecords ? pendingRecords.length : 1,
    },
  }
}
