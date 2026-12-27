import { createLogger } from '@open-mercato/shared/lib/logger'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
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
  NO_RESOLVER_SIDE_EFFECTS_MESSAGE,
  resolveMcpPendingActionTtlSeconds,
  type AiPendingActionChannel,
  type AiPendingActionFieldDiff,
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
      | 'requester_unresolved',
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

export function resolvePreviewFieldDiff(
  snapshot: AiToolLoadBeforeSingleRecord,
  input: unknown,
  batchRecordId?: string,
): AiPendingActionFieldDiff[] {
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
  const approvedValues = Object.fromEntries(previewed.map(({ field, after }) => [field, { after }]))
  const currentValues = Object.fromEntries(current.map(({ field, after }) => [field, { after }]))
  return safeStringify(approvedValues) === safeStringify(currentValues)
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
}> {
  const resolver = tool.loadBeforeRecord
  if (!resolver) {
    logger.warn('prepareMutation: tool declared isMutation=true but no loadBeforeRecord resolver; shipping empty fieldDiff', { toolName: tool.name })
    return {
      fieldDiff: [],
      targetEntityType: null,
      targetRecordId: null,
      recordVersion: null,
      sideEffectsSummary: NO_RESOLVER_SIDE_EFFECTS_MESSAGE,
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
    }
  }
  return {
    fieldDiff: resolvePreviewFieldDiff(before, toolCallArgs),
    targetEntityType: before.entityType,
    targetRecordId: before.recordId,
    recordVersion: before.recordVersion,
    sideEffectsSummary: null,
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
}> {
  const resolver = tool.loadBeforeRecords
  if (!resolver) {
    logger.warn('prepareMutation: bulk tool declared isMutation=true but no loadBeforeRecords resolver; shipping empty records[]', { toolName: tool.name })
    return {
      records: null,
      targetEntityType: null,
      sideEffectsSummary: NO_RESOLVER_SIDE_EFFECTS_MESSAGE,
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
  return {
    records: diffs,
    targetEntityType: firstEntity ? firstEntity.entityType : null,
    sideEffectsSummary: null,
  }
}

type MutationPreview = {
  fieldDiff: AiPendingActionFieldDiff[]
  records: AiPendingActionRecordDiff[] | null
  targetEntityType: string | null
  targetRecordId: string | null
  recordVersion: string | null
  sideEffectsSummary: string | null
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
  const {
    fieldDiff,
    records,
    targetEntityType,
    targetRecordId,
    recordVersion,
    sideEffectsSummary,
  } = await buildMutationPreview(tool, previewInput, {
    ...toolHandlerContext(ctx),
    apiKeyId: input.apiKeyId,
  }, tool.approvalInput === 'parsed' ? previewInput : normalizedInput)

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

  const uiPart: AiUiPart = {
    componentId: MUTATION_PREVIEW_CARD_COMPONENT_ID,
    props: {
      pendingActionId: pendingAction.id,
      expiresAt: pendingAction.expiresAt.toISOString(),
      ...(pendingAction.records
        ? { records: pendingAction.records }
        : { fieldDiff: pendingAction.fieldDiff }),
      ...(pendingAction.sideEffectsSummary ? { sideEffectsSummary: pendingAction.sideEffectsSummary } : {}),
    },
  }

  return { uiPart, pendingAction, reused: !created }
}

export const MUTATION_PREVIEW_CARD_COMPONENT = MUTATION_PREVIEW_CARD_COMPONENT_ID

export type RawToolMutationChannel = 'mcp' | 'tools-api'

export interface PrepareRawToolMutationInput {
  tool: AiToolDefinition
  toolCallArgs: Record<string, unknown>
  effectId?: string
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
  replayed?: boolean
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
  effectId?: string
}): string {
  const canonical = safeStringify({
    tenant: input.tenantId,
    org: input.organizationId ?? null,
    agent: AI_RAW_TOOL_AGENT_ID,
    channel: input.channel,
    requester: input.requesterUserId,
    apiKey: input.apiKeyId ?? null,
    tool: input.toolName,
    ...(input.effectId ? { effect: input.effectId } : { input: input.normalizedInput ?? {} }),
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

  const owner = { tenantId, organizationId, userId: requesterUserId }
  const idempotencyKey = computeRawToolIdempotencyKey({
    tenantId, organizationId, channel: input.channel, requesterUserId,
    apiKeyId: input.apiKeyId ?? null, toolName: tool.name, normalizedInput, effectId: input.effectId,
  })
  const receipt = async (pendingAction: AiPendingAction, replayed: boolean): Promise<PrepareRawToolMutationResult> => {
    if (replayed && !isDeepStrictEqual(
      JSON.parse(JSON.stringify(pendingAction.normalizedInput)),
      JSON.parse(JSON.stringify(normalizedInput)),
    )) {
      const { translate } = await resolveTranslations()
      throw new RawToolPreviewRefusal(translate(
        'ai_assistant.errors.effectIdArgumentsChanged',
        'This effect ID was already used with different arguments.',
      ))
    }
    return {
      pendingAction,
      ...(replayed ? { replayed: true } : {}),
      summary: {
        toolName: tool.name,
        targetEntityType: pendingAction.targetEntityType ?? null,
        targetRecordId: pendingAction.targetRecordId ?? null,
        recordCount: Array.isArray(pendingAction.records) ? pendingAction.records.length : 1,
      },
    }
  }
  // Recover before previewing. A previous successful write may have changed
  // the target so that the original preview is no longer possible.
  if (input.effectId) {
    const existing = await repo.findDecision(idempotencyKey, owner)
    if (existing) return receipt(existing, true)
  }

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

  const { row: pendingAction, created } = await repo.createOrReuse(
    {
      agentId: AI_RAW_TOOL_AGENT_ID,
      toolName: tool.name,
      idempotencyKey,
      ...(input.effectId ? { retainDecision: true } : {}),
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
    owner,
  )
  if (created) {
    await notifyPendingActionAwaitingApproval(ctx.container, pendingAction, {
      tenantId,
      organizationId,
    })
  }

  return receipt(pendingAction, Boolean(input.effectId) && !created)
}
